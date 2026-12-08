import assert from 'node:assert/strict'
import test from 'node:test'
import { Address, NETWORK, RawTx, TEST_NETWORK, Transaction } from '@scure/btc-signer'
import { sha256x2 } from '@scure/btc-signer/utils.js'
import { boundsForD, generatePqsbPinsVault } from '../../src/pqsb-vault.ts'
import { browserSearch, locktimeStart, prefixTableSize, sequenceFor } from '../../src/browser-solver/transaction.ts'
import { IV, K, advanceRounds, hashTemplate, templateDigest } from '../../src/browser-solver/sha.ts'
import { createUnlockPlan, validateSignedUnlock } from '../../src/vault-unlock.ts'

const vault = generatePqsbPinsVault('test', 80)
const recipient = Address(TEST_NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(4) })
const plan = createUnlockPlan(vault, { txid: '0102ff01'.repeat(8), vout: 2, value: 8000,
  status: { confirmed: true } }, recipient, 2200)

test('BIP143 preimages, SHA templates, and partial-round skips match across all PQSB levels', () => {
  const rot = (x, n) => (x >>> n) | (x << (32 - n))
  for (const level of [64, 72, 80, 87, 88, 95]) {
    const v = generatePqsbPinsVault('test', level)
    const p = createUnlockPlan(v, { txid: '0102ff01'.repeat(8), vout: 2, value: 8000, status: { confirmed: true } }, recipient, 2200)
    const sequence = sequenceFor(1)
    const nonce = locktimeStart + 1251
    const { input, output, scripts, preimages } = browserSearch(v.vault, p, sequence)
    const raw = RawTx.encode({ version: 2, lockTime: nonce, segwitFlag: false, inputs: [input], outputs: [output] })
    const tx = Transaction.fromRaw(raw, { allowUnknownInputs: true })
    for (const [i, bytes] of preimages.entries()) {
      const template = hashTemplate(bytes)
      new DataView(bytes.buffer).setUint32(bytes.length - 8, nonce, true)
      const expected = sha256x2(bytes)
      assert.deepEqual(expected, tx.preimageWitnessV0(0, scripts[i], 1, BigInt(p.value)))
      assert.deepEqual(templateDigest(template, nonce), expected)
      if (i < 2) {
        // Verify GPU partial-round resume from advanceRounds produces identical inner block state.
        const byteOffset = template[40]
        const skip = Math.floor(byteOffset / 4)
        const block = template.slice(8, 24)
        for (let k = 0; k < 4; k++) {
          const pos = byteOffset + k
          const shift = (3 - pos % 4) * 8
          const word = pos >>> 2
          block[word] = (block[word] & ~(255 << shift)) | (((nonce >>> (k * 8)) & 255) << shift)
        }
        const w = new Uint32Array(64)
        w.set(block)
        for (let r = 16; r < 64; r++) {
          const x = w[r - 15], y = w[r - 2]
          w[r] = (rot(x, 7) ^ rot(x, 18) ^ (x >>> 3)) + (rot(y, 17) ^ rot(y, 19) ^ (y >>> 10)) + w[r - 7] + w[r - 16]
        }
        const mid = advanceRounds(template.slice(0, 8), block, skip)
        let [a, b, c, d, e, f, g, h] = Array.from(mid)
        for (let r = skip; r < 64; r++) {
          const t = h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[r] + w[r]
          const u = (rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))
          ;[a, b, c, d, e, f, g, h] = [(t + u) >>> 0, a, b, c, (d + t) >>> 0, e, f, g]
        }
        const state = Uint32Array.of(
          a + template[0], b + template[1], c + template[2], d + template[3],
          e + template[4], f + template[5], g + template[6], h + template[7],
        )
        assert.deepEqual(state.slice(0, 8), (() => {
          const full = advanceRounds(template.slice(0, 8), w, 64)
          return Uint32Array.from(full, (val, idx) => val + template[idx])
        })())
      }
    }
  }
})

test('browser search accepts mainnet and decodes the recipient on its own network', () => {
  const main = generatePqsbPinsVault('main', 80)
  const mainRecipient = Address(NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(4) })
  const mainPlan = createUnlockPlan(main, { txid: plan.txid, vout: plan.vout, value: plan.value,
    status: { confirmed: true } }, mainRecipient, plan.fee)
  const { output } = browserSearch(main.vault, mainPlan, sequenceFor(1))
  assert.deepEqual(output, browserSearch(vault.vault, plan, sequenceFor(1)).output)
  assert.throws(() => browserSearch(main.vault, { ...mainPlan, recipient }, sequenceFor(1)))
})

test('browser search refuses mismatched networks or scripts', () => {
  for (const unsafe of [{ ...vault.vault, network: 'main' }, generatePqsbPinsVault('test', 72).vault]) {
    assert.throws(() => browserSearch(unsafe, plan, sequenceFor(1)), /脚本|网络/)
  }
})

test('GPU prefilter retains exact first-gate matches near scalar and digest boundaries across all levels', () => {
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const u256 = 1n << 256n
  const half = (n + 1n) / 2n
  const mod = (x) => ((x % n) + n) % n
  for (const level of [64, 72, 80, 87, 88, 95]) {
    const v = generatePqsbPinsVault('test', level)
    const p = createUnlockPlan(v, { txid: plan.txid, vout: plan.vout, value: plan.value, status: { confirmed: true } }, recipient, plan.fee)
    const { a, L } = boundsForD(v.vault.limits[0])
    const { prefixTable: table, prefixShift } = browserSearch(v.vault, p, sequenceFor(1))
    const tableMask = prefixTableSize - 1
    for (const scalar of v.vault.scalars.slice(0, 6).map((s) => BigInt('0x' + s))) {
      for (const signed of [scalar, -scalar]) {
        for (const edge of [a, -a, L, -L]) {
          const diff = mod((edge - signed) * half)
          for (const h0 of [0n, 1n, (1n << 224n) - 1n, 1n << 224n, n - 1n, n, u256 - 1n]) {
            const base = mod(h0 + diff)
            for (const h1 of [base, base + n].filter((x) => x < u256)) {
              const raw = ((2 * (Number(h1 >> 224n) - Number(h0 >> 224n))) >>> 0) >>> prefixShift
              const key = prefixShift === 0 ? (raw >>> 1) + 1 : raw + 1
              let at = Math.imul(key, 0x9e3779b1) >>> 18
              while (table[at] && table[at] !== key) at = (at + 1) & tableMask
              assert.equal(table[at], key, `level ${level} missed boundary hit`)
            }
          }
        }
      }
    }
  }
})

test('64-bit solver produces a valid signed unlock transaction end-to-end', () => {
  const v64 = generatePqsbPinsVault('test', 64)
  const p64 = createUnlockPlan(v64, { txid: plan.txid, vout: plan.vout, value: plan.value, status: { confirmed: true } }, recipient, plan.fee)
  let signedHex
  for (let seq = 1; seq <= 4 && !signedHex; seq++) {
    const search = browserSearch(v64.vault, p64, sequenceFor(seq))
    const aTmpl = hashTemplate(search.preimages[0])
    const bTmpl = hashTemplate(search.preimages[1])
    const mask = prefixTableSize - 1
    for (let i = 0; i < 300_000; i++) {
      const nonce = locktimeStart + i
      const x = new DataView(templateDigest(aTmpl, nonce).buffer).getUint32(0)
      const y = new DataView(templateDigest(bTmpl, nonce).buffer).getUint32(0)
      const raw = ((2 * (y - x)) >>> 0) >>> search.prefixShift
      const key = search.prefixShift === 0 ? (raw >>> 1) + 1 : raw + 1
      let at = Math.imul(key, 0x9e3779b1) >>> 18
      let hit = false
      while (search.prefixTable[at]) {
        if (search.prefixTable[at] === key) { hit = true; break }
        at = (at + 1) & mask
      }
      if (!hit) continue
      const candidate = search.solve(nonce)
      if (candidate) { signedHex = candidate; break }
    }
  }
  assert.ok(signedHex, 'expected 64-bit search to find a valid witness within 4 sequences')
  const checked = validateSignedUnlock(p64, signedHex)
  assert.equal(checked.received, p64.received)
})
