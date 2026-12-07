import { Address, NETWORK } from '@scure/btc-signer'
import type { BitcoinWalletProvider } from './unisat-wallet'

interface OkxBitcoin {
  requestAccounts(): Promise<string[]>
  getAccounts(): Promise<string[]>
  getNetwork(): Promise<string>
  getBalance?: BitcoinWalletProvider['getBalance']
  on?(event: 'accountsChanged', handler: () => void): void
  sendBitcoin: BitcoinWalletProvider['sendBitcoin']
  pushTx(rawTx: string): Promise<string>
}

export function adaptOkxBitcoin(bitcoin: OkxBitcoin): BitcoinWalletProvider {
  return {
    requestAccounts: () => bitcoin.requestAccounts(),
    async getAccounts() {
      const accounts = await bitcoin.getAccounts()
      if (accounts[0]) {
        try {
          Address(NETWORK).decode(accounts[0])
        } catch {
          throw new Error('请在 OKX 钱包中选择 Bitcoin 主网账户。')
        }
      }
      return accounts
    },
    async getChain() {
      const network = await bitcoin.getNetwork()
      return { enum: network === 'livenet' ? 'BITCOIN_MAINNET' : network }
    },
    async switchChain() {
      throw new Error('请在 OKX 钱包中选择 Bitcoin 主网账户。')
    },
    on(event, handler) {
      if (event === 'accountsChanged') bitcoin.on?.(event, handler)
    },
    getBalance: bitcoin.getBalance?.bind(bitcoin),
    sendBitcoin: (address, sats, options) => bitcoin.sendBitcoin(address, sats, options),
    pushTx: ({ rawtx }) => bitcoin.pushTx(rawtx),
  }
}

let lastBitcoin: OkxBitcoin | undefined
let adapter: BitcoinWalletProvider | undefined

export function getOkxBitcoin(): BitcoinWalletProvider | undefined {
  const bitcoin = (window as Window & { okxwallet?: { bitcoin?: OkxBitcoin } }).okxwallet?.bitcoin
  if (!bitcoin?.requestAccounts || !bitcoin.getAccounts || !bitcoin.getNetwork || !bitcoin.sendBitcoin || !bitcoin.pushTx) return
  if (lastBitcoin !== bitcoin) {
    lastBitcoin = bitcoin
    adapter = adaptOkxBitcoin(bitcoin)
  }
  return adapter
}
