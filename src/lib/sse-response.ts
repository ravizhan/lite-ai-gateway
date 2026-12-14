type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEvents(raw: string): JsonObject[] {
  const events: JsonObject[] = []
  for (const frame of raw.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!data || data.trim() === '[DONE]') continue
    try {
      const event: unknown = JSON.parse(data)
      if (isObject(event)) events.push(event)
    } catch {
      // A truncated or non-JSON event cannot contribute to the merged response.
    }
  }
  return events
}

function mergeChoice(target: JsonObject, delta: JsonObject): void {
  for (const [key, value] of Object.entries(delta)) {
    if ((key === 'content' || key === 'refusal' || key === 'reasoning_content') && typeof value === 'string') {
      target[key] = (typeof target[key] === 'string' ? target[key] : '') + value
      continue
    }
    if (key === 'tool_calls' && Array.isArray(value)) {
      const calls = Array.isArray(target.tool_calls) ? target.tool_calls : (target.tool_calls = [])
      for (const call of value) {
        if (!isObject(call)) continue
        const index = typeof call.index === 'number' ? call.index : calls.length
        const existing = isObject(calls[index]) ? calls[index] : (calls[index] = {})
        for (const [callKey, callValue] of Object.entries(call)) {
          if (callKey === 'function' && isObject(callValue) && isObject(existing.function)) {
            const name = callValue.name
            const args = callValue.arguments
            existing.function = {
              ...existing.function,
              ...callValue,
              ...(typeof name === 'string' && typeof existing.function.name === 'string'
                ? { name: existing.function.name + name }
                : {}),
              ...(typeof args === 'string'
                ? { arguments: (typeof existing.function.arguments === 'string' ? existing.function.arguments : '') + args }
                : {}),
            }
          } else {
            existing[callKey] = callValue
          }
        }
      }
      continue
    }
    target[key] = value
  }
}

function mergeChat(events: JsonObject[]): JsonObject | null {
  let response: JsonObject | null = null
  for (const event of events) {
    if (!Array.isArray(event.choices)) continue
    response ??= { ...event, object: 'chat.completion', choices: [] }
    for (const [key, value] of Object.entries(event)) {
      if (key !== 'choices' && key !== 'delta' && key !== 'object') response[key] = value
    }
    const choices = response.choices as unknown[]
    for (const choice of event.choices) {
      if (!isObject(choice)) continue
      const index = typeof choice.index === 'number' ? choice.index : 0
      const existing = isObject(choices[index]) ? choices[index] : (choices[index] = { index })
      const delta = isObject(choice.delta) ? choice.delta : isObject(choice.message) ? choice.message : null
      if (delta) {
        const message = isObject(existing.message) ? existing.message : (existing.message = {})
        mergeChoice(message, delta)
      }
      for (const [key, value] of Object.entries(choice)) {
        if (key !== 'delta' && key !== 'message') existing[key] = value
      }
    }
  }
  return response
}

function mergeResponses(events: JsonObject[]): JsonObject | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (
      (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') &&
      isObject(event.response)
    ) {
      return event.response
    }
  }
  return null
}

/** 将保存的原始 SSE 还原为完整 JSON；无法合并时返回 null，由调用方展示原始内容。 */
export function formatSseResponse(raw: string, protocol: string): string | null {
  const events = parseEvents(raw)
  const response = protocol === 'responses' ? mergeResponses(events) : mergeChat(events)
  return response === null ? null : JSON.stringify(response, null, 2)
}
