type WalletEvent = 'accountsChanged' | 'networkChanged'

export type WalletChain = 'BITCOIN_MAINNET' | 'BITCOIN_TESTNET4'

interface AccountProvider {
  requestAccounts(): Promise<string[]>
  getAccounts(): Promise<string[]>
  getChain(): Promise<{ enum: string }>
  switchChain(chain: string): Promise<{ enum: string }>
}

export interface BitcoinWalletProvider extends AccountProvider {
  on?(event: WalletEvent, handler: () => void): void
  removeListener?(event: WalletEvent, handler: () => void): void
  disconnect?(): Promise<void>
  getBalance?(): Promise<{ confirmed: number; unconfirmed: number; total: number }>
  getPublicKey?(): Promise<string>
  sendBitcoin(address: string, sats: number, options: { feeRate: number }): Promise<string>
  pushTx(options: { rawtx: string }): Promise<string>
}

export const mainnet: WalletChain = 'BITCOIN_MAINNET'
export const testnet4: WalletChain = 'BITCOIN_TESTNET4'

export function chainForNetwork(network: 'main' | 'test'): WalletChain {
  return network === 'main' ? mainnet : testnet4
}

export function getUniSat(): BitcoinWalletProvider | undefined {
  return (window as Window & { unisat?: BitcoinWalletProvider }).unisat
}

export async function connectChain(wallet: AccountProvider, target: WalletChain, name = 'UniSat'): Promise<string> {
  await wallet.requestAccounts()
  if ((await wallet.getChain()).enum !== target) {
    await wallet.switchChain(target)
  }
  const actual = (await wallet.getChain()).enum
  if (actual !== target) {
    const label = target === mainnet ? 'Bitcoin 主网' : 'Bitcoin Testnet4'
    throw new Error(`请在 ${name} 中切换到 ${label}。`)
  }
  const [address] = await wallet.getAccounts()
  if (!address) {
    const label = target === mainnet ? '主网' : 'Testnet4'
    throw new Error(`${name} 未返回${label}地址，请检查扩展里的账户授权。`)
  }
  return address
}

export async function connectMainnet(wallet: AccountProvider): Promise<string> {
  return connectChain(wallet, mainnet)
}
