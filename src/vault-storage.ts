import type { P2wshVaultJson, PqsbLevel, PqsbNetwork } from './pqsb-vault'

export interface StoredVaultEntry {
  id: string
  address: string
  network: PqsbNetwork
  level: PqsbLevel | 0
  createdAt: string
  label?: string
  inscriptionId?: string
  revealTxid?: string
  fundingTxid?: string
  postage?: number
  vault: P2wshVaultJson
}

const VAULTS_KEY = 'pqsb.quantumVaults.v1'

export function loadStoredVaults(): StoredVaultEntry[] {
  try {
    const raw = localStorage.getItem(VAULTS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveStoredVault(entry: StoredVaultEntry): StoredVaultEntry[] {
  const list = loadStoredVaults()
  const idx = list.findIndex((item) => item.address === entry.address)
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...entry }
  } else {
    list.unshift(entry)
  }
  const trimmed = list.slice(0, 100)
  localStorage.setItem(VAULTS_KEY, JSON.stringify(trimmed))
  return trimmed
}

export function removeStoredVault(address: string): StoredVaultEntry[] {
  const next = loadStoredVaults().filter((item) => item.address !== address)
  localStorage.setItem(VAULTS_KEY, JSON.stringify(next))
  return next
}
