import assert from 'node:assert/strict'
import test from 'node:test'
import { hex } from '@scure/base'
import { Address, CompactSize, RawTx, TEST_NETWORK } from '@scure/btc-signer'
import { concatBytes, hash160, pubECDSA, sha256 } from '@scure/btc-signer/utils.js'
import { buildP2wshTagsScript, encodeDerSig, verifyVaultJson } from '../../src/pqsb-vault.ts'
import { browserSearch, sequenceFor } from '../../src/browser-solver/transaction.ts'
import { createUnlockPlan, validateSignedUnlock } from '../../src/vault-unlock.ts'

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const R = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n
const recipient = Address(TEST_NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(4) })
const utxo = { txid: '0102ff01'.repeat(8), vout: 2, value: 8000, status: { confirmed: true } }

// Generated with EspressoSystems/PQSB@3580b122 qsb2.p2wsh_tags.TagLock, and each
// witness accepted by qsb2.model. The last two locks deliberately use relaxed
// lengths so all three distinct upstream script layouts can be tested quickly.
const vectors = [
  { n: 113, schedule: 'AllBlCllllf', joins: '422', limits: [58, ...Array(7).fill(59)], cap: 1,
    nonce: 500001326, scriptHash: 'd48298ac60f3c9080da8c487ae26181d36a7472a05ae9bd795b28e61f884800d',
    witnessHash: 'd13fc95ae46175de4328d6cac8de512c42b61778721a6d97fe604913949ca2d8' },
  { n: 113, schedule: 'AlBllCllllf', joins: '224', limits: Array(8).fill(59), cap: 2,
    nonce: 500000005, scriptHash: '810328761dd192ef6967a71f0efd431f07effb6b3201d5f7e96401c28a58ec45',
    witnessHash: '0ebdfc0f5c987967b000396b86dba48ef6e6296f253075c36d2f75fa3ab842e9' },
  { n: 82, schedule: 'AllBlClllllf', joins: '424', limits: Array(9).fill(59), cap: 4,
    nonce: 500000050, scriptHash: 'a6d571f52efcbc786d66f669c8e794e4c0748a0b40834f3bf75254a2b74c44dc',
    witnessHash: '7aabe5ca9784ac469d5182e3e65a5f2a8929937ab5dbfea5249fcba2016a15ab' },
]

function fixture({ n, schedule, joins, limits, cap, scriptHash }) {
  const width = N / 2n / BigInt(n + 1)
  const scalars = Array.from({ length: n }, (_, i) => BigInt((i * 53 % n) + 1) * width)
  const key = '1'.padStart(64, '0')
  const coms = scalars.map(s => hash160(encodeDerSig(R, s)))
  const script = buildP2wshTagsScript(coms, pubECDSA(hex.decode(key), true), limits, schedule, joins)
  assert.equal(hex.encode(sha256(script)), scriptHash)
  return verifyVaultJson({ lock: 'p2wsh-tags', network: 'test', limits, schedule, joins, cap,
    scalars: scalars.map(s => s.toString(16).padStart(64, '0')), key, script: hex.encode(script), spent_by: null })
}

function hashWitness(witness) {
  // Omit the ordinary ECDSA signature and witness script; signature validity is checked separately.
  const items = witness.slice(1, -1).map(item => concatBytes(CompactSize.encode(BigInt(item.length)), item))
  return hex.encode(sha256(concatBytes(...items)))
}

test('browser signs all three published Tags layouts and matches upstream witness items', () => {
  for (const vector of vectors) {
    const summary = fixture(vector)
    const plan = createUnlockPlan(summary, utxo, recipient, 2200)
    const raw = browserSearch(summary.vault, plan, sequenceFor(1)).solve(vector.nonce)
    assert.ok(raw, `reference solution not found for layout ${vector.joins}`)
    assert.equal(validateSignedUnlock(plan, raw).received, 5800)
    const tx = RawTx.decode(hex.decode(raw))
    const [witness] = tx.witnesses
    assert.equal(hashWitness(witness), vector.witnessHash)
    assert.throws(() => validateSignedUnlock({ ...plan, value: plan.value + 1 }, raw), /见证/)
    witness[1][0] ^= 1
    assert.throws(() => validateSignedUnlock(plan, hex.encode(RawTx.encode(tx))), /见证/)
    witness[1][0] ^= 1
    witness[witness.length - 2] = Uint8Array.of(0x81)
    assert.throws(() => validateSignedUnlock(plan, hex.encode(RawTx.encode(tx))), /见证/)
  }
})

test('Tags signer and signed transaction validation both enforce the arrangement cap', () => {
  // Upstream emitted this witness only with a raised cap: three arrangements.
  // Use a custom lock so both caps are permitted with the same public script.
  const layout = { ...vectors[0], limits: Array(8).fill(59),
    scriptHash: '4b28637127ec0fc1077440a1ce39d19f19f36682fc70ff694ac47a3ef379707d' }
  const strict = fixture(layout)
  const permissive = fixture({ ...layout, cap: 3 })
  const strictPlan = createUnlockPlan(strict, utxo, recipient, 2200)
  const permissivePlan = createUnlockPlan(permissive, utxo, recipient, 2200)
  const nonce = 500000081
  const raw = browserSearch(permissive.vault, permissivePlan, sequenceFor(1)).solve(nonce)
  assert.ok(raw)
  assert.equal(hashWitness(RawTx.decode(hex.decode(raw)).witnesses[0]),
    'f51be29b993ccb680eab0f88ca4bbc4da60760868b3ad030fd0be8bbcd01ba4c')
  assert.equal(validateSignedUnlock(permissivePlan, raw).received, 5800)
  assert.equal(browserSearch(strict.vault, strictPlan, sequenceFor(1)).solve(nonce), undefined)
  assert.throws(() => validateSignedUnlock(strictPlan, raw), /排列/)
})
