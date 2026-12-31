/** 轻量 fetch 封装：自动带 Bearer、同源 baseURL、401 清 token 跳登录 */
import { useAuthStore } from '../stores/auth'

/** 接口请求失败；调用方统一按 Error.message 展示 */
class ApiError extends Error {}

interface ApiOptions {
  method?: string
  body?: unknown
  query?: Record<string, string | number | undefined | null>
  signal?: AbortSignal
}

/** 保留成功响应的正文流和响应头；鉴权和错误处理与普通管理接口一致。 */
export async function apiResponse(path: string, options: ApiOptions = {}): Promise<Response> {
  const auth = useAuthStore()
  const url = new URL(path, window.location.origin)
  for (const [k, v] of Object.entries(options.query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  const headers: Record<string, string> = {}
  if (auth.token) headers.authorization = `Bearer ${auth.token}`
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  })
  if (res.status === 401) {
    auth.logout()
    // 避免在登录页重复跳转
    if (window.location.pathname !== '/login') window.location.href = '/login'
    throw new ApiError('unauthorized')
  }
  if (!res.ok) {
    const text = await res.text()
    let data: unknown
    try { data = JSON.parse(text) } catch { data = undefined }
    const msg = (data as { error?: { message?: string }; message?: string } | undefined)?.error?.message
      ?? (data as { message?: string } | undefined)?.message
      ?? `HTTP ${res.status}`
    throw new ApiError(msg)
  }
  return res
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const text = await apiText(path, options)
  let data: unknown
  try { data = text ? JSON.parse(text) : undefined } catch { data = text }
  return data as T
}

/** 纯文本接口（日志正文）：原样返回响应文本，不做 JSON 解析 */
export async function apiText(path: string, options: ApiOptions = {}): Promise<string> {
  return (await apiResponse(path, options)).text()
}
