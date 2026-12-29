import type { H3 } from 'h3'
import { getDb } from '../db/index.ts'
import { relayEmbeddings } from './embed.ts'
import { relayChat, relayResponses } from './relay.ts'

/**
 * LLM 中转公开端点。
 * 认证（api key）由父级在 app.ts 通过 app.use('/v1/**', apiKeyMw) 统一挂载
 * （见 server/auth.ts requireApiKey，校验通过后挂 event.context.apiKeyId），
 * 各 handler 不再重复校验；relay 只读取中间件写入的 apiKeyId。
 */
export function registerLlm(app: H3): void {
  app.post('/v1/chat/completions', relayChat)
  app.post('/v1/responses', relayResponses)
  app.post('/v1/embeddings', relayEmbeddings)

  // 网关模型列表（仅对外 id）：已启用供应商上 model_routes 出现过的模型名 ∪ models 表 enabled 行的
  // 对外 id（alias 优先；禁用模型、关闭的供应商与映射前的原始模型名均不暴露，UNION 去重）。
  // key 配置了可用模型时只返回其中的模型。
  app.get('/v1/models', async (event) => {
    const db = getDb(event)
    const allowed = event.context.allowedModels as string[]
    const allowedSet = allowed.length > 0 ? new Set(allowed) : null
    const rows = await db.all<{ model: string }>(
      `SELECT r.model FROM model_routes r
       JOIN providers p ON p.id = r.provider_id
       WHERE p.enabled = 1
       UNION
       SELECT COALESCE(NULLIF(m.alias, ''), m.model) FROM models m
       JOIN providers p ON p.id = m.provider_id
       WHERE m.enabled = 1 AND p.enabled = 1`,
    )
    const data = rows
      .filter((r) => !allowedSet || allowedSet.has(r.model))
      .map((r) => ({
        id: r.model,
        object: 'model',
        created: 0,
        owned_by: 'lite-ai-gateway',
      }))
    return new Response(JSON.stringify({ object: 'list', data }), {
      headers: { 'content-type': 'application/json' },
    })
  })
}
