import { hex } from '@scure/base'
import { Address, NETWORK, OutScript, p2tr, Script, TEST_NETWORK, Transaction, utils } from '@scure/btc-signer'
import type { ScriptType } from '@scure/btc-signer'
import { sha256 } from '@scure/btc-signer/utils.js'

export const postage = 5_000
export const minPostage = 546
export const maxPostage = 1_000_000
export const MAX_INSCRIPTION_BYTES = 350_000
export const mainnet = 'BITCOIN_MAINNET' as const
export const testnet4 = 'BITCOIN_TESTNET4' as const
export type OrderNetwork = typeof mainnet | typeof testnet4

export const SUPPORTED_MIMES = [
  'text/plain',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'application/json',
  'text/html',
] as const

const encoder = new TextEncoder()

export interface Order {
  network: OrderNetwork
  vaultAddress: string
  commitAddress: string
  amount: number
  postage: number
  feeRate: number
  revealVsize: number
  revealFee: number
  mime: string
  content: string
  contentHash: string
  revealKey: string
}

export interface CreateOrderOptions {
  network?: 'main' | 'test'
  postage?: number
}

function btcNetFor(network: OrderNetwork) {
  return network === mainnet ? NETWORK : TEST_NETWORK
}

function inferNetwork(vaultAddress: string, explicit?: 'main' | 'test'): OrderNetwork {
  if (explicit === 'main') return mainnet
  if (explicit === 'test') return testnet4
  if (vaultAddress.startsWith('bc1q')) return mainnet
  if (vaultAddress.startsWith('tb1q')) return testnet4
  throw new Error('收款地址须为 Bitcoin P2WSH (bc1q… 或 tb1q…)。')
}

function normalizeMime(mime: string): string {
  const clean = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (clean === 'text/markdown') return 'text/plain'
  return clean
}

function paymentTemplate(order: Pick<Order, 'network' | 'mime' | 'content' | 'revealKey' | 'vaultAddress'>) {
  const data = hex.decode(order.content)
  const key = hex.decode(order.revealKey)
  const cleanMime = normalizeMime(order.mime)
  if (!SUPPORTED_MIMES.includes(cleanMime as (typeof SUPPORTED_MIMES)[number]) || !data.length || data.length > MAX_INSCRIPTION_BYTES) {
    throw new Error('请选择符合大小限制 (1–350,000 字节) 的图片、文本、JSON、SVG 或 HTML。')
  }
  const mime = cleanMime === 'text/plain' || cleanMime === 'text/html' ? `${cleanMime};charset=utf-8` : cleanMime
  const btcNet = btcNetFor(order.network)
  const vaultScript = OutScript.encode(Address(btcNet).decode(order.vaultAddress))
  const script: ScriptType = [
    vaultScript,
    'DROP',
    utils.pubSchnorr(key),
    'CHECKSIG',
    0,
    'IF',
    encoder.encode('ord'),
    Uint8Array.of(1),
    encoder.encode(mime),
    0,
  ]
  for (let i = 0; i < data.length; i += 520) script.push(data.subarray(i, i + 520))
  script.push('ENDIF')
  return p2tr(undefined, { script: Script.encode(script) }, btcNet, true)
}

function reveal(
  order: Pick<Order, 'network' | 'vaultAddress' | 'revealKey' | 'postage'>,
  payment: ReturnType<typeof paymentTemplate>,
  txid: string,
  vout: number,
  value: number,
) {
  const btcNet = btcNetFor(order.network)
  const tx = new Transaction({ allowUnknownInputs: true })
  tx.addInput({
    txid,
    index: vout,
    witnessUtxo: { script: payment.script, amount: BigInt(value) },
    tapLeafScript: payment.tapLeafScript,
  })
  tx.addOutputAddress(order.vaultAddress, BigInt(order.postage), btcNet)
  tx.signIdx(hex.decode(order.revealKey), 0, undefined, new Uint8Array(32))
  tx.finalize()
  return tx
}

function prepare(
  data: Uint8Array,
  mime: string,
  vault: string,
  feeRate: number,
  revealKey: string,
  orderNetwork: OrderNetwork,
  postageSats: number,
): Order {
  const btcNet = btcNetFor(orderNetwork)
  const expectedPrefix = orderNetwork === mainnet ? 'bc1q' : 'tb1q'
  if (Address(btcNet).decode(vault).type !== 'wsh' || !vault.startsWith(expectedPrefix)) {
    throw new Error(
      orderNetwork === mainnet
        ? '主网金库收款地址须为 Bitcoin 主网 P2WSH (bc1q…)。'
        : '测试网金库收款地址须为 Testnet4 P2WSH (tb1q…)。',
    )
  }
  if (!Number.isFinite(feeRate) || feeRate < 0.1 || feeRate > 1000) {
    throw new Error('费率须在 0.1–1000 sat/vB 之间。')
  }
  const cleanRate = Math.round(feeRate * 100) / 100
  if (!Number.isSafeInteger(postageSats) || postageSats < minPostage || postageSats > maxPostage) {
    throw new Error('金库随附余额须为 546–1,000,000 sat 的整数。')
  }
  const cleanMime = normalizeMime(mime)
  const orderBase = {
    network: orderNetwork,
    vaultAddress: vault,
    postage: postageSats,
    feeRate: cleanRate,
    mime: cleanMime,
    revealKey,
    content: hex.encode(data),
    contentHash: hex.encode(sha256(data)),
  }
  const payment = paymentTemplate(orderBase)
  const estimate = reveal(orderBase, payment, '1'.repeat(64), 0, postageSats)
  const revealFee = Math.max(1, Math.ceil(estimate.vsize * cleanRate))
  return {
    ...orderBase,
    commitAddress: payment.address,
    revealVsize: estimate.vsize,
    revealFee,
    amount: postageSats + revealFee,
  }
}

export function createOrder(
  data: Uint8Array,
  mime: string,
  vault: string,
  feeRate: number,
  options: CreateOrderOptions = {},
): Order {
  const orderNetwork = inferNetwork(vault, options.network)
  const postageSats = options.postage ?? postage
  return prepare(
    data,
    mime,
    vault,
    feeRate,
    hex.encode(utils.randomPrivateKeyBytes()),
    orderNetwork,
    postageSats,
  )
}

export function restoreOrder(order: Order): Order {
  if (
    (order?.network !== mainnet && order?.network !== testnet4) ||
    typeof order.content !== 'string' ||
    order.content.length > MAX_INSCRIPTION_BYTES * 2
  ) {
    throw new Error('这份备份不属于有效的 Quantum Inscriptions 订单。')
  }
  // Backups created before the postage field used the original 10,000 sat default.
  const postageSats = typeof order.postage === 'number' ? order.postage : 10_000
  const restored = prepare(
    hex.decode(order.content),
    order.mime,
    order.vaultAddress,
    order.feeRate,
    order.revealKey,
    order.network,
    postageSats,
  )
  if (restored.commitAddress !== order.commitAddress || restored.amount !== order.amount) {
    throw new Error('备份里的收款金额或 Taproot 地址不一致。')
  }
  return restored
}

export function buildReveal(order: Order, txid: string, rawCommit: string) {
  const restored = restoreOrder(order)
  const btcNet = btcNetFor(restored.network)
  const tx = Transaction.fromRaw(hex.decode(rawCommit.trim()), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  })
  if (tx.id !== txid) throw new Error('付款交易 ID 与链上交易不一致。')
  const script = hex.encode(OutScript.encode(Address(btcNet).decode(restored.commitAddress)))
  const outputs = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i))
  const matches = outputs.flatMap((out, i) => (out.script && hex.encode(out.script) === script ? [i] : []))
  if (matches.length !== 1 || matches[0] === undefined) {
    throw new Error('付款交易须恰好有一个该订单的 Taproot 输出。')
  }
  const vout = matches[0]
  if (outputs[vout]?.amount !== BigInt(restored.amount)) {
    throw new Error('付款输出金额与订单不一致。')
  }
  const signed = reveal(restored, paymentTemplate(restored), txid, vout, restored.amount)
  return { id: signed.id, hex: hex.encode(signed.extract()), vsize: signed.vsize }
}
