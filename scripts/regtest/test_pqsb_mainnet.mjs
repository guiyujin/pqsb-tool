import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { Address, NETWORK, Transaction } from '@scure/btc-signer'
import {
  PQSB_LEVELS,
  estimatePqsbWithdrawal,
  generatePqsbPinsVault,
  getPqsbLevelSpec,
  pqsbSpendVsize,
  verifyVaultJson,
} from '../../src/pqsb-vault.ts'
import {
  buildReveal,
  createOrder,
  mainnet,
  restoreOrder,
} from '../../src/unisat-inscription.ts'

test('typed bit values select only an exact supported PQSB layout', () => {
  for (const level of [64, 72, 80, 87, 88, 95]) {
    const spec = getPqsbLevelSpec(level)
    assert.ok(spec)
    assert.equal(generatePqsbPinsVault('main', spec.level).level, level)
  }
  for (const value of ['', 81, 88.5, 96]) assert.equal(getPqsbLevelSpec(value), undefined)
})

test('generatePqsbPinsVault produces valid p2wsh-pins vaults across all levels on mainnet', () => {
  const s80 = generatePqsbPinsVault('main', 80)
  assert.equal(s80.vault.lock, 'p2wsh-pins')
  assert.equal(s80.vault.network, 'main')
  assert.equal(s80.vault.pins, 4)
  assert.equal(s80.vault.scalars.length, 79)
  assert.equal(s80.scriptBytes, 1985)
  assert.equal(s80.ops, 201)
  assert.equal(s80.level, 80)
  assert.ok(s80.address.startsWith('bc1q') && s80.address.length === 62)

  const verified = verifyVaultJson(JSON.stringify(s80.vault), 'main')
  assert.equal(verified.address, s80.address)
  assert.equal(verified.scriptHash, s80.scriptHash)

  for (const level of [64, 72, 87, 88, 95]) {
    const spec = PQSB_LEVELS[level]
    const summary = generatePqsbPinsVault('main', level)
    assert.equal(summary.level, level)
    assert.equal(summary.vault.scalars.length, spec.commitments)
    assert.equal(summary.vault.pins, spec.pins)
    assert.ok(summary.ops <= 201)
    assert.ok(summary.scriptBytes <= 10_000)
    assert.ok(summary.address.startsWith('bc1q'))
  }
})

test('verifyVaultJson rejects tampered scripts, scalars, and wrong networks', () => {
  const s80 = generatePqsbPinsVault('main', 80)
  assert.throws(() => verifyVaultJson(s80.vault, 'test'), /不一致/)

  const tamperedScript = { ...s80.vault, script: s80.vault.script.replace(/^./, (c) => (c === '0' ? '1' : '0')) }
  assert.throws(() => verifyVaultJson(tamperedScript, 'main'), /不匹配/)

  const tamperedScalar = {
    ...s80.vault,
    scalars: [s80.vault.scalars[1], ...s80.vault.scalars.slice(1)],
  }
  assert.throws(() => verifyVaultJson(tamperedScalar, 'main'), /重复|不匹配/)
})

test('withdrawal estimate matches upstream P2TR sizing and rounds fees conservatively', () => {
  const upstream = { 64: 1073, 72: 1073, 80: 1073, 87: 1089, 88: 1072, 95: 1089 }
  for (const [level, size] of Object.entries(upstream)) {
    const spec = PQSB_LEVELS[level]
    assert.equal(pqsbSpendVsize(spec), size)
    assert.equal(pqsbSpendVsize(generatePqsbPinsVault('main', Number(level)).vault), size)
  }
  assert.deepEqual(estimatePqsbWithdrawal(7345, 2.17, 1073), {
    fee: 2329, received: 5016, maxFeeRate: 6.33,
  })
  assert.deepEqual(estimatePqsbWithdrawal(1500, 1, 1073), {
    fee: 1073, received: 427, maxFeeRate: 0.88,
  })
})

test('mainnet inscription createOrder and buildReveal lock payload into bc1q PQSB vault', () => {
  const vault = generatePqsbPinsVault('main', 80)
  const samplePngPath =
    '/Users/lichang/.gemini/antigravity/brain/d8708d88-e89e-4389-b5f5-c3ac7cd06d1c/browser_sandbox/downloads/0599.png'
  const payload = existsSync(samplePngPath)
    ? new Uint8Array(readFileSync(samplePngPath))
    : new Uint8Array(423).fill(0xab)

  const order = createOrder(payload, 'image/png', vault.address, 3, { network: 'main', postage: 7_345 })
  assert.equal(order.network, mainnet)
  assert.ok(order.commitAddress.startsWith('bc1p'))
  assert.equal(order.vaultAddress, vault.address)
  assert.equal(order.postage, 7_345)
  assert.equal(order.contentHash, createHash('sha256').update(payload).digest('hex'))
  assert.equal(order.amount, 7_345 + order.revealVsize * 3)

  const restored = restoreOrder(JSON.parse(JSON.stringify(order)))
  assert.equal(restored.commitAddress, order.commitAddress)

  const commitTx = new Transaction()
  commitTx.addInput({ txid: '7'.repeat(64), index: 0 })
  commitTx.addOutputAddress(order.commitAddress, BigInt(order.amount), NETWORK)
  const commitHex = hex.encode(commitTx.unsignedTx)

  const reveal = buildReveal(restored, commitTx.id, commitHex)
  const parsedReveal = Transaction.fromRaw(hex.decode(reveal.hex), { allowUnknownInputs: true })
  assert.equal(parsedReveal.inputsLength, 1)
  assert.equal(parsedReveal.outputsLength, 1)
  assert.equal(parsedReveal.getOutputAddress(0, NETWORK), vault.address)
  assert.equal(parsedReveal.getOutput(0).amount, 7_345n)
  assert.equal(Address(NETWORK).decode(vault.address).type, 'wsh')

  const tapscript = parsedReveal.getInput(0).finalScriptWitness?.[1]
  assert.ok(tapscript, 'reveal finalScriptWitness must include tapscript')
  assert.ok(Buffer.from(tapscript).includes(Buffer.from('ord')))
  assert.ok(Buffer.from(tapscript).includes(Buffer.from('image/png')))
  assert.ok(Buffer.from(tapscript).includes(Buffer.from(payload)))

  // Sub-1 sat/vB fee rate support (e.g. 0.2 sat/vB)
  const subOneOrder = createOrder(payload, 'image/png', vault.address, 0.2, { network: 'main', postage: 5_000 })
  assert.equal(subOneOrder.feeRate, 0.2)
  assert.equal(subOneOrder.revealFee, Math.ceil(subOneOrder.revealVsize * 0.2))
  assert.equal(subOneOrder.amount, 5_000 + subOneOrder.revealFee)
  assert.throws(() => createOrder(payload, 'image/png', vault.address, 0.05, { network: 'main' }), /0\.1–1000/)
})
