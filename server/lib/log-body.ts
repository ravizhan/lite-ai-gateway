/**
 * 日志正文（llm_logs.req_body/resp_body、mcp_logs.request_body/response_body）的存储编码。
 * 写入：base64 data URI 换成占位符后 brotli 压缩，落库为 BLOB。Workers 用 CompressionStream('brotli')
 * （workerd 固定 quality 5，CPU 时间受限不宜更高）；Node 入口通过 setLogBodyCompressor 注入 zlib 的 quality 9。
 * 读取：详情正文接口把库中字节原样作为响应体，加 Content-Encoding 由浏览器透明解压。
 * 历史数据：gzip BLOB（魔数 1f 8b；本项目写入的 brotli 窗口为 19/22，首字节不可能是 0x1f）按 gzip 返回，
 * 未压缩的 TEXT 行按明文返回。
 */

const DATA_URI_RE = /data:([\w.+-]+\/[\w.+-]+)((?:;[\w.+-]+=[\w.+-]+)*);base64,([A-Za-z0-9+/]+=*)/g

function omitDataUris(text: string): string {
  return text.replace(DATA_URI_RE, (_match, mime: string, params: string, payload: string) =>
    `data:${mime}${params};base64,[omitted ${payload.length} chars]`,
  )
}

type Compressor = (text: string) => Promise<Uint8Array>

let compress: Compressor = async (text) => {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('brotli'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Node 入口在处理请求前调用，替换为更高压缩级别的实现 */
export function setLogBodyCompressor(fn: Compressor): void {
  compress = fn
}

/** 单列压缩后上限：D1 单行上限 2MB，请求体与响应体两列各留 960KB */
const MAX_PACKED_BYTES = 960 * 1024

/** 正文 → brotli BLOB；null/undefined → NULL。压缩后超过 MAX_PACKED_BYTES 时按压缩比截掉尾部重压 */
export async function packLogBody(text: string | null | undefined): Promise<Uint8Array | null> {
  if (text == null) return null
  let body = omitDataUris(text)
  for (;;) {
    const packed = await compress(body)
    if (packed.byteLength <= MAX_PACKED_BYTES) return packed
    // 按压缩比估算可保留长度，再留 10% 余量；每轮至少缩短 10%，必然结束
    body = body.slice(0, Math.floor(body.length * (MAX_PACKED_BYTES / packed.byteLength) * 0.9))
  }
}

/** Accept-Encoding 是否接受 encoding（忽略 q=0） */
function accepts(header: string | null, encoding: string): boolean {
  return (header ?? '').split(',').some((part) => {
    const [name, ...params] = part.trim().split(';')
    return name.trim().toLowerCase() === encoding && !params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p))
  })
}

/**
 * 库中正文 → HTTP 响应：压缩字节原样输出并声明 Content-Encoding；客户端不接受该编码时（如 HTTP 明文访问
 * 不声明 br 的浏览器）在服务端解压。node:sqlite 的 BLOB 为 Uint8Array，D1 为 number[]。
 */
export function logBodyResponse(acceptEncoding: string | null, value: unknown): Response {
  const headers = new Headers({ 'content-type': 'text/plain; charset=utf-8' })
  if (typeof value === 'string') return new Response(value, { headers })
  // node:sqlite 的 BLOB 不是 SharedArrayBuffer，收窄类型以满足 BodyInit，避免拷贝
  const bytes = (value instanceof Uint8Array ? value : Uint8Array.from(value as number[])) as Uint8Array<ArrayBuffer>
  const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b
  if (accepts(acceptEncoding, gzip ? 'gzip' : 'br')) {
    headers.set('content-encoding', gzip ? 'gzip' : 'br')
    // Workers 默认会按 Content-Encoding 再压缩一次；manual 表示字节已编码，原样发送
    return new Response(bytes, { headers, encodeBody: 'manual' })
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(gzip ? 'gzip' : 'brotli'))
  return new Response(stream, { headers })
}
