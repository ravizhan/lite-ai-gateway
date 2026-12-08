import type { ProviderRow } from '../../shared/api.ts'

/** providers.headers 存 JSON 对象文本；无法解析时按空对象处理（写入时已校验） */
export function parseProviderHeaders(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value === 'string') headers[name] = value
  }
  return headers
}

/** 默认请求头 + 提供商自定义头；同名（不区分大小写）由自定义值覆盖 */
export function buildUpstreamHeaders(
  provider: Pick<ProviderRow, 'headers'>,
  defaults: Record<string, string>,
): Headers {
  const headers = new Headers(defaults)
  for (const [name, value] of Object.entries(parseProviderHeaders(provider.headers))) {
    headers.set(name, value)
  }
  return headers
}
