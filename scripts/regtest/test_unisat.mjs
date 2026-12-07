import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { Address, TEST_NETWORK, Transaction } from '@scure/btc-signer'
import { createOrder, buildReveal } from '../../src/unisat-inscription.ts'
import { broadcastTxHex } from '../../src/mempool-api.ts'

const vault = Address(TEST_NETWORK).encode({ type: 'wsh', hash: new Uint8Array(32).fill(13) })
const payload = new Uint8Array(1200).fill(42)

function payment(order, amount = order.amount, duplicate = false) {
  const tx = new Transaction()
  tx.addInput({ txid: '9'.repeat(64), index: 1 })
  tx.addOutputAddress(vault, 1300n, TEST_NETWORK)
  tx.addOutputAddress(order.commitAddress, BigInt(amount), TEST_NETWORK)
  if (duplicate) tx.addOutputAddress(order.commitAddress, BigInt(amount), TEST_NETWORK)
  return { id: tx.id, hex: hex.encode(tx.unsignedTx) }
}

test('reveal spends the exact funded Taproot output and sends only to the saved vault', () => {
  const order = createOrder(payload, 'image/png', vault, 2)
  const restored = JSON.parse(JSON.stringify(order))
  const commit = payment(restored)
  const result = buildReveal(restored, commit.id, commit.hex)
  const reveal = Transaction.fromRaw(hex.decode(result.hex), { allowUnknownInputs: true })
  assert.equal(reveal.inputsLength, 1)
  assert.equal(reveal.outputsLength, 1)
  assert.equal(reveal.getInput(0).index, 1)
  assert.equal(hex.encode(reveal.getInput(0).txid), commit.id)
  assert.equal(reveal.getOutputAddress(0, TEST_NETWORK), vault)
  assert.equal(reveal.getOutput(0).amount, 5000n)
  assert.equal(order.amount - 5000, 2 * reveal.vsize)
  assert.deepEqual(buildReveal(restored, commit.id, commit.hex), result)
  assert.throws(() => buildReveal(restored, '0'.repeat(64), commit.hex), /交易 ID/)
  assert.throws(() => buildReveal(restored, ...Object.values(payment(restored, order.amount - 1))), /金额/)
  assert.throws(() => buildReveal(restored, ...Object.values(payment(restored, order.amount, true))), /恰好有一个/)
  const otherVault = Address(TEST_NETWORK).encode({ type: 'wsh', hash: new Uint8Array(32).fill(37) })
  assert.throws(() => buildReveal({ ...restored, vaultAddress: otherVault }, commit.id, commit.hex), /不一致/)
})

test('older backups without a postage field retain the original 10000 sat balance', () => {
  const { postage, ...legacy } = createOrder(payload, 'image/png', vault, 2, { postage: 10000 })
  const commit = payment(legacy)
  const result = buildReveal(legacy, commit.id, commit.hex)
  const tx = Transaction.fromRaw(hex.decode(result.hex), { allowUnknownInputs: true })
  assert.equal(tx.getOutput(0).amount, 10000n)
})

const signedReveal = { id: 'a'.repeat(64), hex: '0123' }

test('known Reveal skips broadcast; a successful Mempool submission skips UniSat', async (t) => {
  let known = true
  let submissions = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/status')) {
      return known ? Response.json({ confirmed: false }) : new Response(null, { status: 404 })
    }
    submissions++
    assert.equal(options.method, 'POST')
    assert.equal(options.body, signedReveal.hex)
    return new Response(signedReveal.id)
  })
  const wallet = { pushTx: t.mock.fn(async () => signedReveal.id) }
  await broadcastTxHex('main', signedReveal, wallet)
  assert.equal(submissions, 0)
  known = false
  await broadcastTxHex('main', signedReveal, wallet)
  assert.equal(submissions, 1)
  assert.equal(wallet.pushTx.mock.callCount(), 0)
})

test('Mempool lookup and submission failures allow a successful UniSat Reveal fallback', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => new Response(
    url.endsWith('/status') ? 'status unavailable' : 'Mempool POST rejected', { status: 503 },
  ))
  const wallet = { pushTx: t.mock.fn(async ({ rawtx }) => {
    assert.equal(rawtx, signedReveal.hex)
    return signedReveal.id
  }) }
  await broadcastTxHex('main', signedReveal, wallet)
  assert.equal(wallet.pushTx.mock.callCount(), 1)
  await assert.rejects(broadcastTxHex('main', signedReveal), /Mempool POST rejected/)
  wallet.pushTx.mock.mockImplementation(async () => 'b'.repeat(64))
  await assert.rejects(broadcastTxHex('main', signedReveal, wallet), /与预期.*不一致/)
})

test('a Reveal found after an ambiguous Mempool POST response is not sent again', async (t) => {
  let submitted = false
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/status')) {
      return submitted ? Response.json({ confirmed: false }) : new Response(null, { status: 404 })
    }
    submitted = true
    throw new Error('connection reset after submission')
  })
  const wallet = { pushTx: t.mock.fn(async () => signedReveal.id) }
  await broadcastTxHex('main', signedReveal, wallet)
  assert.equal(submitted, true)
  assert.equal(wallet.pushTx.mock.callCount(), 0)
})
