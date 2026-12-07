import type { PqsbLevel } from '../pqsb-vault.ts'

// EspressoSystems PQSB PinLock.owner_tries() across supported layouts.
const LEVEL_EXPECTED_ATTEMPTS: Record<PqsbLevel, number> = {
  64: 2 ** 15.79,
  72: 2 ** 23.79,
  80: 3.71e9,
  87: 2 ** 37.79,
  88: 2 ** 39.79,
  95: 2 ** 45.79,
}

export function formatHashRate(rate: number) {
  const unit = rate >= 1e9 ? 'GH/s' : rate >= 1e6 ? 'MH/s' : rate >= 1e3 ? 'kH/s' : 'H/s'
  const divisor = { 'GH/s': 1e9, 'MH/s': 1e6, 'kH/s': 1e3, 'H/s': 1 }[unit]
  return `${(rate / divisor).toLocaleString('en-US', { maximumSignificantDigits: 3 })} ${unit}`
}

export function estimateWait(rate: number, level: PqsbLevel | 0 = 80) {
  if (!Number.isFinite(rate) || rate <= 0) return '测算中'
  if (level === 0) return '未知（自定义档位）'
  // A failed attempt does not make the next independent attempt more likely to hit.
  const seconds = Math.round(LEVEL_EXPECTED_ATTEMPTS[level] / rate)
  if (seconds < 1) return '不到 1 秒'
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  return `${Math.floor(seconds / 3600).toLocaleString('en-US')} 小时 ${Math.floor(seconds % 3600 / 60)} 分`
}
