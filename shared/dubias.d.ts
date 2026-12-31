/** Dubias 的这两个模块以原生 JS 发布，其余入口自带 TypeScript 类型。 */
declare module '@lmfpd/shared/challenge-browser.js' {
  export function generateChallenges(count?: number, usedLengths?: number[]): {
    id: string
    expected_count: number
    prompt: string
  }[]
}

declare module '*/fingerprint-core.js' {
  export function parseNumbers(text: string): number[]
  export function requestedNumbers(numbers: number[], expectedCount: number): number[]
  export function countNumbers(numbers: number[]): number[]
  export function hellingerFeature(counts: number[]): number[]
  export function orderedBlockFeature(numbers: number[]): number[]
}
