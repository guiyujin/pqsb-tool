import { computed, ref } from 'vue'
import { getOkxBitcoin } from './okx-wallet'
import { chainForNetwork, connectChain, getUniSat, mainnet, testnet4 } from './unisat-wallet'
import type { BitcoinWalletProvider, WalletChain } from './unisat-wallet'

export type ActiveNetwork = 'main'
export type WalletKind = 'unisat' | 'okx'

export const walletNames = { unisat: 'UniSat', okx: 'OKX' } as const

const WALLET_STORAGE_KEY = 'pqsb.wallet'
const DISCONNECTED_STORAGE_KEY = 'pqsb.walletDisconnected.v1'

const selectedNetwork = ref<ActiveNetwork>('main')
const walletKind = ref<WalletKind>('unisat')
const errorWallet = ref<WalletKind>('unisat')
const address = ref('')
const chain = ref('')
const balance = ref<{ confirmed: number; unconfirmed: number; total: number } | null>(null)
const restoring = ref(false)
const busy = ref(false)
const error = ref('')

let hasSession = false
let reading = 0
const boundProviders = new WeakSet<BitcoinWalletProvider>()

function getWallet(kind: WalletKind = walletKind.value) {
  return kind === 'okx' ? getOkxBitcoin() : getUniSat()
}

export const targetChain = computed<WalletChain>(() => chainForNetwork(selectedNetwork.value))
export const isConnected = computed(() => !!address.value)
export const isNetworkMatched = computed(() => !!address.value && chain.value === targetChain.value)
export const shortAddress = computed(() =>
  address.value ? `${address.value.slice(0, 8)}…${address.value.slice(-6)}` : '',
)

async function refreshWallet() {
  if (busy.value || !hasSession) return
  const currentProvider = getWallet()
  const ticket = ++reading
  try {
    if (!currentProvider) throw new Error('钱包扩展不可用。')
    bindListeners(currentProvider)
    const [accounts, net] = await Promise.all([currentProvider.getAccounts(), currentProvider.getChain()])
    if (ticket !== reading) return
    const nextAddress = accounts[0] ?? ''
    if (address.value !== nextAddress || chain.value !== net.enum) balance.value = null
    address.value = nextAddress
    chain.value = net.enum
    if (nextAddress && currentProvider.getBalance) {
      void currentProvider.getBalance().then((bal) => {
        if (ticket === reading) balance.value = bal
      }).catch(() => { /* Balance lookup is best-effort. */ })
    }
  } catch {
    if (ticket === reading) {
      address.value = ''
      chain.value = ''
      balance.value = null
    }
  } finally {
    if (ticket === reading) restoring.value = false
  }
}

function bindListeners(p: BitcoinWalletProvider) {
  if (boundProviders.has(p)) return
  boundProviders.add(p)
  const refresh = () => { if (!restoring.value && getWallet() === p) void refreshWallet() }
  p.on?.('accountsChanged', refresh)
  p.on?.('networkChanged', refresh)
}

export function initWallet() {
  try {
    const saved = localStorage.getItem(WALLET_STORAGE_KEY)
    if (saved === 'unisat' || saved === 'okx') {
      walletKind.value = saved
      hasSession = localStorage.getItem(DISCONNECTED_STORAGE_KEY) !== '1'
    }
  } catch { /* Storage is optional. */ }
  const refresh = () => { if (!restoring.value) void refreshWallet() }
  window.addEventListener('focus', refresh)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh()
  })
  if (hasSession) {
    restoring.value = true
    void restoreWallet()
  }
}

async function restoreWallet() {
  for (const delay of [150, 450, 900]) {
    if (getWallet()) break
    await new Promise((resolve) => window.setTimeout(resolve, delay))
  }
  await refreshWallet()
}

export function setSelectedNetwork(network: ActiveNetwork) {
  selectedNetwork.value = network
  error.value = ''
}

export async function connectOrSwitchWallet(network: ActiveNetwork = selectedNetwork.value, kind: WalletKind = walletKind.value) {
  if (busy.value || restoring.value) return false
  const p = getWallet(kind)
  errorWallet.value = kind
  if (!p) {
    error.value = `未检测到可用的 ${walletNames[kind]} 扩展，请使用已安装并解锁最新版扩展的桌面浏览器。`
    return false
  }
  bindListeners(p)
  ++reading
  error.value = ''
  busy.value = true
  try {
    const target = chainForNetwork(network)
    address.value = await connectChain(p, target, walletNames[kind])
    chain.value = target
    walletKind.value = kind
    balance.value = null
    hasSession = true
    try {
      localStorage.setItem(WALLET_STORAGE_KEY, kind)
      localStorage.removeItem(DISCONNECTED_STORAGE_KEY)
    } catch { /* Storage is optional. */ }
    return true
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : `${walletNames[kind]} 授权未完成，请检查扩展弹窗。`
    return false
  } finally {
    busy.value = false
    void refreshWallet()
  }
}

async function getPaymentWallet() {
  const p = getWallet()
  const currentAddress = address.value
  if (!p || !isNetworkMatched.value) throw new Error('请先连接 Bitcoin 主网钱包。')
  const [accounts, network] = await Promise.all([p.getAccounts(), p.getChain()])
  if (getWallet() !== p || address.value !== currentAddress || accounts[0] !== currentAddress || network.enum !== mainnet) {
    throw new Error('钱包账户或网络已变更，请核对后再付款。')
  }
  return p
}

export async function disconnectWallet() {
  const p = getWallet()
  ++reading
  hasSession = false
  address.value = ''
  chain.value = ''
  balance.value = null
  error.value = ''
  try {
    localStorage.setItem(DISCONNECTED_STORAGE_KEY, '1')
  } catch { /* Storage is optional. */ }
  try {
    await p?.disconnect?.()
  } catch {
    // Some wallet providers do not implement programmatic disconnect
  }
}

export function clearWalletError() {
  error.value = ''
}

export function formatChainLabel(chainEnum: string): string {
  if (chainEnum === mainnet) return 'Mainnet'
  if (chainEnum === testnet4) return 'Testnet4'
  return chainEnum || '未知网络'
}

export function useWalletStore() {
  return {
    selectedNetwork,
    walletKind,
    errorWallet,
    address,
    chain,
    balance,
    restoring,
    busy,
    error,
    targetChain,
    isConnected,
    isNetworkMatched,
    shortAddress,
    setSelectedNetwork,
    connectOrSwitchWallet,
    disconnectWallet,
    getWallet,
    getPaymentWallet,
    refreshWallet,
    clearWalletError,
  }
}
