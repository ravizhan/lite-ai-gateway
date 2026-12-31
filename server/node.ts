import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants } from 'node:zlib'
import { serveStatic } from 'h3'
import { serve } from 'h3/node'
import { createApp } from './app.ts'
import { setNodeDb } from './db/index.ts'
import { createNodeDb } from './db/node.ts'
import { ensureIncrementalVacuum, ensureSchema, scheduleIncrementalVacuum } from './db/bootstrap.ts'
import { installNodeMcpBindings } from './mcp/bindings-node.ts'
import { setLogBodyCompressor } from './lib/log-body.ts'

// 加载 .env（Node 20.6+；文件不存在则忽略）
try {
  process.loadEnvFile()
} catch {
  // .env 可选
}

// Executable archives keep dist/ beside the binary; source and JS bundles use ../dist/.
const distDir = join(dirname(fileURLToPath(import.meta.url)), isSea() ? 'dist' : '../dist')
const dbPath = process.env.DATABASE_PATH ?? './data/gateway.db'
const port = Number(process.env.PORT ?? 8788)

// Node 端注入 node:sqlite，切换 auto_vacuum 后建表（仅空库；非空库跳过正常启动）
const db = createNodeDb(dbPath)
setNodeDb(db)
if (await ensureIncrementalVacuum(db)) {
  console.log(`[db] enabled incremental auto_vacuum in ${dbPath}`)
}
if (await ensureSchema(db)) {
  console.log(`[db] initialized schema in ${dbPath}`)
}
scheduleIncrementalVacuum(db)

// Node 端注入 MCP 传输层（stdio/SSE 上游 + Node SSE 端点），必须在 createApp 前完成：
// registerMcp 在 createApp 内同步调用 getNodeMcpBindings()。
installNodeMcpBindings()

// Node 端日志正文用 brotli quality 9（Workers 受 CPU 时间限制，保持 CompressionStream 默认 quality 5）
const brotli = promisify(brotliCompress)
setLogBodyCompressor((text) =>
  brotli(text, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(text),
    },
  }),
)

const app = await createApp('node')

// serveStatic 只在 getMeta 的 type 缺失时才查它自带的 MIME 表，且默认不带 charset，故在此显式给出。
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/vnd.microsoft.icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
}

/**
 * 解析请求路径到磁盘文件：命中实际文件优先；无扩展名的前端路由路径回退 /index.html。
 * getMeta 与 getContents 共用同一判定，避免两者对 fallback 的理解不一致。
 */
async function resolveAsset(
  id: string,
): Promise<{ path: string; size: number; mtime: Date; type: string } | null> {
  const direct = join(distDir, normalize(id))
  const directStat = await stat(direct).catch(() => null)
  if (directStat?.isFile()) {
    return {
      path: direct,
      size: directStat.size,
      mtime: directStat.mtime,
      type: MIME_TYPES[extname(direct).toLowerCase()] ?? 'application/octet-stream',
    }
  }
  if (id.includes('.')) return null
  const indexPath = join(distDir, 'index.html')
  const indexStat = await stat(indexPath).catch(() => null)
  if (!indexStat?.isFile()) return null
  return {
    path: indexPath,
    size: indexStat.size,
    mtime: indexStat.mtime,
    type: MIME_TYPES['.html'],
  }
}

// 静态资源：自写 node:fs 后端的 serveStatic，挂在 catch-all 路由（rou3 最低优先级，API 路由先匹配），
// SPA fallback 到 /index.html。不能用 app.use('/**') 中间件——全局中间件先于路由执行会拦截 API。
app.all('/**', (event) =>
  serveStatic(event, {
    indexNames: ['/index.html'],
    fallthrough: false,
    getMeta: async (id) => {
      const asset = await resolveAsset(id)
      return asset ? { size: asset.size, mtime: asset.mtime, type: asset.type } : undefined
    },
    getContents: async (id) => {
      const asset = await resolveAsset(id)
      return asset ? readFile(asset.path).catch(() => null) : null
    },
  }),
)

serve(app, { port })
console.log(`lite-ai-gateway listening on http://localhost:${port}`)
