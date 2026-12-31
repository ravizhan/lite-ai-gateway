import { HTTPError, readBody, type H3 } from 'h3'
import { z } from 'zod'
import { generateChallenges } from '@lmfpd/shared/challenge-browser.js'
import type { FingerprintTarget, ProviderRow } from '../../shared/api.ts'
import { requireAdmin } from '../auth.ts'
import { getDb } from '../db/index.ts'
import { sanitizeError } from '../lib/sanitize.ts'
import { tryAcquireConcurrency } from '../llm/concurrency.ts'
import { applyMistralVibe } from '../llm/mistral-vibe.ts'
import { parseProviderExtraBody } from '../llm/provider-body.ts'
import { buildUpstreamHeaders } from '../llm/provider-headers.ts'
import { cancelBody, trackPermit } from '../llm/relay-support.ts'
import { parseBody, routeId } from './common.ts'

const sampleSchema = z.object({
  provider_id: z.number().int().positive(),
  protocol: z.enum(['chat', 'responses']),
  usedCounts: z.array(z.number().int().min(292).max(332)).max(2),
  stream: z.boolean(),
})

interface SampleTarget extends ProviderRow {
  model: string
  alias: string
  route_limit: number
}

/** 单独测试已登记的上游模型，不经过中转路由，失败也不重试或切换提供商。 */
export function registerFingerprints(app: H3): void {
  app.get('/api/admin/fingerprints/targets', async (event) => {
    requireAdmin(event)
    return getDb(event).all<FingerprintTarget>(
      `SELECT m.id, m.provider_id, p.name AS provider_name, m.model, m.alias, p.supports_responses
       FROM models m JOIN providers p ON p.id = m.provider_id
       WHERE m.enabled = 1 AND p.enabled = 1 AND p.type = 'llm'
       ORDER BY p.name, m.model`,
    )
  })

  app.post('/api/admin/fingerprints/:id/sample', async (event) => {
    requireAdmin(event)
    const id = routeId(event)
    const body = parseBody(sampleSchema, await readBody(event))
    const db = getDb(event)
    const target = await db.get<SampleTarget>(
      `SELECT p.*, m.model, m.alias, COALESCE(r.max_concurrency, 0) AS route_limit
       FROM models m JOIN providers p ON p.id = m.provider_id
       LEFT JOIN model_routes r ON r.provider_id = p.id AND r.model = COALESCE(NULLIF(m.alias, ''), m.model)
       WHERE m.id = ? AND m.provider_id = ? AND m.enabled = 1 AND p.enabled = 1 AND p.type = 'llm'`,
      id, body.provider_id,
    )
    if (!target) throw new HTTPError({ status: 404, message: 'fingerprint target not found' })
    const chat = body.protocol === 'chat'
    if (!chat && target.supports_responses !== 1) {
      throw new HTTPError({ status: 400, message: 'provider does not support Responses' })
    }

    const [challenge] = generateChallenges(1, body.usedCounts)
    const messages = [{ role: 'user', content: challenge.prompt }]
    // 保留上游参数，但不可由附加请求体改写测试模型、采集方式或挑战内容。
    const payload = {
      ...parseProviderExtraBody(target.extra_body),
      model: target.model,
      stream: body.stream,
      ...(chat ? { messages } : { input: messages, store: false }),
    }
    const permit = await tryAcquireConcurrency(db, {
      providerId: target.id,
      model: target.alias || target.model,
      providerLimit: target.max_concurrency,
      routeLimit: target.route_limit,
    }).catch(() => { throw new HTTPError({ status: 503, message: 'concurrency state unavailable' }) })
    if (!permit) throw new HTTPError({ status: 429, message: 'provider is at concurrency limit' })
    // h3 在响应流结束或客户端断开时释放许可，不能在 fetch 收到响应头时就释放。
    trackPermit(event, permit)
    const timeout = AbortSignal.timeout(target.timeout_ms || 250_000)
    const signal = AbortSignal.any([event.req.signal, permit.signal, timeout])
    let res: Response
    try {
      res = await fetch(target.base_url + (chat ? '/chat/completions' : '/responses'), {
        method: 'POST',
        headers: buildUpstreamHeaders(target, {
          authorization: `Bearer ${target.api_key}`,
          'content-type': 'application/json',
          'accept-encoding': 'identity',
          accept: body.stream ? 'text/event-stream' : 'application/json',
        }),
        body: JSON.stringify(chat && target.mistral_vibe === 1 ? applyMistralVibe(payload).body : payload),
        redirect: 'error',
        signal,
      })
    } catch {
      if (event.req.signal.aborted) throw new HTTPError({ status: 499, message: 'client closed request' })
      if (permit.signal.aborted) throw new HTTPError({ status: 503, message: 'concurrency lease lost' })
      if (timeout.aborted) throw new HTTPError({ status: 504, message: 'upstream request timed out' })
      throw new HTTPError({ status: 502, message: 'upstream request failed' })
    }
    if (!res.ok || !res.body) {
      await cancelBody(res.body)
      const message = res.ok ? 'empty upstream response' : `upstream returned HTTP ${res.status}`
      throw new HTTPError({ status: 502, message: sanitizeError(message) })
    }
    // 仅传回 Dubias 解析所需的正文和目标数量，不转发上游凭据、Cookie 等响应头。
    return new Response(res.body, {
      headers: {
        'content-type': res.headers.get('content-type')?.includes('text/event-stream')
          ? 'text/event-stream' : 'application/json',
        'cache-control': 'no-store',
        'x-fingerprint-count': String(challenge.expected_count),
      },
    })
  })
}
