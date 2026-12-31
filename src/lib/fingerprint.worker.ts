import { analyzeSharedOutputs } from '@lmfpd/shared/shared-detector'
import { anomalousSamples } from '@lmfpd/shared/sample-distribution'
import type { Analysis, Output } from '@lmfpd/shared/types'
import { IncompatibleBank, prepareBank, type BankInfo, type FingerprintBank } from './fingerprint-bank'

export interface FingerprintResult {
  analysis: Analysis
  anomalous: number[]
}

export type FingerprintJob = 'prepare' | Output[]
export type FingerprintReply =
  | { downloadBytes: number }
  | { info: BankInfo }
  | FingerprintResult
  | { error: 'incompatible' | 'loadFailed' | 'analysisFailed' }

function reply(message: FingerprintReply) {
  self.postMessage(message)
}

let loaded: FingerprintBank

self.onmessage = async ({ data }: MessageEvent<FingerprintJob>) => {
  try {
    if (data === 'prepare') {
      loaded = await prepareBank(loaded, downloadBytes => reply({ downloadBytes }))
      reply({ info: loaded.info })
    } else {
      const analysis = analyzeSharedOutputs(data, loaded.bank, loaded.detector, { allowPartial: true })
      const anomalous = anomalousSamples(data.map((output, i) => analysis.diagnostics[i].accepted ? output.text : ''))
      reply({ analysis, anomalous })
    }
  } catch (error) {
    if (data !== 'prepare') reply({ error: 'analysisFailed' })
    else reply({ error: error instanceof IncompatibleBank ? 'incompatible' : 'loadFailed' })
  }
}
