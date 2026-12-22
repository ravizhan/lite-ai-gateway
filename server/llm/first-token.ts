/**
 * first-token：流式响应首个输出 token 的到达时刻检测。
 * - 增量切 SSE 帧（chunk 边界可切断行与多字节字符），只解析找到首 token 之前的帧，
 *   通常只有 1–3 个，命中后不再解析，保证 CPU 与流长无关；
 * - chat：choices[].delta 中除 role 外的任一非空输出字段（content、reasoning_content、
 *   tool_calls、function_call 等）算 token；role-only 帧、空串与 null 字段不算；
 * - responses：type 以 `.delta` 结尾且 delta 为非空字符串的事件（output_text、
 *   function_call_arguments、reasoning_text 等）算 token；created/added 等元数据事件不算；
 * - data 帧累计超过 MAX_FRAME 视为异常流，放弃检测（TTFT 记 null），避免无界缓冲。
 */

const MAX_FRAME = 64 * 1024

export interface FirstTokenDetector {
  /**
   * 喂入一个已转发的 chunk 及其到达时刻；chunk 内含首个输出 token 时返回该时刻，
   * 之后（或放弃检测后）的调用一律返回 null。
   */
  write: (chunk: Uint8Array, at: number) => number | null
}

/** delta 值是否代表实际输出：非空字符串、非空数组或非空对象 */
function isOutput(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0
}

function chatFrameHasToken(frame: unknown): boolean {
  if (typeof frame !== 'object' || frame === null || !('choices' in frame)) return false
  if (!Array.isArray(frame.choices)) return false
  for (const choice of frame.choices) {
    if (typeof choice !== 'object' || choice === null || !('delta' in choice)) continue
    const delta = choice.delta
    if (typeof delta !== 'object' || delta === null) continue
    for (const [key, value] of Object.entries(delta)) {
      if (key !== 'role' && isOutput(value)) return true
    }
  }
  return false
}

function responsesFrameHasToken(frame: unknown): boolean {
  if (typeof frame !== 'object' || frame === null || !('type' in frame) || !('delta' in frame)) return false
  return typeof frame.type === 'string' && frame.type.endsWith('.delta') && isOutput(frame.delta)
}

export function createFirstTokenDetector(protocol: 'chat' | 'responses'): FirstTokenDetector {
  const decoder = new TextDecoder()
  const frameHasToken = protocol === 'chat' ? chatFrameHasToken : responsesFrameHasToken
  let partial = '' // 未完成的行
  let data = '' // 当前事件的 data 累加
  let done = false // 已命中或放弃

  return {
    write(chunk, at) {
      if (done) return null
      const text = decoder.decode(chunk, { stream: true })
      let start = 0
      while (true) {
        const nl = text.indexOf('\n', start)
        if (nl === -1) {
          partial += text.slice(start)
          break
        }
        let line = partial + text.slice(start, nl)
        partial = ''
        start = nl + 1
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          // 空行 = 事件分发；完整帧才解析，解析失败按无 token 处理
          if (data.length > 0) {
            const payload = data
            data = ''
            let frame: unknown
            try {
              frame = JSON.parse(payload)
            } catch {
              frame = null
            }
            if (frame !== null && frameHasToken(frame)) {
              done = true
              return at
            }
          }
        } else if (line.startsWith('data:')) {
          const value = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5)
          data = data === '' ? value : data + '\n' + value
          if (data.length > MAX_FRAME) {
            done = true
            return null
          }
        }
        // event/id/retry 字段与注释对首 token 检测无意义，忽略
      }
      if (partial.length > MAX_FRAME) done = true
      return null
    },
  }
}
