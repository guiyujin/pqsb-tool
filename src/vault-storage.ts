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
const signedKey = (address: string) => `pqsb.signedVault.v1.${address}`

export function isVaultStorageChange(key: string | null, address?: string) {
  return key === null || key === VAULTS_KEY || (address !== undefined && key === signedKey(address))
}

class DamagedVaultSignature extends Error {}

export function mergeVaultSignature(address: string, base: P2wshVaultJson, cached?: P2wshVaultJson) {
  if (base.spent_by && cached?.spent_by && base.spent_by.toLowerCase() !== cached.spent_by.toLowerCase()) {
    throw new Error('该金库的备份与本浏览器保存的签名冲突。')
  }
  if (base.spend_hex && cached?.spend_hex && base.spend_hex.trim().toLowerCase() !== cached.spend_hex.trim().toLowerCase()) {
    throw new Error('该金库的签名原文与本浏览器记录冲突。')
  }
  return restoreVaultSignature(address, {
    ...base, spent_by: cached?.spent_by ?? base.spent_by, spend_hex: cached?.spend_hex ?? base.spend_hex,
  })
}

export function restoreVaultSignature(address: string, vault: P2wshVaultJson): P2wshVaultJson {
  const stored = localStorage.getItem(signedKey(address))
  if (stored === null) return vault
  let signed: Pick<P2wshVaultJson, 'spent_by' | 'spend_hex'> | undefined
  try {
    const record = JSON.parse(stored) as typeof signed
    if (record && typeof record.spent_by === 'string' && /^[0-9a-f]{64}$/i.test(record.spent_by) &&
        (record.spend_hex === undefined || (typeof record.spend_hex === 'string' && /^(?:[0-9a-f]{2})+$/i.test(record.spend_hex)))) {
      signed = { spent_by: record.spent_by.toLowerCase(), spend_hex: record.spend_hex?.toLowerCase() }
    }
  } catch {
    // A damaged record still indicates this vault may already have been signed.
  }
  if (!signed) {
    if (vault.spent_by && /^[0-9a-f]{64}$/i.test(vault.spent_by)) return vault
    throw new DamagedVaultSignature('本浏览器保存的金库签名记录已损坏。请导入已签名的金库备份。')
  }
  if (vault.spent_by && vault.spent_by.toLowerCase() !== signed.spent_by) {
    throw new Error('该金库的备份与本浏览器保存的签名冲突。')
  }
  if (vault.spend_hex && signed.spend_hex && vault.spend_hex.trim().toLowerCase() !== signed.spend_hex) {
    throw new Error('该金库的签名原文与本浏览器记录冲突。')
  }
  return { ...vault, spent_by: signed.spent_by ?? vault.spent_by, spend_hex: signed.spend_hex ?? vault.spend_hex }
}

function rememberVaultSignature(address: string, vault: P2wshVaultJson) {
  const signed = restoreVaultSignature(address, vault)
  if (signed.spent_by) {
    localStorage.setItem(signedKey(address), JSON.stringify({
      spent_by: signed.spent_by, spend_hex: signed.spend_hex?.trim().toLowerCase(),
    }))
  }
  return signed
}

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
    const previous = list[idx]!
    const previousSpend = previous.vault.spent_by
    const vault = previousSpend && (previous.vault.spend_hex || previousSpend !== entry.vault.spent_by) ? previous.vault : entry.vault
    list[idx] = { ...previous, ...entry, vault: rememberVaultSignature(entry.address, vault) }
  } else {
    list.unshift({ ...entry, vault: rememberVaultSignature(entry.address, entry.vault) })
  }
  // Preserve old signing records when the list rolls over.
  for (const item of list.slice(100)) rememberVaultSignature(item.address, item.vault)
  const trimmed = list.slice(0, 100)
  localStorage.setItem(VAULTS_KEY, JSON.stringify(trimmed))
  return trimmed
}

export function removeStoredVault(address: string): StoredVaultEntry[] {
  const list = loadStoredVaults()
  const entry = list.find((item) => item.address === address)
  if (entry) {
    try { rememberVaultSignature(address, entry.vault) }
    catch (error) {
      if (!(error instanceof DamagedVaultSignature)) throw error
      // The damaged key still prevents signing when an old backup is reimported.
    }
  }
  const next = list.filter((item) => item.address !== address)
  localStorage.setItem(VAULTS_KEY, JSON.stringify(next))
  return next
}
