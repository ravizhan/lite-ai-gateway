/** providers.extra_body 存 JSON 对象文本；无法解析时按空对象处理（写入时已校验） */
export function parseProviderExtraBody(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Record<string, unknown>
}

/**
 * 把附加请求体合并进发往上游的 JSON：同名键由附加值覆盖，
 * model 与 stream 始终保留网关已确定的值（上游模型映射与响应读取方式都依赖它们）。
 */
export function mergeProviderExtraBody(
  body: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(extra).length === 0) return body
  const merged: Record<string, unknown> = { ...body, ...extra, model: body.model }
  if ('stream' in body) merged.stream = body.stream
  else delete merged.stream
  return merged
}
