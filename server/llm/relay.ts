import { getRequestIP, type H3Event } from 'h3'
import { getDb } from '../db/index.ts'
import { gatewayError } from '../../shared/api.ts'
import { packLogBody } from '../lib/log-body.ts'
import { sanitizeError } from '../lib/sanitize.ts'
import { upstreamTimeout } from '../lib/timeout.ts'
import { tryAcquireConcurrency, type ConcurrencyPermit } from './concurrency.ts'
import {
  claimAffinityProvider,
  extractAffinityKey,
  getAffinityBinding,
  invalidateAffinityProvider,
  type AffinityBinding,
  type AffinityKey,
} from './session-affinity.ts'
import type { RoutedProvider } from './router.ts'
import { buildUpstreamHeaders } from './provider-headers.ts'
import { mergeProviderExtraBody, parseProviderExtraBody } from './provider-body.ts'
import { applyMistralVibe } from './mistral-vibe.ts'
import { loadRelaySettings } from '../settings.ts'
import {
  calcTps,
  normalizeChatUsage,
  normalizeResponsesUsage,
  type NormalizedUsage,
} from './usage.ts'
import { createSseTap } from './sse-tap.ts'
import { detectCacheAnomaly } from './cache-watch.ts'
import {
  bodyCaptureLimit,
  callWithRetries,
  cancelBody,
  clientClosedRequest,
  concatDetailChunks,
  concurrencyStateUnavailable,
  detailText,
  disableExhaustedProvider,
  errorMessage,
  isProviderFailureStatus,
  readBodyText,
  readRelayRequestBody,
  resolveRelayRoute,
  routingStateUnavailable,
  trackPermit,
  upstreamFailed,
  type UpstreamAttempt,
} from './relay-support.ts'

interface RelayOpts {
  protocol: 'chat' | 'responses'
  path: '/chat/completions' | '/responses'
}

/** llm_logs 落库行（usage/ttft/tps/error 缺省由 insertLog 兜底为 0/null；cost 不在行内传递） */
interface LogEntry {
  apiKeyId: number
  protocol: 'chat' | 'responses'
  model: string
  providerId: number
  providerName: string
  stream: 0 | 1
  status: number
  durationMs: number
  usage?: NormalizedUsage
  ttftMs?: number | null
  tps?: number | null
  error?: string | null
  clientIp: string | null
  /** 成功请求的缓存率异常标记（见 cache-watch.ts）；缺省 0 */
  cacheAnomaly?: boolean
  /** 错误请求、缓存率异常请求、TTFT 超过 SLOW_TTFT_MS 的流式请求，以及 debugMode 开启时记录；落库前经 packLogBody 编码 */
  reqBody?: string | null
  respBody?: string | null
}

/** 首 token 耗时超过该值的流式请求记录请求/响应正文（非流式 TTFT 即整体耗时，不按此记录；debugMode 开启时所有成功请求记录） */
const SLOW_TTFT_MS = 5000

/** 一次上游尝试的可交付结果：非流式 2xx 已读完 buf；流式 2xx 保证 res.body 非空；透传 4xx 未读 body */
interface RelayAttempt {
  res: Response
  upstreamStart: number
  buf: ArrayBuffer | null
  bodyAt: number
}

/**
 * 写一条 llm_logs（单条 INSERT，D1 子请求预算内）。
 *
 * cost 与 cost_pending 在同一条 INSERT 内按当前 prices 原子计算（LEFT JOIN 精确匹配
 * model + provider_id）：命中价格 → 存 cost、cost_pending=0（显式 0 价同样算命中）；
 * 未命中 → cost 保持默认 0、cost_pending=1。请求路径因此不读价格，改价也不会重算历史日志；
 * 之后新增价格由 schema 中 prices AFTER INSERT 触发器只回填 cost_pending=1 的历史行。
 */
async function insertLog(event: H3Event, row: LogEntry): Promise<void> {
  const usage = row.usage ?? { prompt: 0, completion: 0, cached: 0, total: 0 }
  const [reqBody, respBody] = await Promise.all([packLogBody(row.reqBody), packLogBody(row.respBody)])
  await getDb(event).run(
    `WITH u AS (
       SELECT ? AS prompt, ? AS completion, ? AS cached, ? AS total,
              ? AS model, ? AS provider_id
     )
     INSERT INTO llm_logs (
       api_key_id, protocol, model, provider_id, provider_name, stream, status,
       prompt_tokens, completion_tokens, cached_tokens, total_tokens,
       ttft_ms, duration_ms, tps, cost, cost_pending, error, client_ip, cache_anomaly, req_body, resp_body
     )
     SELECT ?, ?, u.model, u.provider_id, ?, ?, ?,
            u.prompt, u.completion, u.cached, u.total,
            ?, ?, ?,
            CASE WHEN p.model IS NULL THEN 0
                 ELSE ((u.prompt - u.cached) * p.input_price
                       + u.cached * p.cache_read_price
                       + u.completion * p.output_price) / 1000000.0 END,
            CASE WHEN p.model IS NULL THEN 1 ELSE 0 END,
            ?, ?, ?, ?, ?
     FROM u
     LEFT JOIN prices p ON p.model = u.model AND p.provider_id = u.provider_id`,
    usage.prompt,
    usage.completion,
    usage.cached,
    usage.total,
    row.model,
    row.providerId,
    row.apiKeyId,
    row.protocol,
    row.providerName,
    row.stream,
    row.status,
    row.ttftMs ?? null,
    row.durationMs,
    row.tps ?? null,
    row.error ?? null,
    row.clientIp,
    row.cacheAnomaly ? 1 : 0,
    reqBody,
    respBody,
  )
}

/**
 * 透传同时捕获响应文本，最多保留 limit 字节；流结束后 resolve。
 * 用于 4xx 透传分支：字节原样转发给客户端，结束后把响应体写进日志。
 */
function captureTap(source: ReadableStream<Uint8Array>, limit: number): {
  stream: ReadableStream<Uint8Array>
  text: Promise<string | null>
} {
  const chunks: Uint8Array[] = []
  let len = 0
  let resolveText: (value: string | null) => void = () => {}
  const text = new Promise<string | null>((resolve) => {
    resolveText = resolve
  })
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (len < limit) {
        chunks.push(chunk)
        len += chunk.byteLength
      }
      controller.enqueue(chunk)
    },
    flush() {
      resolveText(new TextDecoder().decode(concatDetailChunks(chunks, len, limit)))
    },
  })
  // 取消/断流：pipeTo 可能 reject，也可能在 flush 未执行时 resolve（老版本 Workers 的取消路径）；
  // 两个分支都兜底 resolveText(null)，正常 flush 已先行 resolve，Promise 首次 resolve 生效。
  const interrupted = (): void => resolveText(null)
  void source.pipeTo(stream.writable).then(interrupted, interrupted)
  return { stream: stream.readable, text }
}

export async function relayChat(event: H3Event): Promise<Response> {
  return relay(event, { protocol: 'chat', path: '/chat/completions' })
}

export async function relayResponses(event: H3Event): Promise<Response> {
  return relay(event, { protocol: 'responses', path: '/responses' })
}

/**
 * LLM 中转核心。失败处理规则：
 * - 供应商失败（网络错误/超时、5xx、除 400/413/422 外的 4xx、非流式读 body 失败、流式空 body）
 *   在同一供应商上阻塞重试 3 次，每次失败记一条日志；仍失败则在路由中禁用该 model/provider
 *   组合（显式指定供应商的请求除外）并切换下一 provider，期间不向客户端返回错误；
 * - 400/413/422 视为请求本身的问题，直接透传不重试；
 * - 流式一旦开始转发即不再切换（中途断流由 sse-tap 记 error 日志）；
 * - 客户端在重试期间断开则停止，不禁用路由。
 */
async function relay(event: H3Event, opts: RelayOpts): Promise<Response> {
  // 认证由父级 app.ts 挂载的 app.use('/v1/**', apiKeyMw) 完成（见 server/auth.ts requireApiKey），
  // 到达此处的请求必然带 apiKeyId。
  const apiKeyId = event.context.apiKeyId as number

  const clientIp = getRequestIP(event) ?? null
  const t0 = performance.now()

  const request = await readRelayRequestBody(event)
  if (request instanceof Response) return request
  const { rawBody, body, text: clientReqBody } = request
  const requestedModel = request.model
  const stream = body.stream === true

  const db = getDb(event)
  // 亲和性 settings 与路由查询互不依赖：先把 settings 查询发出去，与路由解析的 D1 往返重叠；
  // 显式 provider/model 请求不参与亲和性，但仍需读取 debugMode，因此同样复用这次查询。
  const settingsPromise = loadRelaySettings(db).then(
    (settings) => ({ ok: true as const, settings }),
    () => ({ ok: false as const }),
  )
  // model = 对外模型 id（路由/计费/并发/日志统一使用）；upstream_model 由各 provider 行的 alias 映射决定
  const route = await resolveRelayRoute(
    db,
    requestedModel,
    opts.protocol,
    event.context.allowedModels as string[],
  )
  if (route instanceof Response) return route
  const { model, candidates, explicitSelection } = route
  const requestPath = `/v1${opts.path}`

  const settingsResult = await settingsPromise
  if (!settingsResult.ok) return routingStateUnavailable()
  const settings = settingsResult.settings
  const debugMode = settings.debugMode
  const captureLimit = bodyCaptureLimit(debugMode)

  let affinityKey: AffinityKey | null = null
  let affinityBinding: AffinityBinding | null = null
  if (!explicitSelection) {
    try {
      affinityKey = await extractAffinityKey(
        apiKeyId,
        opts.protocol,
        model,
        event.req.headers,
        body,
        settings.affinity,
        requestPath,
      )
      if (affinityKey) affinityBinding = await getAffinityBinding(db, affinityKey, Date.now())
    } catch {
      return routingStateUnavailable()
    }
  }

  const base = {
    apiKeyId,
    protocol: opts.protocol,
    model,
    stream: (stream ? 1 : 0) as 0 | 1,
    clientIp,
  }
  const cacheScope = { apiKeyId, protocol: opts.protocol, model, body }
  const providerById = new Map(candidates.map((provider) => [provider.id, provider]))
  const triedProviderIds = new Set<number>()
  let attemptedUpstream = false
  let mayMutateAffinity = affinityKey !== null
  let coordinationSteps = 0
  const maxCoordinationSteps = candidates.length + 1

  const acquire = async (provider: RoutedProvider): Promise<ConcurrencyPermit | null> => {
    const permit = await tryAcquireConcurrency(db, {
      providerId: provider.id,
      model,
      providerLimit: provider.max_concurrency,
      routeLimit: provider.route_max_concurrency,
    })
    if (permit) trackPermit(event, permit)
    return permit
  }

  const logLeaseLost = async (
    provider: RoutedProvider,
    respBody: string | null = null,
  ): Promise<Response> => {
    await insertLog(event, {
      ...base,
      providerId: provider.id,
      providerName: provider.name,
      status: 503,
      durationMs: Math.round(performance.now() - t0),
      error: sanitizeError('concurrency lease lost'),
      // 没有上游响应时 respBody 保持 null；debugMode 下至少有请求体
      reqBody: debugMode ? clientReqBody : null,
      respBody,
    })
    return concurrencyStateUnavailable()
  }

  const invalidateOwnedBinding = async (providerId: number): Promise<Response | null> => {
    if (
      !affinityKey ||
      !mayMutateAffinity ||
      !affinityBinding?.owned ||
      affinityBinding.providerId !== providerId
    ) {
      return null
    }

    const ownedBinding = affinityBinding
    let invalidated: boolean
    try {
      invalidated = await invalidateAffinityProvider(db, affinityKey, ownedBinding)
    } catch {
      return routingStateUnavailable()
    }
    affinityBinding = null
    if (!invalidated) mayMutateAffinity = false
    return null
  }

  while (true) {
    let provider: RoutedProvider | null = null
    let permit: ConcurrencyPermit | null = null

    // Resolve an existing or concurrently-won sticky binding before considering priority order.
    while (affinityKey && mayMutateAffinity && affinityBinding) {
      coordinationSteps += 1
      if (coordinationSteps > maxCoordinationSteps) return routingStateUnavailable()

      const boundProvider = providerById.get(affinityBinding.providerId)
      if (!boundProvider) {
        const staleBinding = affinityBinding
        let invalidated: boolean
        try {
          invalidated = await invalidateAffinityProvider(db, affinityKey, staleBinding)
          affinityBinding = invalidated
            ? null
            : await getAffinityBinding(db, affinityKey, Date.now())
        } catch {
          return routingStateUnavailable()
        }
        continue
      }

      // A provider is attempted at most once by this request, including under claim races.
      if (triedProviderIds.has(boundProvider.id)) return routingStateUnavailable()

      try {
        permit = await acquire(boundProvider)
      } catch {
        return routingStateUnavailable()
      }
      if (!permit) {
        return gatewayError(
          429,
          'session provider is at concurrency limit',
          'rate_limit_error',
        )
      }

      let claimed: AffinityBinding
      try {
        claimed = await claimAffinityProvider(db, affinityKey, boundProvider.id, Date.now())
      } catch {
        await permit.release()
        return routingStateUnavailable()
      }
      // claim 的 CASE 让 provider_id 与 token 同时切换：返回的 provider 是本次目标即为本次 token 持有者
      if (claimed.providerId === boundProvider.id) {
        affinityBinding = claimed
        provider = boundProvider
        break
      }

      await permit.release()
      permit = null
      affinityBinding = claimed
    }

    if (!provider || !permit) {
      let redirectedToWinner = false

      // Cold/non-sticky requests follow priority, skipping candidates whose capacity is full.
      for (const candidate of candidates) {
        if (triedProviderIds.has(candidate.id)) continue

        try {
          permit = await acquire(candidate)
        } catch {
          return routingStateUnavailable()
        }
        if (!permit) continue

        if (affinityKey && mayMutateAffinity) {
          coordinationSteps += 1
          if (coordinationSteps > maxCoordinationSteps) {
            await permit.release()
            return routingStateUnavailable()
          }

          let claimed: AffinityBinding
          try {
            claimed = await claimAffinityProvider(db, affinityKey, candidate.id, Date.now())
          } catch {
            await permit.release()
            return routingStateUnavailable()
          }
          if (claimed.providerId !== candidate.id) {
            await permit.release()
            permit = null
            affinityBinding = claimed
            redirectedToWinner = true
            break
          }
          affinityBinding = claimed
        }

        provider = candidate
        break
      }

      if ((!provider || !permit) && redirectedToWinner) continue
      if (!provider || !permit) {
        if (attemptedUpstream) {
          return gatewayError(502, 'all providers failed', 'api_error')
        }
        return gatewayError(
          429,
          `all providers are at concurrency limit for model ${model}`,
          'rate_limit_error',
        )
      }
    }

    triedProviderIds.add(provider.id)
    attemptedUpstream = true

    // alias 映射、附加请求体或 Mistral Vibe 兼容需要时重写 body；都不需要时保留原始字节透传
    const extraBody = parseProviderExtraBody(provider.extra_body)
    const hasExtraBody = Object.keys(extraBody).length > 0
    const modelChanged = provider.upstream_model !== requestedModel
    const mergedBody = hasExtraBody || modelChanged
      ? mergeProviderExtraBody({ ...body, model: provider.upstream_model }, extraBody)
      : body
    // Vibe 改写只复制被改动的层级，不会污染共享的 body；切换下一个 provider 时仍用原始请求体
    const vibe = provider.mistral_vibe === 1 && opts.protocol === 'chat'
      ? applyMistralVibe(mergedBody)
      : null
    const rewriteBody = hasExtraBody || modelChanged || vibe?.changed === true
    const upstreamBody = rewriteBody
      ? new TextEncoder().encode(JSON.stringify(vibe ? vibe.body : mergedBody))
      : rawBody
    const leaseSignal = AbortSignal.any([event.req.signal, permit.signal])

    const attempt = async (): Promise<UpstreamAttempt<RelayAttempt>> => {
      // TTFT 计时起点：从发起上游连接起算；此前的 body 解析、路由、并发租约、重试等待不计入
      // 流式终点为首个输出 token 所在 chunk 的到达时刻（见 sse-tap/first-token），非流式为完整响应到达
      const upstreamStart = performance.now()
      let res: Response
      try {
        res = await fetch(provider.base_url + opts.path, {
          method: 'POST',
          headers: buildUpstreamHeaders(provider, {
            authorization: `Bearer ${provider.api_key}`,
            'content-type': 'application/json',
            'accept-encoding': 'identity',
          }),
          body: upstreamBody,
          // 超时按次计：每次重试重新起算
          signal: stream ? leaseSignal : upstreamTimeout(provider, leaseSignal),
        })
      } catch (err) {
        return upstreamFailed(502, `${provider.name}: ${errorMessage(err)}`)
      }
      if (permit.signal.aborted) {
        await cancelBody(res.body)
        return { kind: 'leaseLost' }
      }
      if (isProviderFailureStatus(res.status)) {
        return upstreamFailed(res.status, `${provider.name}: ${res.status}`, await readBodyText(res.body, captureLimit))
      }
      if (res.status >= 400 || stream) {
        if (res.status < 400 && !res.body) return upstreamFailed(502, `${provider.name}: empty response body`)
        return { kind: 'response', value: { res, upstreamStart, buf: null, bodyAt: 0 } }
      }
      try {
        const buf = await res.arrayBuffer()
        return { kind: 'response', value: { res, upstreamStart, buf, bodyAt: performance.now() } }
      } catch (err) {
        return upstreamFailed(502, `${provider.name}: ${errorMessage(err)}`)
      }
    }

    const result = await callWithRetries(event, permit, attempt, (failure, label) =>
      insertLog(event, {
        ...base,
        providerId: provider.id,
        providerName: provider.name,
        status: failure.status,
        durationMs: Math.round(performance.now() - t0),
        error: sanitizeError(`${failure.error} (${label})`),
        reqBody: clientReqBody,
        respBody: failure.respBody,
      }),
    )
    if (result.kind === 'leaseLost') {
      await permit.release()
      return logLeaseLost(provider)
    }
    if (result.kind === 'failed') {
      await permit.release()
      if (event.req.signal.aborted) return clientClosedRequest()
      const stateError =
        (await invalidateOwnedBinding(provider.id)) ?? (await disableExhaustedProvider(db, route, provider.id))
      if (stateError) return stateError
      continue
    }
    const { res, upstreamStart } = result.value

    if (res.status >= 400) {
      // 4xx 响应必带 body 流：无 body 的上游状态码只有 101/204/205/304
      const source = res.body as ReadableStream<Uint8Array>
      const headers = new Headers(res.headers)
      headers.delete('content-length')
      // 透传同时捕获响应体；响应体结束后落库完整请求/响应（仅错误请求记录）
      const tap = captureTap(source, captureLimit)
      const durationMs = Math.round(performance.now() - t0)
      event.waitUntil(
        (async () => {
          const respBody = await tap.text
          await permit.release()
          await insertLog(event, {
            ...base,
            providerId: provider.id,
            providerName: provider.name,
            status: res.status,
            durationMs,
            error: sanitizeError(`upstream ${res.status}`),
            reqBody: clientReqBody,
            respBody,
          })
        })(),
      )
      return new Response(tap.stream, {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    }

    if (!stream) {
      const buf = result.value.buf as ArrayBuffer
      const bodyAt = result.value.bodyAt
      await permit.release()
      if (permit.signal.aborted) {
        return logLeaseLost(provider, debugMode ? detailText(buf, captureLimit) : null)
      }

      let usageRaw: unknown = null
      try {
        const parsed = JSON.parse(new TextDecoder().decode(buf)) as { usage?: unknown }
        usageRaw = parsed.usage ?? null
      } catch {
        // usage 解析失败不影响透传
      }
      const durationMs = Math.round(performance.now() - t0)
      // 非流式首/尾 token 同时到达：TTFT = 上游起点 → 完整响应到达
      const ttftMs = Math.round(bodyAt - upstreamStart)
      const usage =
        opts.protocol === 'chat'
          ? normalizeChatUsage(usageRaw)
          : normalizeResponsesUsage(usageRaw)
      const tps = calcTps(usage.completion, durationMs, null, false)
      const headers = new Headers(res.headers)
      headers.delete('content-length')
      event.waitUntil(
        (async () => {
          const cacheAnomaly = await detectCacheAnomaly(db, cacheScope, usage)
          const keepBody = debugMode || cacheAnomaly
          await insertLog(event, {
            ...base,
            providerId: provider.id,
            providerName: provider.name,
            status: res.status,
            usage,
            ttftMs,
            durationMs,
            tps,
            cacheAnomaly,
            reqBody: keepBody ? clientReqBody : null,
            respBody: keepBody ? detailText(buf, captureLimit) : null,
          })
        })(),
      )
      return new Response(buf, {
        status: res.status,
        statusText: res.statusText,
        headers,
      })
    }

    // attempt 已保证流式 2xx 的 body 非空
    const source = res.body as ReadableStream<Uint8Array>
    if (permit.signal.aborted) {
      await cancelBody(source)
      await permit.release()
      return logLeaseLost(provider)
    }

    // tap owns source.pipeTo(writable); permit release happens before billing/logging I/O.
    const tap = createSseTap(opts.protocol, source, captureLimit)
    const headers = new Headers(res.headers)
    headers.delete('content-length')
    const out = new Response(tap.stream.readable, {
      status: res.status,
      statusText: res.statusText,
      headers,
    })
    event.waitUntil(
      (async () => {
        const { usageRaw, error } = await tap.finish()
        await permit.release()
        const endAt = performance.now()
        const durationMs = Math.round(endAt - t0)
        const firstTokenAt = tap.firstTokenAt()
        const ttftMs = firstTokenAt !== null ? Math.round(firstTokenAt - upstreamStart) : null
        const usage =
          opts.protocol === 'chat'
            ? normalizeChatUsage(usageRaw)
            : normalizeResponsesUsage(usageRaw)
        // tps 分母同样以上游起点计，保持「流结束 − 首 chunk」生成窗口语义不变
        const tps = calcTps(usage.completion, Math.round(endAt - upstreamStart), ttftMs, true)
        const finalError = permit.signal.aborted ? 'concurrency lease lost' : error
        // 断流/租约丢失的用量记为 0，不参与缓存率判定
        const cacheAnomaly = finalError === null && (await detectCacheAnomaly(db, cacheScope, usage))
        const keepBody = debugMode || cacheAnomaly || (ttftMs !== null && ttftMs > SLOW_TTFT_MS)
        await insertLog(event, {
          ...base,
          providerId: provider.id,
          providerName: provider.name,
          status: res.status,
          usage,
          ttftMs,
          durationMs,
          tps,
          error: finalError !== null ? sanitizeError(finalError) : null,
          cacheAnomaly,
          reqBody: keepBody ? clientReqBody : null,
          respBody: keepBody ? tap.bodyText() : null,
        })
      })(),
    )
    return out
  }
}
