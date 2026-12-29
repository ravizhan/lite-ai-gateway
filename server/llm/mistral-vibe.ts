/**
 * Mistral Vibe 兼容改写（仅 /v1/chat/completions，由 providers.mistral_vibe 开启）。
 *
 * Vibe 计费识别依赖 metadata.call_source；Mistral 的 chat 请求体按 OpenAPI schema 严格校验，
 * 未知字段会 422 extra_forbidden。这里只处理两类问题：写入计费标记，以及客户端历史里常见的
 * thinking 字段、别名和 OpenAI 专有字段。tools、tool_choice、response_format 原样保留。
 *
 * 纯函数：只复制被改动的层级，绝不修改传入的 body；没有改动时返回原对象并置 changed = false，
 * 调用方据此保留原始字节透传。
 */

export interface MistralVibeResult {
  body: Record<string, unknown>
  changed: boolean
}

const THINKING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'] as const

const DROPPED_FIELDS = [
  'store',
  'stream_options',
  'user',
  'logit_bias',
  'prompt_cache_retention',
  'safety_identifier',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从各种 reasoning 形状里取文本：字符串、文本块数组、{ text/summary } 对象。 */
function collectText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map(collectText)
      .filter((text) => text.length > 0)
      .join('\n')
  }
  if (isRecord(value)) {
    for (const key of ['text', 'content', 'summary'] as const) {
      const text = collectText(value[key])
      if (text.length > 0) return text
    }
  }
  return ''
}

/**
 * 把别名转成 Mistral 原生字段：原生字段缺失或为 null 时才采用别名值，别名一律删除。
 * 返回是否改动。
 */
function mapAlias(target: string, aliases: readonly string[], body: Record<string, unknown>): boolean {
  let changed = false
  if (!(target in body) || body[target] === null) {
    for (const alias of aliases) {
      if (!(alias in body)) continue
      const value = body[alias]
      if (value === undefined || value === null) continue
      body[target] = value
      changed = true
      break
    }
  }
  for (const alias of aliases) {
    if (!(alias in body)) continue
    delete body[alias]
    changed = true
  }
  return changed
}

/** 删除内容块上的 cache_control（Anthropic 客户端常见的透传字段）。 */
function transformContentPart(part: unknown): unknown {
  if (!isRecord(part) || !('cache_control' in part)) return part
  const next = { ...part }
  delete next.cache_control
  return next
}

/** 改写单条消息；没有改动时返回原对象，调用方据此只复制变化的消息。 */
function transformMessage(input: unknown): unknown {
  if (!isRecord(input)) return input

  let message = input
  let changed = false
  const ensure = (): Record<string, unknown> => {
    if (message === input) message = { ...input }
    return message
  }

  if (message.role === 'developer') {
    ensure().role = 'system'
    changed = true
  }
  if (message.role !== 'tool' && 'name' in message) {
    delete ensure().name
    changed = true
  }
  if (message.role === 'assistant' && 'refusal' in message) {
    delete ensure().refusal
    changed = true
  }
  if ('cache_control' in message) {
    delete ensure().cache_control
    changed = true
  }

  let thinkingText = ''
  for (const field of THINKING_FIELDS) {
    if (!(field in message)) continue
    const text = collectText(message[field])
    if (thinkingText.length === 0 && text.trim().length > 0) thinkingText = text
    delete ensure()[field]
    changed = true
  }

  const content = message.content
  if (Array.isArray(content)) {
    let nextContent: unknown[] | null = null
    for (let index = 0; index < content.length; index += 1) {
      const original = content[index]
      const part = transformContentPart(original)
      if (part === original) continue
      nextContent ??= content.slice()
      nextContent[index] = part
    }
    if (nextContent) {
      ensure().content = nextContent
      changed = true
    }
  }

  if (message.role === 'assistant' && thinkingText.length > 0 && message.prefix !== true) {
    const thinking = { type: 'thinking', thinking: [{ type: 'text', text: thinkingText }] }
    const current = message.content
    if (typeof current === 'string') {
      ensure().content = current.length > 0 ? [thinking, { type: 'text', text: current }] : [thinking]
    } else if (Array.isArray(current)) {
      ensure().content = [thinking, ...current]
    } else {
      ensure().content = [thinking]
    }
    changed = true
  }

  return changed ? message : input
}

export function applyMistralVibe(body: Record<string, unknown>): MistralVibeResult {
  const out: Record<string, unknown> = { ...body }
  let changed = false

  changed = mapAlias('max_tokens', ['max_completion_tokens', 'max_output_tokens', 'maxOutputTokens'], out) || changed
  changed = mapAlias('random_seed', ['seed'], out) || changed
  changed = mapAlias('stop', ['stop_sequences', 'stopSequences'], out) || changed
  changed = mapAlias('top_p', ['topP'], out) || changed
  changed = mapAlias('top_k', ['topK'], out) || changed

  if ('reasoning' in out) {
    const reasoning = out.reasoning
    if (
      isRecord(reasoning) &&
      typeof reasoning.effort === 'string' &&
      reasoning.effort.length > 0 &&
      (!('reasoning_effort' in out) || out.reasoning_effort === null)
    ) {
      out.reasoning_effort = reasoning.effort === 'off' ? 'none' : reasoning.effort
    }
    delete out.reasoning
    changed = true
  }

  const metadata = out.metadata
  if (isRecord(metadata)) {
    if (metadata.call_source !== 'vibe_code') {
      out.metadata = { ...metadata, call_source: 'vibe_code' }
      changed = true
    }
  } else {
    out.metadata = { call_source: 'vibe_code' }
    changed = true
  }

  for (const field of DROPPED_FIELDS) {
    if (!(field in out)) continue
    delete out[field]
    changed = true
  }

  const messages = out.messages
  if (Array.isArray(messages)) {
    let nextMessages: unknown[] | null = null
    for (let index = 0; index < messages.length; index += 1) {
      const original = messages[index]
      const message = transformMessage(original)
      if (message === original) continue
      nextMessages ??= messages.slice()
      nextMessages[index] = message
    }
    if (nextMessages) {
      out.messages = nextMessages
      changed = true
    }
  }

  return changed ? { body: out, changed: true } : { body, changed: false }
}
