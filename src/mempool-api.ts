import type { BitcoinWalletProvider } from './unisat-wallet'
import type { FundingTransaction } from './recent-blocks'

export type ExplorerNetwork = 'main' | 'test'

export interface RecommendedFees {
  fastestFee: number
  halfHourFee: number
  hourFee: number
  economyFee: number
  minimumFee: number
}

export interface TxStatus {
  confirmed: boolean
  block_height?: number
  block_time?: number
}

export interface AddressUtxo {
  txid: string
  vout: number
  value: number
  status: TxStatus
}

export function explorerBase(network: ExplorerNetwork): string {
  return network === 'main' ? 'https://mempool.space' : 'https://mempool.space/testnet4'
}

export async function fetchRecommendedFees(network: ExplorerNetwork): Promise<RecommendedFees> {
  const res = await fetch(`${explorerBase(network)}/api/v1/fees/recommended`, { cache: 'no-store' })
  if (!res.ok) throw new Error('无法获取当前网络费率。')
  return (await res.json()) as RecommendedFees
}

export async function fetchTxStatus(network: ExplorerNetwork, txid: string): Promise<TxStatus | null> {
  const res = await fetch(`${explorerBase(network)}/api/tx/${txid}/status`, { cache: 'no-store' })
  if (res.status === 404) return null
  if (!res.ok) throw new Error('查询交易状态失败。')
  return (await res.json()) as TxStatus
}

export async function fetchTxHex(network: ExplorerNetwork, txid: string, signal?: AbortSignal): Promise<string | null> {
  const timeout = AbortSignal.timeout(12_000)
  const res = await fetch(`${explorerBase(network)}/api/tx/${txid}/hex`, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error('读取交易原文失败。')
  const text = (await res.text()).trim()
  return /^[0-9a-f]+$/i.test(text) ? text : null
}

export async function broadcastTxHex(
  network: ExplorerNetwork,
  tx: { id: string; hex: string },
  wallet?: Pick<BitcoinWalletProvider, 'pushTx'>,
): Promise<void> {
  const lookup = async () => (await fetchTxHex(network, tx.id).catch(() => null))?.toLowerCase() === tx.hex.toLowerCase()
  const checkTxid = (id: string) => {
    if (id.trim().toLowerCase() !== tx.id) {
      throw new Error(`广播返回的 TXID (${id}) 与预期 (${tx.id}) 不一致。`)
    }
  }
  if (await lookup()) return

  try {
    const res = await fetch(`${explorerBase(network)}/api/tx`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: tx.hex,
      signal: AbortSignal.timeout(20_000),
    })
    const text = (await res.text()).trim()
    if (!res.ok) throw new Error(text || 'Mempool 广播交易失败。')
    checkTxid(text)
  } catch (error) {
    if (await lookup()) return
    if (!wallet) throw error
    try {
      checkTxid(await wallet.pushTx({ rawtx: tx.hex }))
    } catch (walletError) {
      if (!(await lookup())) throw walletError
    }
  }
}

export async function fetchAddressUtxos(network: ExplorerNetwork, address: string, signal?: AbortSignal): Promise<AddressUtxo[]> {
  const res = await fetch(`${explorerBase(network)}/api/address/${address}/utxo`, { cache: 'no-store', signal })
  if (!res.ok) throw new Error('查询金库地址 UTXO 失败。')
  return (await res.json()) as AddressUtxo[]
}

export async function assertVaultHasNoSpend(network: ExplorerNetwork, address: string, signal: AbortSignal) {
  const res = await fetch(`${explorerBase(network)}/api/address/${encodeURIComponent(address)}`, { cache: 'no-store', signal })
  if (!res.ok) throw new Error('无法核对金库地址的花费记录。')
  const stats = await res.json()
  const counts = [stats?.chain_stats?.spent_txo_count, stats?.mempool_stats?.spent_txo_count]
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) throw new Error('金库地址的花费记录不完整。')
  if (counts.some((count) => count > 0)) throw new Error('该金库地址已有花费记录，PQSB 金库仅可签名一次。')
}

export async function fetchFundingTransaction(network: ExplorerNetwork, txid: string, signal: AbortSignal) {
  const res = await fetch(`${explorerBase(network)}/api/tx/${txid}`, { signal })
  if (!res.ok) throw new Error('无法读取入库交易。')
  return (await res.json()) as FundingTransaction
}

export async function fetchAddressTransactions(network: ExplorerNetwork, address: string, signal: AbortSignal) {
  const res = await fetch(`${explorerBase(network)}/api/address/${encodeURIComponent(address)}/txs`, { signal })
  if (!res.ok) throw new Error('无法读取金库交易记录。')
  return (await res.json()) as (FundingTransaction & { txid: string })[]
}
