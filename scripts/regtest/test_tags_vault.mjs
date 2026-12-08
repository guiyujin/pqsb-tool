import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { hash160, pubECDSA, sha256 } from '@scure/btc-signer/utils.js'
import * as pqsb from '../../src/pqsb-vault.ts'

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const R = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n
const key = '1'.padStart(64, '0')

// EspressoSystems/PQSB 3580b122: TagLock with deterministic cell starts as scalars.
// These keys are public test vectors. Never fund their addresses.
const vectors = [
  [64, 58, 8, 113, 'AllBlCllllf', '422', 1, '2a15b49433ad7a5a3e313278ef0aecffa00829f58a3896bc9cdf4571c7471d59', 1192],
  [79, 56, 8, 113, 'AlBllCllllf', '224', 2, '30505bc6b686ee18e8961be361c4bd23eb5e4b13aebb1b20232410d6c52db10e', 1192],
  [80, 56, 8, 113, 'AllBlCllllf', '422', 1, '04ce793fcc7f35cedb08020aa53d692c677b150141834cba29258039dab99c6a', 1192],
  [93, 55, 9, 82, 'AllBlClllllf', '424', 4, 'dc6d9254deee5ed0b23143518e540a7ba121d3fa7a5165838c0fc9d42de00360', 1077],
  [95, 54, 8, 113, 'AlBllCllllf', '224', 2, '7a83c31ac41bf7c1ad7e8eb28bc725c1740b486edb411733c15db59bf069ef63', 1191],
]

function fixture([, first, count, n, schedule, joins, cap]) {
  const limits = [first, ...Array(count - 1).fill(59)]
  const L = (1n << 247n) - 1n
  const lo = L + 1n
  const width = ((N - 1n) / 2n - L - lo + 1n) / BigInt(n)
  const scalars = Array.from({ length: n }, (_, i) => (lo + BigInt(i) * width).toString(16).padStart(64, '0'))
  const commitments = scalars.map((s) => hash160(pqsb.encodeDerSig(R, BigInt(`0x${s}`))))
  const script = pqsb.buildP2wshTagsScript(commitments, pubECDSA(hex.decode(key), true), limits, schedule, joins)
  return { lock: 'p2wsh-tags', network: 'regtest', limits, schedule, joins, cap, scalars, key, script: hex.encode(script), spent_by: null }
}

test('Tags scripts and maximum P2TR spend size match upstream for all three layouts', () => {
  for (const vector of vectors) {
    const [level, , count, , , , , scriptHash, vsize] = vector
    const vault = fixture(vector)
    assert.equal(hex.encode(sha256(hex.decode(vault.script))), scriptHash)
    const imported = pqsb.verifyVaultJson(JSON.stringify(vault), 'regtest')
    assert.equal(imported.scriptHash, scriptHash)
    assert.equal(imported.ops, 201)
    assert.equal(imported.level, level)
    assert.deepEqual(imported.vault, vault)
    assert.equal(pqsb.pqsbSpendVsize(imported.vault), vsize)
    assert.equal(pqsb.pqsbSpendVsize(pqsb.getPqsbLevelSpec(level, 'p2wsh-tags')), vsize)
    assert.equal(pqsb.pqsbWitnessItems(imported.vault), 2 + count * 5 + 3)
  }
})

test('Tags import rejects a changed schedule, script, and relaxed published cap', () => {
  const vault = fixture(vectors[2])
  assert.throws(() => pqsb.verifyVaultJson({ ...vault, schedule: 'lAllBlCllllf' }), /调度/)
  assert.throws(() => pqsb.verifyVaultJson({ ...vault, script: vault.script.replace(/^../, '00') }), /不匹配/)
  assert.throws(() => pqsb.verifyVaultJson({ ...vault, cap: 2 }), /上限/)
  assert.throws(() => pqsb.verifyVaultJson(vault, 'main'), /不一致/)
})

test('all upstream Tags levels create an importable vault with distinct secrets', () => {
  for (const level of [64, 72, 77, 79, 80, 85, 87, 88, 93, 95]) {
    const summary = pqsb.generatePqsbTagsVault('test', level)
    assert.equal(summary.vault.lock, 'p2wsh-tags')
    assert.equal(pqsb.verifyVaultJson(summary.vault, 'test').address, summary.address)
    assert.equal(summary.level, level)
  }
  assert.notEqual(pqsb.generatePqsbTagsVault('test', 80).address, pqsb.generatePqsbTagsVault('test', 80).address)
})
