import { openGpu } from './gpu.ts'
import { hashTemplate } from './sha.ts'
import { locktimeCount, locktimeStart, prepareBrowserSearch, sequenceFor } from './transaction.ts'
import { validateUnlockFunding } from '../vault-unlock.ts'
import type { P2wshVaultJson, PqsbLevel } from '../pqsb-vault.ts'
import type { UnlockPlan } from '../vault-unlock.ts'

export type BrowserSolverRequest = { vault: P2wshVaultJson; plan: UnlockPlan; funding: string }
export type BrowserSolverResult =
  | { type: 'progress'; attempts: number; rate: number; level: PqsbLevel | 0 }
  | { type: 'signed'; hex: string }
  | { type: 'error'; message: string }

const worker = self as unknown as {
  onmessage: (event: MessageEvent<BrowserSolverRequest>) => void
  postMessage(message: BrowserSolverResult): void
}

worker.onmessage = async ({ data: { vault, plan, funding } }) => {
  try {
    validateUnlockFunding(plan, funding)
    const prepared = prepareBrowserSearch(vault, plan)
    const gpu = await openGpu(navigator.gpu)
    try {
      let attempts = 0
      let lastUpdate = performance.now()
      let lastAttempts = 0
      let rate = 0
      // Use the same sequence and historic time range as the reference signer.
      for (let sequence = 1; sequence < 0x7fffffff; sequence++) {
        const search = prepared.forSequence(sequenceFor(sequence))
        gpu.configure(
          hashTemplate(search.preimages[0]!),
          hashTemplate(search.preimages[1]!),
          prepared.prefixTable,
          prepared.prefixShift,
        )
        let solved = false
        await gpu.scanRange(locktimeStart, locktimeCount, (hits, count) => {
          for (const nonce of hits) {
            const hex = search.solve(nonce)
            if (hex) {
              worker.postMessage({ type: 'signed', hex })
              solved = true
              return true
            }
          }
          attempts += count
          const now = performance.now()
          if (now - lastUpdate >= 500) {
            const elapsed = now - lastUpdate
            const sample = 1000 * (attempts - lastAttempts) / elapsed
            rate = rate ? rate + (sample - rate) * (1 - Math.exp(-elapsed / 2000)) : sample
            worker.postMessage({ type: 'progress', attempts, rate: Math.round(rate), level: prepared.level })
            lastUpdate = now
            lastAttempts = attempts
          }
          return false
        })
        if (solved) return
      }
      throw new Error('已搜完整个范围，仍未找到可签名的解。')
    } finally {
      gpu.close()
    }
  } catch (error) {
    worker.postMessage({ type: 'error', message: error instanceof Error ? error.message : '浏览器求解失败。' })
  }
}
