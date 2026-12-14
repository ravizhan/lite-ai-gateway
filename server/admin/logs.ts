import type { H3 } from 'h3'
import { HTTPError, getQuery, getRouterParam } from 'h3'
import { requireAdmin } from '../auth.ts'
import { getDb } from '../db/index.ts'
import { logBodyResponse } from '../lib/log-body.ts'
import { mustGet, normalizeTs, pagingParams, routeId } from './common.ts'
import type { LlmLogDetail, LlmLogRow, Paged } from '../../shared/api.ts'

/** 列表列：不含 req_body/resp_body（brotli BLOB，只由正文接口原样返回） */
const LIST_COLUMNS = `id, ts, api_key_id, protocol, model, provider_id, provider_name, stream, status,
  prompt_tokens, completion_tokens, cached_tokens, total_tokens, ttft_ms, duration_ms, tps,
  cost, cost_pending, error, client_ip, cache_anomaly`

export function registerLogs(app: H3): void {
  // 请求日志：分页 + 过滤，ts 倒序
  app.get('/api/admin/logs', async (event) => {
    requireAdmin(event)
    const db = getDb(event)
    const q = getQuery(event)

    const { limit, offset } = pagingParams(event)

    // WHERE 动态拼接，参数全部走绑定
    const where: string[] = []
    const params: (string | number)[] = []
    if (typeof q.model === 'string' && q.model) {
      where.push('model LIKE ?')
      params.push(`%${q.model}%`)
    }
    if (q.protocol === 'chat' || q.protocol === 'responses' || q.protocol === 'embedding') {
      where.push('protocol = ?')
      params.push(q.protocol)
    }
    const providerId = Number(q.providerId)
    if (Number.isInteger(providerId) && providerId > 0) {
      where.push('provider_id = ?')
      params.push(providerId)
    }
    const status = Number(q.status)
    if (Number.isInteger(status) && status >= 0) {
      where.push('status = ?')
      params.push(status)
    }
    if (q.cacheAnomaly === '1') where.push('cache_anomaly = 1')
    if (typeof q.from === 'string' && q.from) {
      where.push('ts >= ?')
      params.push(normalizeTs(q.from))
    }
    if (typeof q.to === 'string' && q.to) {
      where.push('ts <= ?')
      params.push(normalizeTs(q.to))
    }
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''

    // 计数与分页互不依赖：同一 D1 session 上并发发出，往返重叠（Node 端同样减少串行等待）
    const [totalRow, rows] = await Promise.all([
      mustGet<{ total: number }>(db, `SELECT count(*) AS total FROM llm_logs${whereSql}`, ...params),
      db.all<LlmLogRow>(
        `SELECT ${LIST_COLUMNS} FROM llm_logs${whereSql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      ),
    ])
    const result: Paged<LlmLogRow> = { rows, total: totalRow.total }
    return result
  })

  // 单条日志详情：只标记正文是否存在（调试模式、错误、缓存率异常与慢 TTFT 请求有值）
  app.get('/api/admin/logs/:id', async (event) => {
    requireAdmin(event)
    const id = routeId(event)
    const row = await getDb(event).get<LlmLogDetail>(
      `SELECT ${LIST_COLUMNS}, req_body IS NOT NULL AS has_req_body, resp_body IS NOT NULL AS has_resp_body
       FROM llm_logs WHERE id = ?`,
      id,
    )
    if (!row) throw new HTTPError({ status: 404, message: 'log not found' })
    return row
  })

  // 单条日志正文：库中压缩字节原样返回，浏览器按 Content-Encoding 解压
  app.get('/api/admin/logs/:id/:field', async (event) => {
    requireAdmin(event)
    const id = routeId(event)
    const field = getRouterParam(event, 'field')
    if (field !== 'req_body' && field !== 'resp_body') throw new HTTPError({ status: 404, message: 'unknown field' })
    const row = await getDb(event).get<{ body: unknown }>(`SELECT ${field} AS body FROM llm_logs WHERE id = ?`, id)
    if (row?.body == null) throw new HTTPError({ status: 404, message: 'body not found' })
    return logBodyResponse(event.req.headers.get('accept-encoding'), row.body)
  })
}
