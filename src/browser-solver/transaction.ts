import { hex } from '@scure/base'
import { Address, CompactSize, OutScript, RawTx, ScriptNum } from '@scure/btc-signer'
import { concatBytes, pubECDSA, sha256, sha256x2, signECDSA } from '@scure/btc-signer/utils.js'
import { boundsForD, btcNetworkFor, encodeDerSig, verifyVaultJson } from '../pqsb-vault.ts'
import type { P2wshVaultJson, PqsbLevel } from '../pqsb-vault.ts'
import type { UnlockPlan } from '../vault-unlock.ts'
import { prepareTagSelections } from './tags.ts'

export const locktimeStart = 500_000_000
export const locktimeCount = 2 ** 29
export const sequenceFor = (index: number) => (0x80000000 | index) >>> 0
export const prefixTableSize = 16384
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const R = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n
const HALF = (N + 1n) / 2n
const scriptNum = ScriptNum()
const mod = (x: bigint) => ((x % N) + N) % N
const fromBytes = (bytes: Uint8Array) => BigInt('0x' + hex.encode(bytes))
const keyBytes = (x: bigint) => hex.decode(x.toString(16).padStart(64, '0'))

function inverse(x: bigint) {
  let [a, b, y, z] = [x, N, 1n, 0n]
  while (b) {
    const q = a / b
    ;[a, b, y, z] = [b, a % b, z, y - q * z]
  }
  return mod(y)
}
const R_INV = inverse(R)

function u32(x: number) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, x, true)
  return bytes
}

function u64(x: bigint) {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, x, true)
  return bytes
}

function sized(bytes: Uint8Array) {
  return concatBytes(CompactSize.encode(BigInt(bytes.length)), bytes)
}

function separate(script: Uint8Array) {
  const codes = [script]
  for (let i = 0; i < script.length;) {
    const opcode = script[i++]!
    if (opcode <= 75) i += opcode
    // validateVaultJson matches the generated script, which uses only direct pushes and PUSHDATA1.
    else if (opcode === 0x4c) i += 1 + script[i]!
    else if (opcode === 0xab) codes.push(script.subarray(i))
  }
  return codes
}

function pickPins(entries: readonly number[], count: number, pins: number) {
  if (new Set(entries).size !== entries.length) return
  const pool = Array.from({ length: count }, (_, i) => i)
  const indices: number[] = []
  const tags: number[] = []
  const original = pool.slice()
  for (const [i, entry] of entries.entries()) {
    const at = pool.indexOf(entry)
    if (at < 0) return
    indices.push(at)
    pool.splice(at, 1)
    if (i < pins) {
      const tag = pool[at + i]
      if (tag === undefined || entries.includes(tag)) return
      tags.push(tag)
      pool.splice(at + i, 1)
    }
  }
  // Each legal pinned prefix leaves (h - pins)! orders. Keep exactly one prefix.
  let arrangements = 0
  function countPrefixes(remaining: number[], depth: number) {
    if (depth === pins) { arrangements++; return }
    for (const entry of entries) {
      const at = remaining.indexOf(entry)
      if (at < 0) continue
      const next = remaining.slice()
      next.splice(at, 1)
      if (!tags.includes(next[at + depth]!)) continue
      next.splice(at + depth, 1)
      countPrefixes(next, depth + 1)
      if (arrangements > 1) return
    }
  }
  countPrefixes(original, 0)
  if (arrangements === 1) return { indices, tags }
}

export function prepareBrowserSearch(vault: P2wshVaultJson, plan: UnlockPlan) {
  if (vault.network !== plan.network || vault.script !== plan.witnessScript) {
    throw new Error('金库网络或脚本与解锁交易不符。')
  }
  const summary = verifyVaultJson(vault, plan.network)
  if (summary.spentBy || vault.spend_hex) throw new Error('该金库已签名，请恢复原交易。')
  const tagSelections = vault.lock === 'p2wsh-tags'
    ? prepareTagSelections({ commitments: vault.scalars.length, schedule: vault.schedule, joins: vault.joins, cap: vault.cap })
    : undefined
  const pins = vault.lock === 'p2wsh-pins' ? vault.pins : 0
  const script = hex.decode(vault.script)
  const scripts = separate(script)
  if (scripts.length !== vault.limits.length + 1 || scripts.length < 2) {
    throw new Error('金库脚本的签名段数量无效。')
  }

  const txidBytes = hex.decode(plan.txid)
  const outpoint = concatBytes(txidBytes.slice().reverse(), u32(plan.vout))
  const hashPrevouts = sha256x2(outpoint)
  const output = {
    amount: BigInt(plan.received),
    script: OutScript.encode(Address(btcNetworkFor(plan.network)).decode(plan.recipient)),
  }
  const hashOutputs = sha256x2(concatBytes(u64(output.amount), sized(output.script)))
  const valueBytes = u64(BigInt(plan.value))
  const lockAndTypeBytes = concatBytes(u32(0), u32(1))
  const sizedScripts = scripts.map(sized)
  const signingKey = hex.decode(vault.key)

  const scalars = vault.scalars.map((s) => BigInt('0x' + s))
  const sortedScalars = scalars
    .flatMap((s, index) => [{ s, index }, { s: N - s, index }])
    .sort((x, y) => (x.s < y.s ? -1 : x.s > y.s ? 1 : 0))
  const bounds = vault.limits.map(boundsForD)

  // Scale the first-gate prefix bit width with limits[0] so wide-window layouts (64/72-bit)
  // still fit sparsely inside the fixed GPU lookup table without false negatives.
  // Validated commitments require L < s <= (N - 1) / 2, which implies limits[0] <= 59.
  const prefixShift = Math.max(0, (vault.limits[0]! - 56) * 8)
  const prefixTable = new Uint32Array(prefixTableSize)
  const shiftBits = BigInt(224 + prefixShift)
  const tableMask = prefixTableSize - 1
  const bucketMask = prefixShift === 0 ? 0 : (1 << (32 - prefixShift)) - 1

  for (const { s } of sortedScalars) {
    const center = Number(s >> shiftBits)
    for (let delta = -6; delta <= 6; delta++) {
      let key: number
      if (prefixShift === 0) {
        const prefix = (center + delta) >>> 0
        if (prefix % 2) continue
        key = (prefix >>> 1) + 1
      } else {
        const prefix = (center + delta) & bucketMask
        key = prefix + 1
      }
      let at = Math.imul(key, 0x9e3779b1) >>> 18
      while (prefixTable[at] && prefixTable[at] !== key) at = (at + 1) & tableMask
      prefixTable[at] = key
    }
  }

  function findGateScalar(d: bigint, a: bigint, L: bigint) {
    const target = mod(N - d)
    let lo = 0
    let hi = sortedScalars.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sortedScalars[mid]!.s < target) lo = mid + 1
      else hi = mid
    }
    const len = sortedScalars.length
    // Vault validation makes signed scalar windows disjoint. Only the two
    // neighbours of the target on the circle can fall inside the gate bound.
    for (const candIdx of [lo % len, (lo - 1 + len) % len]) {
      const item = sortedScalars[candIdx]!
      const t = mod(d + item.s)
      const folded = t > N / 2n ? N - t : t
      if (a <= folded && folded <= L) {
        return { index: item.index, s: item.s, folded }
      }
    }
    return undefined
  }

  function forSequence(sequence: number, eagerAllPreimages = false) {
    const input = { txid: txidBytes, index: plan.vout, sequence, finalScriptSig: new Uint8Array() }
    const seq = u32(sequence)
    const prefix = concatBytes(u32(2), hashPrevouts, sha256x2(seq), outpoint)
    const suffix = concatBytes(valueBytes, seq, hashOutputs, lockAndTypeBytes)
    const preimages: Uint8Array[] = eagerAllPreimages
      ? sizedScripts.map((code) => concatBytes(prefix, code, suffix))
      : [concatBytes(prefix, sizedScripts[0]!, suffix), concatBytes(prefix, sizedScripts[1]!, suffix)]

    function getPreimage(index: number) {
      let bytes = preimages[index]
      if (!bytes) {
        bytes = concatBytes(prefix, sizedScripts[index]!, suffix)
        preimages[index] = bytes
      }
      return bytes
    }

    function solve(nonce: number) {
      const digests: Uint8Array[] = []
      const values: bigint[] = []
      const digest = (index: number) => {
        const bytes = getPreimage(index)
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(bytes.length - 8, nonce, true)
        const hashed = sha256x2(bytes)
        digests[index] = hashed
        return values[index] = fromBytes(hashed)
      }
      digest(0)
      const openings = []
      for (let i = 0; i < bounds.length; i++) {
        const d = mod(2n * (digest(i + 1) - values[i]!))
        const { a, L } = bounds[i]!
        const found = findGateScalar(d, a, L)
        if (!found) return
        openings.push(found)
      }
      const entries = openings.map(({ index }) => index)
      const picks = tagSelections ? tagSelections.choose(entries) : pickPins(entries, scalars.length, pins)
      if (!picks) return
      const groups: Uint8Array[][] = []
      for (const [i, { index, s, folded }] of openings.entries()) {
        const c = mod(s * HALF)
        const a = mod((c - values[i]!) * R_INV)
        const b = mod((-c - values[i + 1]!) * R_INV)
        if (!a || !b) return
        const at = picks.indices[i]!
        groups.push([
          ...(i < pins ? [sha256(encodeDerSig(R, scalars[picks.tags[i]!]!))] : []),
          encodeDerSig(R, folded), pubECDSA(keyBytes(a), true), encodeDerSig(R, scalars[index]!),
          pubECDSA(keyBytes(b), true), scriptNum.encode(BigInt(at)),
        ])
      }
      const signature = concatBytes(signECDSA(digests.at(-1)!, signingKey), Uint8Array.of(1))
      const tags = tagSelections ? picks.tags.map(index => sha256(encodeDerSig(R, scalars[index]!))) : []
      return hex.encode(RawTx.encode({
        version: 2, lockTime: nonce, segwitFlag: true, inputs: [input], outputs: [output],
        witnesses: [[signature, ...tags, ...groups.reverse().flat(), script]],
      }))
    }

    return { input, output, scripts, preimages, prefixTable, prefixShift, solve }
  }

  return { level: summary.level as PqsbLevel | 0, prefixTable, prefixShift, forSequence }
}

export function browserSearch(vault: P2wshVaultJson, plan: UnlockPlan, sequence: number) {
  return prepareBrowserSearch(vault, plan).forSequence(sequence, true)
}
