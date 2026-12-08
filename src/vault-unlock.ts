import { hex } from '@scure/base'
import { Address, OutScript, Transaction } from '@scure/btc-signer'
import { btcNetworkFor, pqsbSpendVsize, pqsbWitnessItems, withdrawalReserve } from './pqsb-vault.ts'
import type { VaultSummary } from './pqsb-vault.ts'
import { verifyPqsbWitness } from './pqsb-witness.ts'
import { fetchTxHex } from './mempool-api.ts'
import type { AddressUtxo } from './mempool-api.ts'

export function createUnlockPlan(summary: VaultSummary, utxo: AddressUtxo, recipient: string, fee: number | '') {
  const { vault, scriptHash } = summary
  const network = vault.network
  if (network === 'regtest') throw new Error('请选择主网或 Testnet4 金库。')
  if (!/^[0-9a-f]{64}$/.test(utxo.txid) || !Number.isSafeInteger(utxo.vout) || utxo.vout < 0 ||
      !Number.isSafeInteger(utxo.value) || utxo.value <= 0) throw new Error('金库 UTXO 信息无效。')
  const addresses = Address(btcNetworkFor(network))
  const destination = (() => {
    try {
      const decoded = addresses.decode(recipient.trim())
      // OutScript.encode enforces Taproot x-only curve validity beyond Bech32m checksums.
      OutScript.encode(decoded)
      return decoded
    } catch {
      return null
    }
  })()
  if (destination?.type !== 'wpkh' && destination?.type !== 'tr') {
    throw new Error('请输入与金库网络一致的普通钱包收款地址（P2WPKH 或 Taproot）。')
  }
  const standardMinFee = pqsbSpendVsize(vault) - (destination.type === 'wpkh' ? 12 : 0)
  const minFee = Math.max(1, Math.ceil(standardMinFee * 0.1))
  if (typeof fee !== 'number' || !Number.isSafeInteger(fee) || fee < minFee) {
    throw new Error(`矿工费至少为 ${minFee.toLocaleString('en-US')} 聪（≥ 0.1 sat/vB）。`)
  }
  const received = utxo.value - fee
  if (received < withdrawalReserve) throw new Error(`扣除矿工费后至少需保留 ${withdrawalReserve} 聪。`)
  const tagPolicy = vault.lock === 'p2wsh-tags' ? {
    commitments: vault.scalars.length, schedule: vault.schedule, joins: vault.joins, cap: vault.cap,
  } : undefined
  return {
    network, txid: utxo.txid, vout: utxo.vout, value: utxo.value, fee, received,
    recipient: addresses.encode(destination), witnessScript: vault.script,
    witnessItems: pqsbWitnessItems(vault), vaultScript: `0020${scriptHash}`, tagPolicy,
    lockFilename: `pqsb-lock-${scriptHash.slice(0, 16)}.json`,
  } as const
}

export type UnlockPlan = ReturnType<typeof createUnlockPlan>

function parseTransaction(raw: string) {
  const encoded = raw.trim().toLowerCase()
  if (!/^(?:[0-9a-f]{2})+$/.test(encoded)) throw new Error('文件不是有效的交易 HEX。')
  try {
    return { encoded, tx: Transaction.fromRaw(hex.decode(encoded), { allowUnknownInputs: true, allowUnknownOutputs: true }) }
  } catch {
    throw new Error('交易 HEX 无法解析。')
  }
}

export function validateUnlockFunding(plan: UnlockPlan, fundingHex: string) {
  const { tx } = parseTransaction(fundingHex)
  if (tx.id !== plan.txid || plan.vout >= tx.outputsLength) throw new Error('入库交易与选择的 UTXO 不匹配。')
  const output = tx.getOutput(plan.vout)
  if (!output.script || hex.encode(output.script) !== plan.vaultScript || output.amount !== BigInt(plan.value)) {
    throw new Error('入库交易的金额或金库脚本不匹配。')
  }
  if (Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i).script)
    .filter((script) => script && hex.encode(script) === plan.vaultScript).length !== 1) {
    throw new Error('这笔入库交易多次支付同一金库，请用官方工具检查。')
  }
}

export function validateSignedUnlock(plan: UnlockPlan, raw: string) {
  return checkSignedUnlock(plan, parseTransaction(raw))
}

function checkSignedUnlock(plan: UnlockPlan, { encoded, tx }: ReturnType<typeof parseTransaction>) {
  if (tx.inputsLength !== 1 || tx.outputsLength !== 1) throw new Error('解锁交易应只有一个输入和一个收款输出。')
  const input = tx.getInput(0)
  if (!input.txid || hex.encode(input.txid) !== plan.txid || input.index !== plan.vout) {
    throw new Error('解锁交易花费的 UTXO 与预览不符。')
  }
  const witness = input.finalScriptWitness
  const script = witness?.at(-1)
  if (input.finalScriptSig?.length || witness?.length !== plan.witnessItems || !witness[0]?.length ||
      witness[0].at(-1) !== 1 || !script || hex.encode(script) !== plan.witnessScript) {
    throw new Error('解锁交易的 PQSB 见证与金库不匹配。')
  }
  let recipient: string | undefined
  try { recipient = tx.getOutputAddress(0, btcNetworkFor(plan.network)) } catch { /* Non-address output. */ }
  if (recipient !== plan.recipient) throw new Error('解锁交易的收款地址与预览不符。')
  if (tx.getOutput(0).amount !== BigInt(plan.received)) throw new Error('解锁交易的到账金额或矿工费与预览不符。')
  if (plan.fee < Math.ceil(tx.vsize * 0.1)) throw new Error('签名交易的实际费率低于 0.1 sat/vB。')
  verifyPqsbWitness(tx, script, witness.slice(0, -1), BigInt(plan.value), plan.tagPolicy)
  return { id: tx.id, hex: encoded, fee: plan.fee, received: plan.received, vsize: tx.vsize }
}

function recoverParsedUnlock(summary: VaultSummary, utxo: AddressUtxo, parsed: ReturnType<typeof parseTransaction>) {
  const { tx } = parsed
  if (tx.outputsLength !== 1) throw new Error('解锁交易应只有一个收款输出。')
  const address = tx.getOutputAddress(0, btcNetworkFor(summary.vault.network))
  const amount = tx.getOutput(0).amount
  if (!address || amount === undefined) throw new Error('已有签名缺少有效的收款输出。')
  const plan = createUnlockPlan(summary, utxo, address, utxo.value - Number(amount))
  return { plan, checked: checkSignedUnlock(plan, parsed) }
}

export function recoverSignedUnlock(summary: VaultSummary, utxo: AddressUtxo, raw: string) {
  return recoverParsedUnlock(summary, utxo, parseTransaction(raw))
}

export class VaultFundingUnavailable extends Error {}

export async function verifyVaultSpendBackup(summary: VaultSummary, signal: AbortSignal): Promise<VaultSummary> {
  const { vault } = summary
  if (!vault.spend_hex || vault.network === 'regtest') return summary
  const parsed = parseTransaction(vault.spend_hex)
  if (parsed.tx.inputsLength !== 1) throw new Error('解锁交易应只有一个输入和一个收款输出。')
  const input = parsed.tx.getInput(0)
  if (!input.txid || input.index === undefined) throw new Error('解锁交易缺少入库输出。')
  if (summary.spentBy && summary.spentBy.toLowerCase() !== parsed.tx.id) {
    throw new Error('lock.json 的花费记录与签名交易不匹配。')
  }
  const txid = hex.encode(input.txid)
  const fundingHex = await fetchTxHex(vault.network, txid, signal).catch(() => null)
  if (!fundingHex) throw new VaultFundingUnavailable('未能获取入库交易原文，无法核验金库备份中的签名。')
  const { tx: funding } = parseTransaction(fundingHex)
  if (funding.id !== txid || input.index >= funding.outputsLength) throw new Error('入库交易与签名交易不匹配。')
  const output = funding.getOutput(input.index)
  if (!output.script || hex.encode(output.script) !== `0020${summary.scriptHash}`) {
    throw new Error('金库备份的签名交易花费了其他脚本。')
  }
  const { checked } = recoverParsedUnlock(summary, {
    txid, vout: input.index, value: Number(output.amount), status: { confirmed: false },
  }, parsed)
  return { ...summary, spentBy: checked.id, vault: { ...vault, spent_by: checked.id, spend_hex: checked.hex } }
}
