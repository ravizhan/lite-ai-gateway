/**
 * 前后端共享类型、API 路径契约与网关错误信封工具。
 * server/ 用带 .ts 后缀的相对路径 import；src/ 用相对路径或 @/ 别名 import。
 */

// ---------- DB 行类型（与 server/db/schema.sql 对齐） ----------

export interface ProviderRow {
  id: number
  name: string
  base_url: string
  api_key: string
  type: 'llm' | 'embedding'
  enabled: number
  supports_responses: number
  timeout_ms: number
  max_concurrency: number
  transform_code: string
  /** JSON 对象文本：附加到每个上游请求的请求头，同名覆盖默认头 */
  headers: string
  /** JSON 对象文本：合并进每个上游请求体，同名覆盖客户端值（model/stream 除外） */
  extra_body: string
  /** 1 = /v1/chat/completions 应用 Mistral Vibe 兼容改写（metadata.call_source=vibe_code + 严格字段规整） */
  mistral_vibe: number
  created_at: string
}

export interface ModelRow {
  id: number
  provider_id: number
  model: string
  alias: string
  discovered: number
  enabled: number
}

export interface PriceRow {
  model: string
  provider_id: number
  input_price: number
  output_price: number
  cache_read_price: number
}

export interface ModelRouteRow {
  model: string
  provider_id: number
  priority: number
  enabled: number
  max_concurrency: number
}

export interface ApiKeyRow {
  id: number
  name: string
  key: string
  enabled: number
  /** 允许调用的对外模型 id（JSON 数组文本）；空数组 = 不限制 */
  allowed_models: string
  created_at: string
}

/** 解析 api_keys.allowed_models 的 JSON 文本；空数组表示该 key 可调用全部模型 */
export function parseAllowedModels(raw: string): string[] {
  const value: unknown = JSON.parse(raw)
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

export interface LlmLogRow {
  id: number
  ts: string
  api_key_id: number | null
  protocol: 'chat' | 'responses' | string
  model: string
  provider_id: number | null
  provider_name: string | null
  stream: number
  status: number
  prompt_tokens: number
  completion_tokens: number
  cached_tokens: number
  total_tokens: number
  ttft_ms: number | null
  duration_ms: number
  tps: number | null
  cost: number
  /** 1 = 尚未定价，首次配置价格后补算；0 = 已计价或不计费。 */
  cost_pending: number
  error: string | null
  client_ip: string | null
  /** 1 = 成功请求的缓存率异常（相对对话峰值突降或持续偏低）；成功请求的正文在该标记为 1 或 debugMode 开启时记录 */
  cache_anomaly: number
}

/**
 * GET /api/admin/logs/:id：列表行 + 正文是否存在（错误请求、缓存率异常请求、TTFT > 5s 的流式请求，
 * 以及 debugMode 开启时的请求有值）。
 * 正文文本经 GET /api/admin/logs/:id/req_body|resp_body 获取。
 */
export interface LlmLogDetail extends LlmLogRow {
  has_req_body: number
  has_resp_body: number
}

export type McpServerType = 'stdio' | 'sse' | 'streamable-http'

export interface McpServerRow {
  id: number
  name: string
  type: McpServerType
  command: string | null
  args: string | null
  env: string | null
  url: string | null
  headers: string | null
  enabled: number
}

export interface McpGroupRow {
  id: number
  name: string
  description: string
}

/** MCP 能力类型（与 mcp_capabilities.kind / mcp_group_capabilities.kind 对齐） */
export type McpCapabilityKind = 'tool' | 'prompt' | 'resource'

/** 能力快照行：detail 为能力完整 JSON（resource 的 name = uri） */
export interface McpCapabilitySnapshot {
  server_id: number
  kind: McpCapabilityKind
  name: string
  detail: string
}

/** 能力计数（按 kind + 合计） */
export interface McpCapabilityCounts {
  tools: number
  prompts: number
  resources: number
  total: number
}

/** 分组能力选择项（白名单） */
export interface McpGroupCapabilitySelection {
  server_id: number
  kind: McpCapabilityKind
  name: string
}

/** 分组 + 能力白名单 + 本地 web_search 开关（GET/POST/PUT /api/admin/mcp/groups 行） */
export interface McpGroupWithCapabilities extends McpGroupRow {
  capabilities: McpGroupCapabilitySelection[]
  /** mcp_group_web_search 有行 = 1（暴露内置 web_search）；0 = 不暴露 */
  web_search: 0 | 1
  /** mcp_group_web_fetch 有行 = 1（暴露内置 web_fetch）；0 = 不暴露 */
  web_fetch: 0 | 1
}

export interface McpLogRow {
  id: number
  ts: string
  direction: string
  group_name: string | null
  server_name: string | null
  method: string
  tool_name: string | null
  duration_ms: number
  ok: number
  error: string | null
}

/** GET /api/admin/mcp/logs/:id：列表行 + 正文是否存在；正文文本经 /:id/request_body|response_body 获取 */
export interface McpLogDetail extends McpLogRow {
  /** 1 = 有入站 JSON-RPC 消息原文（请求/通知）；协议层前被拒的请求为原始 HTTP 请求体 */
  has_request_body: number
  /** 1 = 有发给客户端的完整 JSON-RPC 响应原文（成功与失败均记录）；通知或无响应时为 0 */
  has_response_body: number
}

// ---------- API 响应 ----------

export interface Paged<T> {
  rows: T[]
  total: number
}

export interface AdminInfo {
  runtime: 'node' | 'cloudflare'
  version: string
  db: 'sqlite' | 'd1'
}

// ---------- Gateway settings ----------

export type AffinityKeySourceType = 'header' | 'body' | 'derived'

export interface AffinityKeySource {
  type: AffinityKeySourceType
  /** Header name or dotted body path; derived sources must use an empty key. */
  key: string
}

export interface AffinityRule {
  name: string
  enabled: boolean
  modelPattern: string
  pathPattern: string
  userAgent: string
  valuePattern: string
  /** 0 inherits the global affinity TTL. */
  ttlSeconds: number
  keySources: AffinityKeySource[]
}

export interface AffinitySettings {
  enabled: boolean
  ttlSeconds: number
  rules: AffinityRule[]
}

export interface GatewaySettings {
  affinity: AffinitySettings
}

/** GET/PUT /api/admin/settings/debug：开启后成功请求（chat/responses/embedding）也记录请求与响应正文；默认关闭。 */
export interface DebugModeSettings {
  debugMode: boolean
}

/** 未配置亲和性时的默认设置：单条 default rule，按序匹配常见会话标识 header/body 字段。 */
export const DEFAULT_AFFINITY_SETTINGS: AffinitySettings = {
  enabled: true,
  ttlSeconds: 3600,
  rules: [
    {
      name: 'default',
      enabled: true,
      modelPattern: '',
      pathPattern: '',
      userAgent: '',
      valuePattern: '',
      ttlSeconds: 0,
      keySources: [
        { type: 'header', key: 'X-Claude-Code-Session-Id' },
        { type: 'header', key: 'Session-Id' },
        { type: 'header', key: 'Session_id' },
        { type: 'header', key: 'X-Session-ID' },
        { type: 'header', key: 'X-Session-Affinity' },
        { type: 'header', key: 'X-Client-Request-Id' },
        { type: 'body', key: 'session_id' },
        { type: 'body', key: 'sessionId' },
        { type: 'body', key: 'prompt_cache_key' },
        { type: 'body', key: 'conversation.id' },
        { type: 'body', key: 'conversation' },
        { type: 'body', key: 'metadata.user_id' },
        { type: 'body', key: 'conversation_id' },
        { type: 'derived', key: '' },
      ],
    },
  ],
}

export const DEFAULT_GATEWAY_SETTINGS: GatewaySettings = {
  affinity: DEFAULT_AFFINITY_SETTINGS,
}

export interface StatsResult {
  totals: {
    requests: number
    prompt_tokens: number
    completion_tokens: number
    cached_tokens: number
    total_tokens: number
    cost: number
    avg_ttft_ms: number | null
    avg_tps: number | null
  }
  modelBuckets: { ts: string; model: string; requests: number; cost: number; tokens: number }[]
  tokenFlows: {
    model: string
    provider_id: number | null
    provider_name: string
    total_tokens: number
    requests: number
    cost: number
    prompt_tokens: number
    cached_tokens: number
  }[]
}

export interface DiscoverResult {
  /** 上游 /models 返回的模型 id（去重，未写库） */
  models: string[]
}

export interface ProviderModelsSyncResult {
  added: number
  removed: number
}

/**
 * GET /api/admin/fingerprints/targets 行：可用于指纹测试的 provider/model 组合。
 * id 为 models.id；仅启用的 LLM 供应商与其已启用模型，不含任何凭据。
 */
export interface FingerprintTarget {
  id: number
  provider_id: number
  provider_name: string
  model: string
  alias: string
  supports_responses: number
}

export interface McpTestResult {
  ok: boolean
  tools: number
  error?: string
}

/** GET /api/admin/mcp/servers 行：附能力计数 */
export interface McpServerWithCounts extends McpServerRow {
  tool_count: number
  prompt_count: number
  resource_count: number
}

/** 单 server 能力明细 + 计数（GET /api/admin/mcp/capabilities 的 servers[] 元素） */
export interface McpServerCapabilities {
  server_id: number
  server_name: string
  capabilities: McpCapabilitySnapshot[]
  counts: McpCapabilityCounts
}

/** GET /api/admin/mcp/capabilities 响应（分组选择 UI 用） */
export interface McpCapabilitiesResult {
  servers: McpServerCapabilities[]
}

/** MCP 能力 prompt 覆盖行（mcp_prompt_overrides） */
export interface McpPromptOverrideRow {
  server_id: number
  kind: McpCapabilityKind
  name: string
  prompt: string
  updated_at: string
}

/** GET /api/admin/mcp/tools 单条能力：快照 + 默认/生效 prompt（override ?? 快照 description） */
export interface McpToolPromptItem {
  kind: McpCapabilityKind
  name: string
  detail: string
  default_prompt: string
  prompt: string
  overridden: 0 | 1
}

/** 单 server 的能力 prompt 列表（GET /api/admin/mcp/tools 的 servers[] 元素） */
export interface McpServerToolPrompts {
  server_id: number
  server_name: string
  server_type: McpServerType
  enabled: number
  items: McpToolPromptItem[]
}

/** GET /api/admin/mcp/tools 响应（工具列表页用） */
export interface McpToolPromptsResult {
  servers: McpServerToolPrompts[]
}

/** LLM 网关错误信封（与上游 the platform 形态一致） */
interface GatewayError {
  error: { message: string; type: string; param: string | null; code: string | null }
}

// ---------- 工具 ----------

/** 网关错误信封工厂（server 侧用） */
export function gatewayError(status: number, message: string, type = 'invalid_request_error'): Response {
  const body: GatewayError = { error: { message, type, param: null, code: null } }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
