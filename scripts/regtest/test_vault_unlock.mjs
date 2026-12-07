import assert from 'node:assert/strict'
import test from 'node:test'
import { hex } from '@scure/base'
import { OutScript, RawTx, TEST_NETWORK, Address, Transaction } from '@scure/btc-signer'
import { hash160, pubECDSA } from '@scure/btc-signer/utils.js'
import { buildP2wshPinsScript, encodeDerSig, PQSB_LEVELS, verifyVaultJson } from '../../src/pqsb-vault.ts'
import { browserSearch, sequenceFor } from '../../src/browser-solver/transaction.ts'
import { createUnlockPlan, validateSignedUnlock, validateUnlockFunding, verifyVaultSpendBackup } from '../../src/vault-unlock.ts'
import { assertVaultHasNoSpend } from '../../src/mempool-api.ts'
import { mergeVaultSignature, removeStoredVault, saveStoredVault } from '../../src/vault-storage.ts'

const R = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const { limits, commitments, pins } = PQSB_LEVELS[64]
const key = '24'.repeat(32)
const scalars = Array.from({ length: commitments }, (_, i) => (N / 160n * BigInt(i + 1)).toString(16).padStart(64, '0'))
const script = hex.encode(buildP2wshPinsScript(scalars.map((s) => hash160(encodeDerSig(R, BigInt('0x' + s)))),
  pubECDSA(hex.decode(key), true), limits, pins))
const vault = verifyVaultJson({ lock: 'p2wsh-pins', network: 'test', key, limits: [...limits], pins, scalars, script, spent_by: null })
const recipient = Address(TEST_NETWORK).encode({ type: 'tr', pubkey: new Uint8Array(32).fill(2) })
const otherRecipient = Address(TEST_NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(4) })
const funding = new Transaction()
funding.addInput({ txid: new Uint8Array(32).fill(3), index: 0 })
funding.addOutputAddress(vault.address, 5000n, TEST_NETWORK)
const funded = hex.encode(funding.toBytes(false, false))
const utxo = { txid: funding.id, vout: 0, value: 5000, status: { confirmed: true } }
const plan = createUnlockPlan(vault, utxo, recipient, 2200)

function spend({ txid = funding.id, address = recipient, value = 2800n, script = vault.vault.script, extra = false } = {}) {
  const output = { amount: value, script: OutScript.encode(Address(TEST_NETWORK).decode(address)) }
  const witness = [Uint8Array.of(48, 1), ...Array.from({ length: 49 }, () => new Uint8Array(12)), hex.decode(script)]
  return hex.encode(RawTx.encode({
    version: 2, segwitFlag: true, lockTime: 0,
    inputs: [{ txid: hex.decode(txid), index: 0, finalScriptSig: new Uint8Array(), sequence: 0xffffffff }],
    outputs: extra ? [output, output] : [output], witnesses: [witness],
  }))
}

function realSpend(plan, nonce = 500015661) {
  const raw = browserSearch(vault.vault, plan, sequenceFor(1)).solve(nonce)
  assert.ok(raw, 'known solution for the disposable test fixture')
  return raw
}

test('the plan checks network, fee reserve and raw funding', () => {
  assert.equal(plan.received, 2800)
  assert.throws(() => createUnlockPlan(vault, utxo, vault.address, 2200), /收款/)
  const invalidKeyAddress = Address(TEST_NETWORK).encode({ type: 'tr', pubkey: new Uint8Array(32).fill(23) })
  assert.throws(() => createUnlockPlan(vault, utxo, invalidKeyAddress, 2200), /收款/)
  assert.throws(() => createUnlockPlan(vault, utxo, recipient, 4500), /546/)
  assert.throws(() => createUnlockPlan(vault, utxo, recipient, 100), /矿工费/)
  assert.throws(() => createUnlockPlan({ ...vault, vault: { ...vault.vault, network: 'main' } }, utxo, recipient, 2200), /收款/)
  assert.doesNotThrow(() => validateUnlockFunding(plan, funded))
  assert.throws(() => validateUnlockFunding({ ...plan, value: 6000 }, funded), /金额/)

  const lowFeePlan = createUnlockPlan(vault, utxo, recipient, 490)
  assert.equal(lowFeePlan.received, 4510)
})

test('review rejects a substituted input, payout, fee, extra output or witness script', () => {
  const checked = validateSignedUnlock(plan, realSpend(plan))
  assert.equal(checked.received, 2800)
  assert.equal(checked.fee, 2200)
  assert.match(checked.id, /^[a-f0-9]{64}$/)
  const lowFeePlan = createUnlockPlan(vault, utxo, recipient, 490)
  const checkedLow = validateSignedUnlock(lowFeePlan, realSpend(lowFeePlan, 500114958))
  assert.equal(checkedLow.fee, 490)
  assert.throws(() => validateSignedUnlock(plan, spend({ txid: '22'.repeat(32) })), /花费/)
  assert.throws(() => validateSignedUnlock(plan, spend({ address: otherRecipient })), /收款/)
  assert.throws(() => validateSignedUnlock(plan, spend({ value: 2799n })), /金额/)
  assert.throws(() => validateSignedUnlock(plan, spend({ extra: true })), /一个/)
  assert.throws(() => validateSignedUnlock(plan, spend({ script: '51' })), /见证/)
})

test('only a witness that satisfies every PQSB gate and owner signature passes review', () => {
  assert.throws(() => validateSignedUnlock(plan, spend()), /见证/)
  const signed = realSpend(plan)
  const witness = RawTx.decode(hex.decode(signed)).witnesses[0]
  for (let i = 0; i < witness.length - 1; i++) {
    // Leave the transaction body and script unchanged, including its txid.
    const tx = RawTx.decode(hex.decode(signed))
    const original = witness[i]
    const replacement = original.length ? original.slice() : Uint8Array.of(1)
    if (original.length) replacement[0] ^= 1
    tx.witnesses[0][i] = replacement
    assert.throws(() => validateSignedUnlock(plan, hex.encode(RawTx.encode(tx))), /见证/, `witness item ${i}`)
  }
})

test('a signed lock backup must verify against the referenced funding transaction', async (t) => {
  t.mock.method(globalThis, 'fetch', (url) => {
    assert.equal(url, `https://mempool.space/testnet4/api/tx/${funding.id}/hex`)
    return Promise.resolve(new Response(funded))
  })
  const backup = (raw) => ({ ...vault, vault: { ...vault.vault, spend_hex: raw } })
  const signal = AbortSignal.timeout(1000)
  await assert.rejects(verifyVaultSpendBackup(backup(spend()), signal), /见证/)
  const raw = realSpend(plan)
  const verified = await verifyVaultSpendBackup(backup(raw), signal)
  assert.equal(verified.spentBy, validateSignedUnlock(plan, raw).id)
  await assert.rejects(verifyVaultSpendBackup({ ...backup(raw), spentBy: '12'.repeat(32) }, signal), /不匹配/)
})

test('signing requires complete stats and zero previous confirmed or mempool spends', async (t) => {
  let stats
  const signal = AbortSignal.timeout(1000)
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, `https://mempool.space/testnet4/api/address/${vault.address}`)
    assert.equal(options.signal, signal)
    return Promise.resolve(Response.json(stats))
  })
  const check = () => assertVaultHasNoSpend('test', vault.address, signal)
  const counts = (chain, mempool) => ({ chain_stats: { spent_txo_count: chain }, mempool_stats: { spent_txo_count: mempool } })
  stats = counts(0, 0)
  await assert.doesNotReject(check())
  for (const value of [counts(3, 0), counts(0, 1)]) {
    stats = value
    await assert.rejects(check(), /已有花费/)
  }
  stats = counts(0, null)
  await assert.rejects(check(), /不完整/)
})

test('a damaged signing record blocks an old unsigned backup until a signed backup repairs it', (t) => {
  const data = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => original ? Object.defineProperty(globalThis, 'localStorage', original) : delete globalThis.localStorage)
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) },
  })
  const entry = { id: vault.address, address: vault.address, network: 'test', level: 64, createdAt: '2000-01-01', vault: vault.vault }
  const signed = validateSignedUnlock(plan, realSpend(plan))
  const signedEntry = { ...entry, vault: { ...entry.vault, spent_by: signed.id, spend_hex: signed.hex } }
  const merged = mergeVaultSignature(vault.address, { ...entry.vault, spent_by: signed.id }, {
    ...entry.vault, spend_hex: signed.hex,
  })
  assert.equal(merged.spent_by, signed.id)
  assert.equal(merged.spend_hex, signed.hex)
  const marker = `pqsb.signedVault.v1.${vault.address}`
  saveStoredVault(signedEntry)
  removeStoredVault(vault.address)
  for (const malformed of ['{"spent_by":', '{}', '', '{"spent_by":{},"spend_hex":true}']) {
    data.set(marker, malformed)
    assert.throws(() => saveStoredVault(entry), /签名记录/)
    // Removal of an old list entry must leave the independent safety record intact.
    data.set('pqsb.quantumVaults.v1', JSON.stringify([entry]))
    assert.deepEqual(removeStoredVault(vault.address), [])
    assert.equal(data.get(marker), malformed)
    assert.equal(saveStoredVault(signedEntry)[0].vault.spent_by, signed.id)
    removeStoredVault(vault.address)
  }
})
