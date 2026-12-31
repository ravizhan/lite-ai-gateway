import { readCompletion } from '@lmfpd/shared/completion'
import { parseNumbers } from '@lmfpd/shared/fingerprint-core.js'
import type { CodedError, SampleState } from '@lmfpd/shared/types'
import type { FingerprintTarget } from '../../shared/api'
import { apiResponse } from '@/lib/api'
import type { BankInfo } from '@/lib/fingerprint-bank'
import type { FingerprintJob, FingerprintReply, FingerprintResult } from '@/lib/fingerprint.worker'

interface RequestSettings {
  target: FingerprintTarget
  protocol: 'chat' | 'responses'
  stream: boolean
}

interface Sample {
  state: SampleState
  expected: number
  count: number
  text: string
  model?: string
  error?: string
  detail?: string
}

function newSample(): Sample {
  return { state: 'pending', expected: 0, count: 0, text: '' }
}

async function collectSample(settings: RequestSettings, sample: Sample, usedCounts: number[], signal: AbortSignal) {
  const { target, protocol, stream } = settings
  sample.state = 'requesting'
  let response: Response
  try {
    response = await apiResponse(`/api/admin/fingerprints/${target.id}/sample`, {
      method: 'POST', signal, body: { provider_id: target.provider_id, protocol, stream, usedCounts },
    })
  } catch (error) {
    signal.throwIfAborted()
    sample.state = 'rejected'
    sample.error = 'requestFailed'
    if (error instanceof Error) sample.detail = error.message
    return
  }

  sample.expected = Number(response.headers.get('x-fingerprint-count'))
  try {
    let lastUpdate = 0
    const result = await readCompletion(response, protocol === 'chat' ? 'openai' : 'responses', text => {
      sample.state = 'streaming'
      const now = performance.now()
      if (now - lastUpdate >= 150) {
        sample.count = parseNumbers(text).length
        lastUpdate = now
      }
    }, undefined, sample.expected)
    sample.text = result.text
    sample.model = result.responseModel
    sample.count = parseNumbers(result.text).length
    sample.state = 'done'
  } catch (error) {
    signal.throwIfAborted()
    sample.state = 'rejected'
    const code = (error as CodedError).code
    sample.error = code === 'refused' ? 'refused'
      : code === 'incomplete' || code === 'responses_incomplete' ? 'incomplete' : 'readFailed'
  }
}

export function useFingerprint() {
  const bank = shallowRef<BankInfo>()
  const samples = ref<Sample[]>([])
  const result = shallowRef<FingerprintResult>()
  const phase = ref<'idle' | 'checking' | 'collecting' | 'analyzing'>('idle')
  const busy = computed(() => phase.value !== 'idle')
  const downloadBytes = ref(0)
  const problem = ref('')
  let worker: Worker | undefined
  let controller: AbortController | undefined

  // 页面只跑一轮。先等 Worker 校验好库，再发起可能计费的请求。
  async function send(job: FingerprintJob, signal: AbortSignal) {
    const active = worker ??= new Worker(new URL('../lib/fingerprint.worker.ts', import.meta.url), { type: 'module' })
    // 当前前端的浏览器基线和 ES2022 类型均不包含 Promise.withResolvers。
    await new Promise<void>((resolve, reject) => {
      signal.onabort = () => reject(signal.reason)
      active.onerror = active.onmessageerror = () => {
        active.terminate()
        worker = undefined
        reject(new Error('workerFailed'))
      }
      active.onmessage = ({ data }: MessageEvent<FingerprintReply>) => {
        if ('downloadBytes' in data) {
          downloadBytes.value = data.downloadBytes
          return
        }
        if ('error' in data) return reject(new Error(data.error))
        if ('info' in data) bank.value = data.info
        else result.value = data
        resolve()
      }
      active.postMessage(job)
    }).finally(() => {
      signal.onabort = null
      active.onmessage = null
    })
  }

  function reset() {
    samples.value = []
    result.value = undefined
    problem.value = ''
  }

  /** 不传配置时只更新库，并用原有回答重新打分；传索引时只补采这一条。 */
  async function run(settings?: RequestSettings, retryIndex?: number) {
    if (busy.value) return
    controller = new AbortController()
    const { signal } = controller
    problem.value = ''
    downloadBytes.value = 0
    phase.value = 'checking'
    const previousVersion = bank.value?.version
    try {
      await send('prepare', signal)
      signal.throwIfAborted()
      if (settings) {
        phase.value = 'collecting'
        result.value = undefined
        if (retryIndex === undefined) samples.value = Array.from({ length: 3 }, newSample)
        else samples.value[retryIndex] = newSample()
        // 串行采集也适用于并发上限为 1 的提供商。每次使用不同长度的独立挑战。
        for (const sample of samples.value) {
          if (sample.state !== 'pending') continue
          const usedCounts = samples.value.map(s => s.expected).filter(Boolean)
          await collectSample(settings, sample, usedCounts, signal)
          signal.throwIfAborted()
        }
      } else if (!samples.value.length || (result.value && previousVersion === bank.value?.version)) {
        return
      }
      phase.value = 'analyzing'
      result.value = undefined
      await send(samples.value.map(s => ({ text: s.text, expected_count: s.expected })), signal)
    } catch (error) {
      if (signal.aborted) {
        for (const sample of samples.value) {
          if (['pending', 'requesting', 'streaming'].includes(sample.state)) sample.state = 'stopped'
        }
        problem.value = 'stopped'
      } else {
        problem.value = error instanceof Error && ['incompatible', 'loadFailed', 'analysisFailed'].includes(error.message)
          ? error.message : 'workerFailed'
      }
    } finally {
      controller = undefined
      phase.value = 'idle'
    }
  }

  function stop() {
    controller?.abort()
    worker?.terminate()
    worker = undefined
  }
  onBeforeUnmount(stop)

  return { bank, samples, result, phase, busy, downloadBytes, problem, run, stop, reset }
}
