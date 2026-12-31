import { decodeDetector } from '@lmfpd/shared/detector-codec'
import { supportsSharedDetector, type SharedDetector } from '@lmfpd/shared/shared-detector'
import type { Bank } from '@lmfpd/shared/types'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { decompress } from 'fzstd'
import { get, set } from 'idb-keyval'

// Dubias SDK 的 bundle.json 已包含打分所需的模型索引，无需下载训练样本。
const sources = [
  'https://lm.ikale.io/data/',
  'https://cdn.jsdmirror.com/npm/lmfpd-data@latest/',
]
const cacheKey = 'lite-ai-gateway:dubias:shared-detector-v2'
const detectorFile = 'shared_detector.bin'

interface Bundle extends Bank {
  detector_schema: string
  files: { [detectorFile]: { parts: string[]; bytes: number; sha256: string } }
}

interface Snapshot {
  bank: Bundle
  bytes: Uint8Array
}

interface Loaded {
  bank: Bundle
  detector: SharedDetector
}

export interface BankInfo {
  builtAt: string
  models: number
  version: string
  source: 'official' | 'mirror' | 'cache'
  incompatible: boolean
}

export class IncompatibleBank extends Error {}

function checkBundle(bank: Bundle) {
  if (bank.schema !== 'lmfpd-data-v1' || bank.detector_schema !== 'shared-detector-v2') {
    throw new IncompatibleBank()
  }
  const file = bank.files[detectorFile]
  if (!Number.isFinite(Date.parse(bank.built_at)) || !bank.models.length ||
    !bank.models.every(m => typeof m.display_name === 'string' && typeof m.family_name === 'string') ||
    !file.parts.length || !file.parts.every(p => /^shared_detector\.bin\.[a-f0-9]+\.\d+\.zst$/.test(p))) {
    throw new Error('Invalid Dubias bundle')
  }
}

function loadSnapshot({ bank, bytes }: Snapshot): Loaded {
  // 清单的 SHA-256 对应解压后的内容。管理台也支持局域网 HTTP，不能依赖 crypto.subtle。
  if (bytesToHex(sha256(bytes)) !== bank.files[detectorFile].sha256) throw new Error('Invalid detector checksum')
  const detector = decodeDetector(bytes)
  if (!supportsSharedDetector(bank, detector)) throw new Error('Mismatched detector')
  return { bank, detector }
}

async function cachedBank() {
  try {
    const snapshot = await get<Snapshot>(cacheKey)
    if (snapshot) {
      checkBundle(snapshot.bank)
      return loadSnapshot(snapshot)
    }
  } catch {
    // 浏览器禁止存储或缓存损坏时，改用在线数据。
  }
}

async function download(url: string, timeout: number) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout), credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', redirect: 'error',
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response
}

async function downloadDetector(base: string, bank: Bundle) {
  const file = bank.files[detectorFile]
  const parts = await Promise.all(file.parts.map(async name => {
    const response = await download(`${base}chunks/${name}`, 120_000)
    return new Uint8Array(await response.arrayBuffer())
  }))
  const compressed = new Uint8Array(file.bytes)
  let offset = 0
  for (const part of parts) {
    compressed.set(part, offset)
    offset += part.length
  }
  if (offset !== file.bytes) throw new Error('Incomplete detector')
  const snapshot = { bank, bytes: decompress(compressed) }
  const loaded = loadSnapshot(snapshot)
  try {
    // 校验通过后用一次写入同时替换清单和权重，下载中断时旧版仍可用。
    await set(cacheKey, snapshot)
  } catch {
    // 空间不足时本页仍可使用已解码的版本。
  }
  return loaded
}

export interface FingerprintBank extends Loaded {
  info: BankInfo
}

/** 每轮只在采集前检查一次；采集和分析期间使用同一份已验证的指纹库。 */
export async function prepareBank(loaded: Loaded | undefined, onDownload: (bytes: number) => void): Promise<FingerprintBank> {
  let current = loaded ?? await cachedBank()
  let incompatible = false
  let source: BankInfo['source'] = 'cache'
  for (const base of sources) {
    try {
      const bank: Bundle = await (await download(`${base}bundle.json`, 10_000)).json()
      checkBundle(bank)
      if (current && bank.built_at < current.bank.built_at) continue // 镜像可能滞后
      const file = bank.files[detectorFile]
      if (file.sha256 !== current?.bank.files[detectorFile].sha256) {
        onDownload(file.bytes)
        current = await downloadDetector(base, bank)
      }
      source = base === sources[0] ? 'official' : 'mirror'
      break
    } catch (error) {
      if (error instanceof IncompatibleBank) incompatible = true
    }
  }
  if (!current) {
    if (incompatible) throw new IncompatibleBank()
    throw new Error('Dubias data unavailable')
  }
  const { bank } = current
  const info: BankInfo = {
    builtAt: bank.built_at, models: bank.models.length, version: bank.files[detectorFile].sha256,
    source, incompatible,
  }
  return { ...current, info }
}
