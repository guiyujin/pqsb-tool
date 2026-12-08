import { hex } from '@scure/base'
import { Address, NETWORK, TEST_NETWORK, p2wsh } from '@scure/btc-signer'
import { hash160, pubECDSA, sha256 } from '@scure/btc-signer/utils.js'

export type PqsbNetwork = 'main' | 'test' | 'regtest'
export type PqsbPinsLevel = 64 | 72 | 80 | 87 | 88 | 95
export type PqsbLevel = PqsbPinsLevel | 77 | 79 | 85 | 93
export type P2wshLockType = 'p2wsh-pins' | 'p2wsh-tags'

interface LevelEstimate {
  level: PqsbLevel
  limits: readonly number[]
  commitments: number
  forgeryBits: string
  signerTries: string
  rtx5090Estimate: string
  m3GpuEstimate: string
  note: string
}

interface PinsLayout {
  pins: number
}

interface TagsLayout {
  lock: 'p2wsh-tags'
  schedule: string
  joins: string
  cap: number
}

export type PinsLevelSpec = LevelEstimate & PinsLayout & { level: PqsbPinsLevel }
export type TagsLevelSpec = LevelEstimate & TagsLayout & { signerLog2Tries: number }
export type LevelSpec = PinsLevelSpec | TagsLevelSpec

interface VaultJson {
  network: PqsbNetwork
  limits: number[]
  scalars: string[]
  key: string
  script: string
  spent_by: string | null
  spend_hex?: string
}

export type P2wshPinsVaultJson = VaultJson & PinsLayout & { lock: 'p2wsh-pins' }
export type P2wshTagsVaultJson = VaultJson & TagsLayout
export type P2wshVaultJson = P2wshPinsVaultJson | P2wshTagsVaultJson

export interface VaultSummary<V extends VaultJson = P2wshVaultJson> {
  vault: V
  address: string
  scriptHash: string
  scriptBytes: number
  ops: number
  level: PqsbLevel | 0
  spentBy: string | null
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const PREDICATE_R = 0x3b78ce563f89a0ed9414f5aa28ad0d96d6795f9c63n

const OP_0 = 0x00
const OP_PUSHDATA1 = 0x4c
const OP_PUSHDATA2 = 0x4d
const OP_1 = 0x51
const OP_DROP = 0x75
const OP_2DROP = 0x6d
const OP_2DUP = 0x6e
const OP_3DUP = 0x6f
const OP_OVER = 0x78
const OP_PICK = 0x79
const OP_ROLL = 0x7a
const OP_SIZE = 0x82
const OP_EQUALVERIFY = 0x88
const OP_ABS = 0x90
const OP_ADD = 0x93
const OP_SUB = 0x94
const OP_RIPEMD160 = 0xa6
const OP_HASH160 = 0xa9
const OP_CODESEPARATOR = 0xab
const OP_CHECKSIG = 0xac
const OP_CHECKSIGVERIFY = 0xad
const OP_CHECKMULTISIG = 0xae
const OP_CHECKMULTISIGVERIFY = 0xaf

const MAX_OPS = 201
const MAX_SCRIPT = 10_000
const MAX_PUSH = 520

export const PQSB_LEVELS: Record<PqsbPinsLevel, PinsLevelSpec> = {
  64: {
    level: 64,
    limits: [58, 59, 59, 59, 59, 59, 59, 59, 59],
    commitments: 79,
    pins: 4,
    forgeryBits: '64-bit',
    signerTries: '2^15.79',
    rtx5090Estimate: '< 0.1 s',
    m3GpuEstimate: '< 1 s',
    note: '仅适合测试网快速验证',
  },
  72: {
    level: 72,
    limits: [57, 59, 59, 59, 59, 59, 59, 59, 59],
    commitments: 79,
    pins: 4,
    forgeryBits: '72-bit',
    signerTries: '2^23.79',
    rtx5090Estimate: '< 1 s',
    m3GpuEstimate: '< 1 s',
    note: '轻量实验档位',
  },
  80: {
    level: 80,
    limits: [56, 59, 59, 59, 59, 59, 59, 59, 59],
    commitments: 79,
    pins: 4,
    forgeryBits: '80-bit',
    signerTries: '2^31.8',
    rtx5090Estimate: '~ 1 s',
    m3GpuEstimate: '~ 72 s',
    note: '官方默认主网推荐档位',
  },
  87: {
    level: 87,
    limits: [55, 59, 59, 59, 59, 59, 59, 59],
    commitments: 88,
    pins: 6,
    forgeryBits: '87-bit',
    signerTries: '2^37.79',
    rtx5090Estimate: '~ 1 min',
    m3GpuEstimate: '~ 77 min',
    note: '高安全档位（解锁计算更久）',
  },
  88: {
    level: 88,
    limits: [55, 59, 59, 59, 59, 59, 59, 59, 59],
    commitments: 79,
    pins: 4,
    forgeryBits: '88-bit',
    signerTries: '2^39.79',
    rtx5090Estimate: '~ 4 min',
    m3GpuEstimate: '~ 5.1 h',
    note: '高安全档位',
  },
  95: {
    level: 95,
    limits: [55, 58, 59, 59, 59, 59, 59, 59],
    commitments: 88,
    pins: 6,
    forgeryBits: '95-bit',
    signerTries: '2^45.79',
    rtx5090Estimate: '~ 4.4 h',
    m3GpuEstimate: '~ 14 天',
    note: '最高 SegWit 档位（建议 GPU 解锁）',
  },
}

// EspressoSystems/PQSB 3580b122, p2wsh_tags.LEVELS and implementation-app/README.md.
function tagsLevel(level: PqsbLevel, first: number, schedule: string, joins: string, commitments: number, cap: number,
  log2Tries: number, rtx5090Estimate: string, m3GpuEstimate: string): TagsLevelSpec {
  return {
    level, lock: 'p2wsh-tags', limits: [first, ...Array<number>(schedule.length - joins.length - 1).fill(59)],
    schedule, joins, commitments, cap, forgeryBits: `${level}-bit`, signerTries: `2^${log2Tries}`, signerLog2Tries: log2Tries,
    rtx5090Estimate, m3GpuEstimate,
    note: level === 64 ? '仅适合测试网快速验证' : level === 80 ? '上游默认档位' : 'Tags 档位',
  }
}

export const PQSB_TAGS_LEVELS: Record<PqsbLevel, TagsLevelSpec> = {
  64: tagsLevel(64, 58, 'AllBlCllllf', '422', 113, 1, 11.46, '< 1 s', '< 1 s'),
  72: tagsLevel(72, 57, 'AllBlCllllf', '422', 113, 1, 19.46, '< 1 s', '< 1 s'),
  77: tagsLevel(77, 57, 'AllBlClllllf', '424', 82, 4, 24.90, '< 1 s', '< 1 s'),
  79: tagsLevel(79, 56, 'AlBllCllllf', '224', 113, 2, 26.99, '< 1 s', '~ 2 s'),
  80: tagsLevel(80, 56, 'AllBlCllllf', '422', 113, 1, 27.46, '< 1 s', '~ 3 s'),
  85: tagsLevel(85, 56, 'AllBlClllllf', '424', 82, 4, 32.90, '~ 1 s', '~ 2 min'),
  87: tagsLevel(87, 55, 'AlBllCllllf', '224', 113, 2, 34.99, '~ 6 s', '~ 10 min'),
  88: tagsLevel(88, 55, 'AllBlCllllf', '422', 113, 1, 35.46, '~ 9 s', '~ 14 min'),
  93: tagsLevel(93, 55, 'AllBlClllllf', '424', 82, 4, 40.90, '~ 6 min', '~ 10 h'),
  95: tagsLevel(95, 54, 'AlBllCllllf', '224', 113, 2, 42.99, '~ 27 min', '~ 43 h'),
}

export function getPqsbLevelSpec(value: number | '', lock: P2wshLockType = 'p2wsh-pins'): LevelSpec | undefined {
  if (lock === 'p2wsh-tags') return Object.hasOwn(PQSB_TAGS_LEVELS, value) ? PQSB_TAGS_LEVELS[value as PqsbLevel] : undefined
  return Object.hasOwn(PQSB_LEVELS, value) ? PQSB_LEVELS[value as PqsbPinsLevel] : undefined
}

export const withdrawalReserve = 546

const levelScriptBytesCache = new WeakMap<LevelSpec, number>()

export function pqsbWitnessItems(layout: LevelSpec | P2wshVaultJson): number {
  return 2 + layout.limits.length * 5 + ('joins' in layout ? layout.joins.length : layout.pins)
}

export function pqsbSpendVsize(layout: LevelSpec | P2wshVaultJson): number {
  const { limits } = layout
  const commitments = 'script' in layout ? layout.scalars.length : layout.commitments
  const tags = 'joins' in layout ? layout.joins.length : layout.pins
  let scriptBytes: number
  if ('script' in layout) {
    scriptBytes = layout.script.length / 2
  } else {
    const cached = levelScriptBytesCache.get(layout)
    if (cached !== undefined) {
      scriptBytes = cached
    } else {
      const coms = Array<Uint8Array>(commitments).fill(new Uint8Array(20))
      const pub = new Uint8Array(33)
      scriptBytes = ('joins' in layout
        ? buildP2wshTagsScript(coms, pub, limits, layout.schedule, layout.joins)
        : buildP2wshPinsScript(coms, pub, limits, layout.pins)).length
      levelScriptBytesCache.set(layout, scriptBytes)
    }
  }

  // Match upstream's maximum witness for one PQSB input and one 34-byte P2TR output.
  const compactSize = (n: number) => n < 253 ? 1 : 3
  const indexBytes = 'joins' in layout
    ? encodeScriptNum(commitments - 1 + Math.max(...tagSchedule(layout.schedule, layout.joins).events.map((event) => event.above))).length
    : commitments > 128 ? 2 : 1
  const itemCount = pqsbWitnessItems(layout)
  const positions = limits.reduce((size, limit) => size + limit + 33 + 60 + 33 + indexBytes + 5, 0)
  const witness = 2 + compactSize(itemCount) + 74 + positions + tags * 33 + compactSize(scriptBytes) + scriptBytes
  return Math.ceil((94 * 4 + witness) / 4)
}

export function estimatePqsbWithdrawal(balance: number, feeRate: number, vsize: number) {
  const fee = Math.ceil(vsize * Math.round(feeRate * 100) / 100)
  return {
    fee,
    received: balance - fee,
    maxFeeRate: Math.floor((balance - withdrawalReserve) * 100 / vsize) / 100,
  }
}

const REGTEST_NETWORK = { ...TEST_NETWORK, bech32: 'bcrt' }

export function btcNetworkFor(network: PqsbNetwork) {
  if (network === 'main') return NETWORK
  if (network === 'test') return TEST_NETWORK
  return REGTEST_NETWORK
}

function getCrypto(): Crypto {
  const c = globalThis.crypto
  if (!c?.getRandomValues) throw new Error('当前环境缺少安全随机数生成器 (WebCrypto)。')
  return c
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n
  for (const b of bytes) out = (out << 8n) | BigInt(b)
  return out
}

function bigIntToBytes(value: bigint): Uint8Array {
  if (value === 0n) return Uint8Array.of(0)
  const hexStr = value.toString(16)
  return hex.decode(hexStr.length % 2 ? `0${hexStr}` : hexStr)
}

function toFixed32Hex(value: bigint): string {
  return value.toString(16).padStart(64, '0')
}

function toFixed32Bytes(value: bigint): Uint8Array {
  return hex.decode(toFixed32Hex(value))
}

function randomBelow(bound: bigint): bigint {
  if (bound <= 0n) throw new Error('randomBelow bound must be positive')
  const bits = bound.toString(2).length
  const byteLen = Math.ceil(bits / 8)
  const excessBits = byteLen * 8 - bits
  const topMask = excessBits ? (0xff >> excessBits) : 0xff
  const buf = new Uint8Array(byteLen)
  const c = getCrypto()
  while (true) {
    c.getRandomValues(buf)
    buf[0]! &= topMask
    const candidate = bytesToBigInt(buf)
    if (candidate < bound) return candidate
  }
}

function shuffleInPlace<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Number(randomBelow(BigInt(i + 1)))
    const tmp = items[i]!
    items[i] = items[j]!
    items[j] = tmp
  }
}

export function boundsForD(D: number): { a: bigint; L: bigint } {
  const b = D - 28
  if (b < 2) throw new Error(`无效的签名字节限制 D=${D}`)
  return {
    a: 1n << BigInt(8 * b - 9),
    L: (1n << BigInt(8 * b - 1)) - 1n,
  }
}

function derInt(v: bigint): Uint8Array {
  const raw = bigIntToBytes(v)
  if ((raw[0]! & 0x80) !== 0) {
    const out = new Uint8Array(raw.length + 1)
    out[0] = 0
    out.set(raw, 1)
    return out
  }
  return raw
}

export function encodeDerSig(r: bigint, s: bigint, hashtype = 1): Uint8Array {
  const a = derInt(r)
  const b = derInt(s)
  const bodyLen = 2 + a.length + 2 + b.length
  const out = new Uint8Array(2 + bodyLen + 1)
  let p = 0
  out[p++] = 0x30
  out[p++] = bodyLen
  out[p++] = 0x02
  out[p++] = a.length
  out.set(a, p)
  p += a.length
  out[p++] = 0x02
  out[p++] = b.length
  out.set(b, p)
  p += b.length
  out[p++] = hashtype
  return out
}

function pushData(data: Uint8Array): Uint8Array {
  const n = data.length
  if (n === 0) return Uint8Array.of(OP_0)
  if (n <= 75) {
    const out = new Uint8Array(1 + n)
    out[0] = n
    out.set(data, 1)
    return out
  }
  if (n <= 255) {
    const out = new Uint8Array(2 + n)
    out[0] = OP_PUSHDATA1
    out[1] = n
    out.set(data, 2)
    return out
  }
  if (n <= MAX_PUSH) {
    const out = new Uint8Array(3 + n)
    out[0] = OP_PUSHDATA2
    out[1] = n & 0xff
    out[2] = (n >> 8) & 0xff
    out.set(data, 3)
    return out
  }
  throw new Error('push exceeds 520 bytes')
}

function encodeScriptNum(v: number): Uint8Array {
  if (v === 0) return new Uint8Array(0)
  const bytes: number[] = []
  let a = Math.abs(v)
  while (a > 0) {
    bytes.push(a & 0xff)
    a >>= 8
  }
  if ((bytes[bytes.length - 1]! & 0x80) !== 0) {
    bytes.push(v < 0 ? 0x80 : 0x00)
  } else if (v < 0) {
    bytes[bytes.length - 1]! |= 0x80
  }
  return Uint8Array.from(bytes)
}

function pushNum(v: number): Uint8Array {
  if (v === 0) return Uint8Array.of(OP_0)
  if (v >= 1 && v <= 16) return Uint8Array.of(OP_1 + v - 1)
  return pushData(encodeScriptNum(v))
}

function concatAll(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

export function countScriptOps(script: Uint8Array): number {
  let n = 0
  let last: number | null = null
  let i = 0
  while (i < script.length) {
    const o = script[i]!
    let j = i + 1
    if (o >= 1 && o <= 0x4b) j += o
    else if (o === OP_PUSHDATA1) j += 1 + script[i + 1]!
    else if (o === OP_PUSHDATA2) j += 2 + (script[i + 1]! | (script[i + 2]! << 8))
    else if (o === 0x4e) {
      j += 4 + (script[i + 1]! | (script[i + 2]! << 8) | (script[i + 3]! << 16) | (script[i + 4]! << 24))
    }
    if (j > script.length) throw new Error('脚本 push 超出边界')
    if (o > 0x60) n += 1
    if (o === OP_CHECKMULTISIG || o === OP_CHECKMULTISIGVERIFY) {
      n += last !== null ? last : 20
    }
    last = o >= 0x51 && o <= 0x60 ? o - 0x50 : null
    i = j
  }
  return n
}

const TAG_GROUPS = 'ABCD'
const TAG_JOINS: Record<string, readonly number[]> = {
  '2': [OP_2DUP, OP_SUB, OP_ABS],
  '3': [OP_3DUP, OP_SUB, OP_ADD],
  '4': [OP_3DUP, OP_SUB, OP_SUB],
}

type TagEvent = { type: 'tag' | 'lookup' | 'free'; group: number; copy: number; above: number; position: number }

// Match upstream events(): groups push their witness indices, then each lookup takes the top index.
export function tagSchedule(schedule: string, joins: string) {
  const groups = Array.from(schedule).filter((op) => TAG_GROUPS.includes(op)).join('')
  if (schedule.length > 14 || !groups || groups !== TAG_GROUPS.slice(0, groups.length) ||
      !/^[234]{1,4}$/.test(joins) || joins.length !== groups.length) {
    throw new Error('金库 Tags 调度或组合方式无效。')
  }
  const positions = Array.from(joins, (kind) => Array<number>(kind === '2' ? 2 : 3).fill(-1))
  const stack: { group: number; copy: number }[] = []
  const events: TagEvent[] = []
  let count = 0
  for (const op of schedule) {
    const group = TAG_GROUPS.indexOf(op)
    if (group >= 0) {
      for (let copy = 0; copy < positions[group]!.length; copy++) stack.push({ group, copy })
      events.push({ type: 'tag', group, copy: -1, above: stack.length, position: -1 })
    } else if (op === 'l') {
      const entry = stack.pop()
      if (!entry) throw new Error('金库 Tags 调度找不到当前承诺组。')
      positions[entry.group]![entry.copy] = count
      events.push({ type: 'lookup', ...entry, above: stack.length, position: count++ })
    } else if (op === 'f') {
      events.push({ type: 'free', group: -1, copy: -1, above: stack.length, position: count++ })
    } else {
      throw new Error('金库 Tags 调度包含未知操作。')
    }
  }
  if (stack.length || count > 10) throw new Error('金库 Tags 调度与位置数量不匹配。')
  return { events, positions, count }
}

function appendGates(chunks: Uint8Array[], pub: Uint8Array, limits: readonly number[]) {
  for (const limit of limits) {
    chunks.push(Uint8Array.of(OP_OVER), pushNum(3), Uint8Array.of(OP_PICK, OP_CHECKSIGVERIFY))
    chunks.push(
      pushNum(3),
      Uint8Array.of(OP_PICK, OP_SIZE),
      pushNum(limit),
      Uint8Array.of(OP_EQUALVERIFY, OP_OVER, OP_CHECKSIGVERIFY),
    )
    chunks.push(Uint8Array.of(OP_CODESEPARATOR, OP_CHECKSIGVERIFY, OP_CHECKSIGVERIFY))
  }
  chunks.push(pushData(pub), Uint8Array.of(OP_CHECKSIG))
}

export function buildP2wshTagsScript(
  coms: Uint8Array[],
  pub: Uint8Array,
  limits: readonly number[],
  schedule: string,
  joins: string,
): Uint8Array {
  const { events, positions, count } = tagSchedule(schedule, joins)
  if (count !== limits.length || coms.length < count + joins.length) throw new Error('金库 Tags 调度与金库参数不匹配。')
  const below = positions.map((_, group) => `tag:${group}`)
  for (let i = count - 1; i >= 0; i--) below.push(`T:${i}`, `A:${i}`, `H:${i}`, `B:${i}`, `idx:${i}`)
  let pool = coms.length
  let top = 0
  const depth = (label: string) => top + pool + below.length - 1 - below.indexOf(label)
  const chunks = coms.slice().reverse().map(pushData)
  const roll = (label: string) => {
    chunks.push(pushNum(depth(label)), Uint8Array.of(OP_ROLL))
    below.splice(below.indexOf(label), 1)
  }
  for (const event of events) {
    if (event.type === 'tag') {
      for (const pos of positions[event.group]!) {
        roll(`idx:${pos}`)
        top++
      }
      chunks.push(Uint8Array.from(TAG_JOINS[joins[event.group]!]!), Uint8Array.of(OP_ROLL))
      top++
      pool--
      roll(`tag:${event.group}`)
      chunks.push(Uint8Array.of(OP_RIPEMD160, OP_EQUALVERIFY))
    } else {
      if (event.type === 'free') {
        roll(`idx:${event.position}`)
        top++
      }
      chunks.push(Uint8Array.of(OP_ROLL))
      pool--
      chunks.push(pushNum(depth(`H:${event.position}`)), Uint8Array.of(OP_PICK, OP_HASH160, OP_EQUALVERIFY))
    }
    top--
  }
  for (let i = 0; i < Math.floor(pool / 2); i++) chunks.push(Uint8Array.of(OP_2DROP))
  if (pool % 2 === 1) chunks.push(Uint8Array.of(OP_DROP))
  appendGates(chunks, pub, limits)
  return concatAll(chunks)
}

export function buildP2wshPinsScript(
  coms: Uint8Array[],
  pub: Uint8Array,
  limits: readonly number[],
  k: number,
): Uint8Array {
  const n = coms.length
  const h = limits.length
  const below: string[] = []
  for (let i = h - 1; i >= 0; i--) {
    if (i < k) below.push(`tag:${i}`)
    below.push(`T:${i}`, `A:${i}`, `H:${i}`, `B:${i}`, `idx:${i}`)
  }
  let pool = n
  let top = 0
  const depth = (label: string) => {
    const idx = below.indexOf(label)
    if (idx < 0) throw new Error(`missing stack label ${label}`)
    return top + pool + below.length - 1 - idx
  }
  const removeLabel = (label: string) => {
    const idx = below.indexOf(label)
    if (idx < 0) throw new Error(`missing stack label ${label}`)
    below.splice(idx, 1)
  }

  const chunks: Uint8Array[] = []
  for (let j = n; j >= 1; j--) {
    chunks.push(pushData(coms[j - 1]!))
  }
  for (let i = 0; i < h; i++) {
    if (i < k) {
      chunks.push(pushNum(depth(`idx:${i}`)), Uint8Array.of(OP_PICK))
    } else {
      chunks.push(pushNum(depth(`idx:${i}`)), Uint8Array.of(OP_ROLL))
      removeLabel(`idx:${i}`)
    }
    chunks.push(Uint8Array.of(OP_ROLL))
    pool -= 1
    top = 1
    chunks.push(pushNum(depth(`H:${i}`)), Uint8Array.of(OP_PICK, OP_HASH160, OP_EQUALVERIFY))
    top = 0
    if (i < k) {
      chunks.push(pushNum(depth(`idx:${i}`)), Uint8Array.of(OP_ROLL))
      removeLabel(`idx:${i}`)
      if (i > 0) chunks.push(pushNum(i), Uint8Array.of(OP_ADD))
      chunks.push(Uint8Array.of(OP_ROLL))
      pool -= 1
      top = 1
      chunks.push(pushNum(depth(`tag:${i}`)), Uint8Array.of(OP_ROLL, OP_RIPEMD160, OP_EQUALVERIFY))
      removeLabel(`tag:${i}`)
      top = 0
    }
  }
  for (let i = 0; i < Math.floor(pool / 2); i++) chunks.push(Uint8Array.of(OP_2DROP))
  if (pool % 2 === 1) chunks.push(Uint8Array.of(OP_DROP))
  appendGates(chunks, pub, limits)
  return concatAll(chunks)
}

function deriveAndValidateScript(
  scalars: bigint[],
  key: bigint,
  limits: readonly number[],
  layout: PinsLayout | TagsLayout,
): { script: Uint8Array; ops: number } {
  if (key <= 0n || key >= SECP256K1_N) throw new Error('金库普通私钥超出 secp256k1 范围。')
  const maxD = Math.max(...limits)
  const { L } = boundsForD(maxD)
  const halfN = (SECP256K1_N - 1n) / 2n
  for (const s of scalars) {
    if (s <= L || s > halfN) throw new Error('金库秘密标量超出合法区间。')
  }
  const coms = scalars.map((s) => hash160(encodeDerSig(PREDICATE_R, s)))
  if (new Set(coms.map((c) => hex.encode(c))).size !== coms.length) {
    throw new Error('金库承诺存在重复哈希。')
  }
  const signed = scalars.flatMap((s) => [s, SECP256K1_N - s]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (let i = 0; i < signed.length; i++) {
    const gap = i + 1 < signed.length ? signed[i + 1]! - signed[i]! : signed[0]! + SECP256K1_N - signed[signed.length - 1]!
    if (gap <= 2n * L) throw new Error('金库标量接受窗口存在重叠。')
  }
  const pub = pubECDSA(toFixed32Bytes(key), true)
  const script = 'joins' in layout
    ? buildP2wshTagsScript(coms, pub, limits, layout.schedule, layout.joins)
    : buildP2wshPinsScript(coms, pub, limits, layout.pins)
  const ops = countScriptOps(script)
  if (ops > MAX_OPS) throw new Error(`脚本操作数超过上限 (${ops} > ${MAX_OPS})。`)
  const scriptLimit = 'joins' in layout ? 3600 : MAX_SCRIPT
  if (script.length > scriptLimit) throw new Error(`脚本字节数超过上限 (${script.length} > ${scriptLimit})。`)
  return { script, ops }
}

export function matchLevel(limits: readonly number[], commitments: number, pins: number): PqsbPinsLevel | 0 {
  for (const spec of Object.values(PQSB_LEVELS)) {
    if (
      spec.commitments === commitments &&
      spec.pins === pins &&
      spec.limits.length === limits.length &&
      spec.limits.every((v, idx) => v === limits[idx])
    ) {
      return spec.level
    }
  }
  return 0
}

function matchesTagsLayout(spec: TagsLevelSpec, layout: TagsLayout, commitments: number, limits: readonly number[]) {
  return spec.commitments === commitments && spec.schedule === layout.schedule && spec.joins === layout.joins &&
    spec.limits.length === limits.length && spec.limits.every((limit, i) => limit === limits[i])
}

export function getVaultLevelSpec(vault: P2wshVaultJson): LevelSpec | undefined {
  return vault.lock === 'p2wsh-tags'
    ? Object.values(PQSB_TAGS_LEVELS).find((spec) => spec.cap === vault.cap && matchesTagsLayout(spec, vault, vault.scalars.length, vault.limits))
    : getPqsbLevelSpec(matchLevel(vault.limits, vault.scalars.length, vault.pins))
}

export function addressForScript(script: Uint8Array, network: PqsbNetwork): string {
  const btcNet = btcNetworkFor(network)
  const pay = p2wsh({ type: 'wsh', script }, btcNet)
  if (!pay.address) throw new Error('无法生成 P2WSH 地址。')
  return pay.address
}

function generateVault<T extends (PinsLayout & { lock: 'p2wsh-pins' }) | TagsLayout>(
  network: PqsbNetwork, spec: LevelEstimate, layout: T,
): VaultSummary<VaultJson & T> {
  const { limits, commitments: n } = spec
  const { L } = boundsForD(Math.max(...limits))
  const lo = L + 1n
  const hi = (SECP256K1_N - 1n) / 2n - L
  const width = (hi - lo + 1n) / BigInt(n)
  const spread = width - 2n * L - 1n
  if (spread < (1n << 200n)) {
    throw new Error('参数空间不足以保持标量间隔。')
  }
  const cells = Array.from({ length: n }, (_, i) => i)
  shuffleInPlace(cells)
  const scalars = cells.map((c) => lo + BigInt(c) * width + randomBelow(spread))
  const key = 1n + randomBelow(SECP256K1_N - 1n)
  const { script, ops } = deriveAndValidateScript(scalars, key, limits, layout)
  const vault = {
    ...layout,
    network,
    limits: [...limits],
    scalars: scalars.map(toFixed32Hex),
    key: toFixed32Hex(key),
    script: hex.encode(script),
    spent_by: null,
  }
  return describeVault(vault, script, ops, spec.level)
}

function describeVault<T extends VaultJson>(vault: T, script: Uint8Array, ops: number, level: PqsbLevel | 0): VaultSummary<T> {
  return {
    vault,
    address: addressForScript(script, vault.network),
    scriptHash: hex.encode(sha256(script)),
    scriptBytes: script.length,
    ops,
    level,
    spentBy: vault.spent_by,
  }
}

export function generatePqsbPinsVault(network: PqsbNetwork, level: PqsbLevel = 80): VaultSummary<P2wshPinsVaultJson> {
  const spec = PQSB_LEVELS[level as PqsbPinsLevel]
  if (!spec) throw new Error(`不支持的 PQSB Pins 安全档位：${level}`)
  return generateVault(network, spec, { lock: 'p2wsh-pins', pins: spec.pins })
}

export function generatePqsbTagsVault(network: PqsbNetwork, level: PqsbLevel = 80): VaultSummary<P2wshTagsVaultJson> {
  const spec = PQSB_TAGS_LEVELS[level]
  if (!spec) throw new Error(`不支持的 PQSB Tags 安全档位：${level}`)
  const { lock, schedule, joins, cap } = spec
  return generateVault(network, spec, { lock, schedule, joins, cap })
}

export function verifyVaultJson(raw: string | P2wshVaultJson, expectedNetwork?: PqsbNetwork): VaultSummary {
  let parsed: unknown
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('金库文件不是有效的 JSON。')
    }
  } else {
    parsed = raw
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('无效的金库文件结构。')
  const obj = parsed as Partial<VaultJson> & (
    (Partial<PinsLayout> & { lock: 'p2wsh-pins' }) | (Partial<TagsLayout> & { lock: 'p2wsh-tags' })
  )
  if (obj.lock !== 'p2wsh-pins' && obj.lock !== 'p2wsh-tags') throw new Error('该文件不是本站支持的 PQSB SegWit 金库文件。')
  if (obj.network !== 'main' && obj.network !== 'test' && obj.network !== 'regtest') {
    throw new Error(`金库文件包含未知网络：${String(obj.network)}`)
  }
  if (expectedNetwork && obj.network !== expectedNetwork) {
    const label = expectedNetwork === 'main' ? 'Bitcoin 主网' : expectedNetwork === 'test' ? 'Testnet4' : 'Regtest'
    throw new Error(`金库文件网络 (${obj.network}) 与当前选择的 ${label} 不一致。`)
  }
  if (
    !Array.isArray(obj.limits) ||
    !obj.limits.length ||
    !obj.limits.every((d) => Number.isInteger(d) && d >= 30 && d <= 73)
  ) {
    throw new Error('金库文件缺少有效的 limits 参数。')
  }
  if (
    !Array.isArray(obj.scalars) ||
    !obj.scalars.length ||
    !obj.scalars.every((s) => typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s))
  ) {
    throw new Error('金库文件缺少有效的 scalars 秘密标量列表。')
  }
  if (typeof obj.key !== 'string' || !/^[0-9a-f]{64}$/i.test(obj.key)) {
    throw new Error('金库文件缺少有效的 key 私钥。')
  }
  if (typeof obj.script !== 'string' || !/^[0-9a-f]+$/i.test(obj.script)) {
    throw new Error('金库文件缺少有效的 script 十六进制脚本。')
  }

  const { scalars: rawScalars, limits } = obj
  let layout: (PinsLayout & { lock: 'p2wsh-pins' }) | TagsLayout
  if (obj.lock === 'p2wsh-tags') {
    const { lock, schedule, joins, cap } = obj
    if (typeof schedule !== 'string' || typeof joins !== 'string') throw new Error('金库文件缺少有效的 Tags 调度或组合方式。')
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > 6) {
      throw new Error('金库文件缺少有效的 Tags 排列上限。')
    }
    const tagLayout = { lock, schedule, joins, cap }
    // The cap is a signing rule, not committed by the script. Never relax a published layout's cap.
    const preset = Object.values(PQSB_TAGS_LEVELS).find((spec) => matchesTagsLayout(spec, tagLayout, rawScalars.length, limits))
    if (preset && cap > preset.cap) throw new Error('金库 Tags 排列上限高于上游预设。')
    layout = tagLayout
  } else {
    if (!Number.isInteger(obj.pins) || obj.pins! < 0 || obj.pins! > obj.limits.length) {
      throw new Error('金库文件缺少有效的 pins 数量。')
    }
    layout = { lock: obj.lock, pins: obj.pins! }
  }
  const scalars = obj.scalars.map((s) => BigInt(`0x${s}`))
  const key = BigInt(`0x${obj.key}`)
  const { script, ops } = deriveAndValidateScript(scalars, key, obj.limits, layout)
  const derivedHex = hex.encode(script)
  if (derivedHex !== obj.script.toLowerCase()) {
    throw new Error('金库私钥推导出的脚本与文件中的 script 不匹配。')
  }
  const vault: P2wshVaultJson = {
    ...layout,
    network: obj.network,
    limits: [...obj.limits],
    scalars: obj.scalars.map((s) => s.toLowerCase()),
    key: obj.key.toLowerCase(),
    script: derivedHex,
    spent_by: typeof obj.spent_by === 'string' ? obj.spent_by : null,
    ...(typeof obj.spend_hex === 'string' ? { spend_hex: obj.spend_hex } : {}),
  }

  return describeVault(vault, script, ops, getVaultLevelSpec(vault)?.level ?? 0)
}
