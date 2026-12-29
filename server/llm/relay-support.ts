import { onDispose, type H3Event } from 'h3'
import { gatewayError } from '../../shared/api.ts'
import type { Db } from '../db/types.ts'
import type { ConcurrencyPermit } from './concurrency.ts'
import {
  disableRouteProvider,
  resolveExplicitRoute,
  resolveRoute,
  type RouteProtocol,
  type RoutedProvider,
} from './router.ts'

/**
 * relay.ts / embed.ts 共用：请求体读取与校验、候选路由解析、并发租约跟踪、
 * 503 构造、错误详情读取与截断。只放两条中继路径语义完全一致的逻辑。
 */

export function routingStateUnavailable(): Response {
  return gatewayError(503, 'routing state unavailable', 'api_error')
}

export function concurrencyStateUnavailable(): Response {
  return gatewayError(503, 'concurrency state unavailable', 'api_error')
}

/** 客户端在重试期间断开：不再切换供应商，也不把这次失败算到供应商头上 */
export function clientClosedRequest(): Response {
  return gatewayError(499, 'client closed request', 'api_error')
}

/** 同一供应商首次失败后的阻塞重试次数（总尝试 = 1 + UPSTREAM_RETRIES） */
export const UPSTREAM_RETRIES = 3
const RETRY_DELAYS_MS = [500, 1000, 2000]

export interface UpstreamFailure {
  status: number
  error: string
  respBody: string | null
}

export type UpstreamAttempt<T> =
  | { kind: 'response'; value: T }
  | ({ kind: 'failed' } & UpstreamFailure)
  | { kind: 'leaseLost' }

export function upstreamFailed(status: number, error: string, respBody: string | null = null): UpstreamAttempt<never> {
  return { kind: 'failed', status, error, respBody }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 上游状态码是否算供应商失败（参与重试与路由禁用）：5xx 与除 400/413/422 外的 4xx。
 * 400/413/422 是请求本身的问题，换供应商也会失败，原样透传给客户端，不禁用路由。
 */
export function isProviderFailureStatus(status: number): boolean {
  if (status >= 500) return true
  return status >= 400 && status !== 400 && status !== 413 && status !== 422
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  // tsconfig.server.json 的 lib 不含 Promise.withResolvers（ES2024），用 executor 形式
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * 在同一供应商、同一并发租约上阻塞重试：attempt 返回 failed 时记一条失败日志，按 0.5/1/2 秒
 * 退避后重试，最多 UPSTREAM_RETRIES 次。租约丢失立即返回 leaseLost；客户端断开时停止重试并
 * 返回最后一次失败。返回 failed 表示重试已耗尽，由调用方禁用路由并切换下一供应商。
 */
export async function callWithRetries<T>(
  event: H3Event,
  permit: ConcurrencyPermit,
  attempt: () => Promise<UpstreamAttempt<T>>,
  logFailure: (failure: UpstreamFailure, label: string) => Promise<void>,
): Promise<UpstreamAttempt<T>> {
  const waitSignal = AbortSignal.any([event.req.signal, permit.signal])
  for (let n = 1; ; n++) {
    const result = await attempt()
    if (result.kind !== 'failed') return result
    if (permit.signal.aborted) return { kind: 'leaseLost' }
    await logFailure(result, `attempt ${n}/${UPSTREAM_RETRIES + 1}`)
    if (n > UPSTREAM_RETRIES || event.req.signal.aborted) return result
    await delay(RETRY_DELAYS_MS[n - 1]!, waitSignal)
    if (permit.signal.aborted) return { kind: 'leaseLost' }
    if (event.req.signal.aborted) return result
  }
}

/** 重试耗尽后的路由处置：显式指定供应商的请求不改路由，其余禁用该 model/provider 组合 */
export async function disableExhaustedProvider(
  db: Db,
  route: ResolvedRoute,
  providerId: number,
): Promise<Response | null> {
  if (route.explicitSelection) return null
  try {
    await disableRouteProvider(db, route.model, providerId)
  } catch {
    return routingStateUnavailable()
  }
  return null
}

export async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return
  try {
    await body.cancel()
  } catch {
    // The connection is already ending; permit release must still proceed.
  }
}

/** 非调试模式的正文捕获上限 256KB（超出截断，防止异常大响应撑爆单行） */
const MAX_DETAIL_BODY = 256 * 1024
/** 调试模式的正文捕获上限 1MB */
const MAX_DEBUG_BODY = 1024 * 1024

/** 正文捕获上限：每个请求按 debugMode 算一次，传给所有捕获点 */
export function bodyCaptureLimit(debugMode: boolean): number {
  return debugMode ? MAX_DEBUG_BODY : MAX_DETAIL_BODY
}

/** 拼接已累积的 chunk，最多 limit 字节 */
export function concatDetailChunks(chunks: Uint8Array[], len: number, limit: number): Uint8Array {
  const all = new Uint8Array(Math.min(len, limit))
  let off = 0
  for (const c of chunks) {
    const slice = c.subarray(0, Math.min(c.byteLength, all.byteLength - off))
    all.set(slice, off)
    off += slice.byteLength
    if (off >= all.byteLength) break
  }
  return all
}

/** 响应文本，最多解码 limit 字节 */
export function detailText(bytes: Uint8Array | ArrayBuffer, limit: number): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return new TextDecoder().decode(view.subarray(0, limit))
}

/** 读取错误响应为文本，最多读取 limit 字节，其余取消 */
export async function readBodyText(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string | null> {
  if (!body) return null
  try {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let len = 0
    while (len < limit) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      len += value.byteLength
    }
    void reader.cancel().catch(() => {})
    return new TextDecoder().decode(concatDetailChunks(chunks, len, limit))
  } catch {
    return null
  }
}

/** 租约跟踪：请求结束（含客户端断开）时释放，finished 用于 waitUntil 收尾 */
export function trackPermit(event: H3Event, permit: ConcurrencyPermit): void {
  onDispose(event, () => permit.release())
  event.waitUntil(permit.finished)
}

export interface RelayRequestBody {
  /** 原始 bytes：逐 provider 原样重放 */
  rawBody: ArrayBuffer
  /** 解析对象：仅用于 routing/session 状态 */
  body: Record<string, unknown>
  model: string
  /** 客户端原始请求体文本（调试模式或错误等需要详情的请求落库 req_body） */
  text: string
}

/** 读取并校验请求体；失败返回 400 响应。 */
export async function readRelayRequestBody(event: H3Event): Promise<RelayRequestBody | Response> {
  let rawBody: ArrayBuffer
  try {
    rawBody = await event.req.arrayBuffer()
  } catch {
    return gatewayError(400, 'failed to read request body')
  }

  try {
    const text = new TextDecoder().decode(rawBody)
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return gatewayError(400, 'invalid JSON body')
    }
    const body = parsed as Record<string, unknown>
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return gatewayError(400, 'missing model parameter')
    }
    return { rawBody, body, model: body.model, text }
  } catch {
    return gatewayError(400, 'invalid JSON body')
  }
}

export interface ResolvedRoute {
  /** 对外模型 id（路由/计费/并发/日志统一使用） */
  model: string
  candidates: RoutedProvider[]
  /** 请求带 provider 前缀 → 跳过粘性绑定 */
  explicitSelection: boolean
}

/**
 * 解析候选 provider；路由状态不可用 → 503，无候选 → 404。
 * allowedModels 非空时只允许其中的对外模型 id（显式 provider/model 校验斜杠后的模型 id），
 * 其余模型直接返回 403。
 */
export async function resolveRelayRoute(
  db: Db,
  requestedModel: string,
  protocol: RouteProtocol,
  allowedModels: readonly string[],
): Promise<ResolvedRoute | Response> {
  try {
    const explicit = await resolveExplicitRoute(db, requestedModel, protocol)
    let resolved: ResolvedRoute
    if (explicit.matched) {
      if (!explicit.provider) return gatewayError(explicit.status, explicit.message)
      resolved = { model: explicit.model, candidates: [explicit.provider], explicitSelection: true }
    } else {
      const routed = await resolveRoute(db, requestedModel)
      const candidates =
        protocol === 'responses'
          ? routed.filter((provider) => provider.type === 'llm' && provider.supports_responses === 1)
          : routed
      if (candidates.length === 0) {
        return gatewayError(404, `no provider for model ${requestedModel}`)
      }
      resolved = { model: requestedModel, candidates, explicitSelection: false }
    }

    if (allowedModels.length > 0 && !allowedModels.includes(resolved.model)) {
      return gatewayError(403, `model ${resolved.model} is not allowed for this API key`)
    }
    return resolved
  } catch {
    return routingStateUnavailable()
  }
}
