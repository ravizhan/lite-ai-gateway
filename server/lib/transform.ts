import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from '@cf-wasm/quickjs'

const CYCLE_CAP = 10_000_000
const MEMORY_LIMIT = 32 * 1024 * 1024
const STACK_LIMIT = 1024 * 1024
const MAX_INPUT_BYTES = 8 * 1024 * 1024
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
/** 复用的编译结果上限：每个条目独占一个 QuickJS runtime（32MB 上限），按最近使用淘汰 */
const CACHE_MAX = 2
const utf8Encoder = new TextEncoder()

// WASM 模块在第一次执行转换时才加载，避免拖慢 Worker 冷启动。类型 import 会被编译期擦除。
let modulePromise: Promise<QuickJSWASMModule> | null = null

function getModule(): Promise<QuickJSWASMModule> {
  modulePromise ??= import('@cf-wasm/quickjs')
    .then((mod) => mod.getQuickJSWASMModule())
    .catch((error: unknown) => {
      modulePromise = null
      throw error
    })
  return modulePromise
}

/** UTF-8 字节数是否超过上限。字节数恒 ≥ UTF-16 码元数，先用码元数做两种快速判定。 */
function exceedsBytes(value: string, max: number): boolean {
  if (value.length > max) return true
  if (value.length * 3 <= max) return false
  return utf8Encoder.encode(value).byteLength > max
}

function guestError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error('guest transform error: ' + message, { cause: error })
}

/**
 * 每次调用都新建 runtime/context 的成本约 130–190µs，其中绝大部分是 QuickJS runtime
 * 初始化与源码编译。用户转换代码是稳定的，命中同一段代码时复用 runtime/context 与已编译
 * 的包装函数，只传输入串并取回输出串，单次降到约 10–15µs。
 * 同一段代码的 guest 全局状态会跨调用保留；转换函数应保持无副作用。出错时丢弃上下文重建。
 */
interface CompiledTransform {
  runtime: QuickJSRuntime
  context: QuickJSContext
  /** 已编译的 (inputJson) => outputJson 包装函数 */
  run: QuickJSHandle
  /** 中断计数器：每次调用前归零，超过 CYCLE_CAP 中止本次执行 */
  cycles: { value: number }
}

/** Map 迭代顺序即最近使用顺序：命中时移到末尾，超出上限时淘汰首个 */
const compiledCache = new Map<string, CompiledTransform>()

function disposeCompiled(entry: CompiledTransform): void {
  entry.run.dispose()
  entry.context.dispose()
  entry.runtime.dispose()
}

function compileTransform(mod: QuickJSWASMModule, code: string): CompiledTransform {
  const runtime = mod.newRuntime()
  const cycles = { value: 0 }
  runtime.setInterruptHandler(() => ++cycles.value > CYCLE_CAP)
  runtime.setMemoryLimit(MEMORY_LIMIT)
  runtime.setMaxStackSize(STACK_LIMIT)
  const context = runtime.newContext()
  try {
    const run = context.unwrapResult(
      context.evalCode(
        '(function(inputJson){const r=((\n' + code + '\n))(JSON.parse(inputJson));' +
          'if(r!==null&&(typeof r==="object"||typeof r==="function")&&typeof r.then==="function")' +
          'throw new Error("async transforms are not supported");' +
          'const s=JSON.stringify(r);return s===undefined?"null":s})',
      ),
    )
    return { runtime, context, run, cycles }
  } catch (error) {
    context.dispose()
    runtime.dispose()
    throw error
  }
}

function takeCompiled(code: string): CompiledTransform | undefined {
  const entry = compiledCache.get(code)
  if (!entry) return undefined
  compiledCache.delete(code)
  compiledCache.set(code, entry)
  return entry
}

function storeCompiled(code: string, entry: CompiledTransform): void {
  compiledCache.set(code, entry)
  if (compiledCache.size <= CACHE_MAX) return
  for (const [oldestKey, oldest] of compiledCache) {
    compiledCache.delete(oldestKey)
    disposeCompiled(oldest)
    break
  }
}

function callCompiled(entry: CompiledTransform, inputJson: string): string {
  entry.cycles.value = 0
  let input: QuickJSHandle | null = null
  let result: QuickJSHandle | null = null
  try {
    input = entry.context.newString(inputJson)
    result = entry.context.unwrapResult(
      entry.context.callFunction(entry.run, entry.context.undefined, [input]),
    )
    return entry.context.getString(result)
  } finally {
    result?.dispose()
    input?.dispose()
  }
}

async function runCompiledTransform(code: string, inputJson: string): Promise<string> {
  const mod = await getModule()
  let entry = takeCompiled(code)
  if (!entry) {
    entry = compileTransform(mod, code)
    storeCompiled(code, entry)
  }
  try {
    return callCompiled(entry, inputJson)
  } catch (error) {
    // 出错后 guest 上下文可能残留异常状态，丢弃重建，下一次调用从干净 runtime 开始
    if (compiledCache.get(code) === entry) compiledCache.delete(code)
    disposeCompiled(entry)
    throw error
  }
}

/** 一次性执行（仅语法/形状校验使用，不在请求热路径上）：每次全新 runtime，执行后释放。 */
async function runSandbox(source: string): Promise<string> {
  try {
    const mod = await getModule()
    const runtime = mod.newRuntime()
    let cycles = 0
    runtime.setInterruptHandler(() => ++cycles > CYCLE_CAP)
    runtime.setMemoryLimit(MEMORY_LIMIT)
    runtime.setMaxStackSize(STACK_LIMIT)

    try {
      const ctx = runtime.newContext()
      try {
        const resultHandle = ctx.unwrapResult(ctx.evalCode(source))
        try {
          const outJson = ctx.getString(resultHandle)
          if (exceedsBytes(outJson, MAX_OUTPUT_BYTES)) {
            throw new Error('transform output too large')
          }
          return outJson
        } finally {
          resultHandle.dispose()
        }
      } finally {
        ctx.dispose()
      }
    } finally {
      runtime.dispose()
    }
  } catch (error) {
    throw guestError(error)
  }
}

export async function evalTransform(code: string, body: unknown): Promise<unknown> {
  let inputJson: string
  try {
    inputJson = JSON.stringify(body ?? null)
    if (exceedsBytes(inputJson, MAX_INPUT_BYTES)) {
      throw new Error('transform input too large')
    }
  } catch (error) {
    throw guestError(error)
  }

  let output: string
  try {
    output = await runCompiledTransform(code, inputJson)
    if (exceedsBytes(output, MAX_OUTPUT_BYTES)) {
      throw new Error('transform output too large')
    }
  } catch (error) {
    throw guestError(error)
  }

  try {
    return JSON.parse(output)
  } catch (error) {
    throw guestError(error)
  }
}

/** Checks the expression's syntax and function shape without calling the transform. */
export async function checkTransformSyntax(code: string): Promise<string | null> {
  try {
    await runSandbox(
      '(function(){const fn=(\n' + code + '\n);' +
      'if(typeof fn!=="function")throw new Error("transform must be a function");return "ok"})()',
    )
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export async function checkTransform(code: string): Promise<string | null> {
  try {
    await evalTransform(code, { text: 'probe', index: 0 })
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
