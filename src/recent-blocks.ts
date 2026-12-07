import { base64, hex } from '@scure/base'
import { Script } from '@scure/btc-signer'
import type { ScriptType } from '@scure/btc-signer'

export interface PqsbIndexEntry {
  id: string
  txid: string
  kind: 'spend' | 'funding'
  n: number
  height?: number
  block_hash?: string
  level?: number
  value: number
  ok: boolean
  funding?: { txid: string; vout: number }
}

export interface PqsbIndex {
  chain: string
  updated: number
  start_height: number
  recent_blocks: BlockRef[]
  entries: PqsbIndexEntry[]
  mempool: PqsbIndexEntry[]
}

type BlockRef = [height: number, hash: string]

export function olderBlockPage(blocks: BlockRef[], start: number, floor: number) {
  const byHeight = new Map(blocks)
  const page: BlockRef[] = []
  for (let height = start; height >= floor && page.length < 10; height--) {
    const hash = byHeight.get(height)
    if (!hash || !/^[0-9a-f]{64}$/.test(hash)) break
    page.push([height, hash])
  }
  return page
}

export function recentBlocks(index: PqsbIndex) {
  if (index.chain !== 'main' || !Number.isFinite(index.updated) || !Number.isSafeInteger(index.start_height)) {
    throw new Error('索引格式异常')
  }
  const verified = new Map<string, PqsbIndexEntry[]>()
  for (const entry of index.entries) {
    if (!entry.ok || !entry.block_hash) continue
    const entries = verified.get(entry.block_hash) ?? []
    entries.push(entry)
    verified.set(entry.block_hash, entries)
  }
  const blockFor = ([height, hash]: BlockRef) => ({
    height, hash, entries: verified.get(hash)?.filter((entry) => entry.height === height) ?? [],
  })
  return {
    updated: index.updated,
    startHeight: index.start_height,
    recentHashes: index.recent_blocks,
    blockFor,
    blocks: [...index.recent_blocks].sort(([a], [b]) => b - a).slice(0, 6).map(blockFor),
    mempool: index.mempool.filter((entry) => entry.ok),
  }
}

export interface FundingTransaction {
  txid?: string
  vin: { prevout?: { value: number; scriptpubkey_type: string }; witness?: string[] }[]
  vout: { value: number; scriptpubkey_address?: string }[]
}

export type InscriptionPreview =
  | { kind: 'image'; src: string }
  | { kind: 'text'; text: string }
  | { kind: 'file'; mime: string }
  | { kind: 'delegate'; delegateId: string; inscriptionId?: string }

const utf8 = new TextDecoder()
const previewImages = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function tapScript(input: FundingTransaction['vin'][number]): ScriptType {
  const witness = input.witness ?? []
  if (input.prevout?.scriptpubkey_type !== 'v1_p2tr') return []
  const end = witness.length - (witness.at(-1)?.startsWith('50') ? 1 : 0)
  const control = witness[end - 1]
  const script = witness[end - 2]
  if (!control || !/^c[01]/i.test(control) || control.length < 66 || (control.length - 66) % 64) return []
  if (!script || script.length > 800_000) return []
  try {
    return Script.decode(hex.decode(script))
  } catch {
    return []
  }
}

function readEnvelope(script: ScriptType, start: number) {
  let mime = ''
  let pointer: bigint | undefined
  let delegateId: string | undefined
  let cursor = start
  let inline = true
  for (; cursor < script.length && script[cursor] !== 0 && script[cursor] !== 'ENDIF'; cursor += 2) {
    const tag = script[cursor]
    const value = script[cursor + 1]
    if (!(value instanceof Uint8Array)) return
    const number = tag instanceof Uint8Array && tag.length === 1 ? tag[0] : tag
    if (number === 1 && !mime) mime = utf8.decode(value).split(';')[0]?.trim().toLowerCase() ?? ''
    if (number === 2 && pointer === undefined) {
      pointer = 0n
      for (let i = Math.min(value.length, 8) - 1; i >= 0; i--) {
        pointer = (pointer << 8n) | BigInt(value[i]!)
      }
      if (value.subarray(8).some((byte) => byte !== 0)) pointer = undefined
    }
    if (number === 9) inline = false // Encoded content
    if (number === 11 && !delegateId && value.length >= 32 && value.length <= 36) {
      let index = 0
      for (let i = 32; i < value.length; i++) index += value[i]! * 256 ** (i - 32)
      delegateId = `${hex.encode(value.slice(0, 32).reverse())}i${index}`
    }
    if (typeof number === 'number' && number % 2 === 0 && number !== 2) return
  }
  if (script[cursor] === 0) cursor++
  else if (script[cursor] !== 'ENDIF') return
  const chunks: Uint8Array[] = []
  let size = 0
  for (; cursor < script.length && script[cursor] !== 'ENDIF'; cursor++) {
    const chunk = script[cursor]
    if (!(chunk instanceof Uint8Array)) return
    chunks.push(chunk)
    size += chunk.length
  }
  if (script[cursor] !== 'ENDIF') return
  return { mime, pointer, chunks, size, inline, delegateId, end: cursor }
}

export function readInscriptionPreview(tx: FundingTransaction, output: number): InscriptionPreview | null {
  const target = tx.vout[output]
  if (!target?.value) return null
  const first = tx.vout.slice(0, output).reduce((sum, out) => sum + out.value, 0)
  const total = tx.vout.reduce((sum, out) => sum + out.value, 0)
  let offset = 0
  let inscriptionIndex = 0
  for (const input of tx.vin) {
    if (!input.prevout) return null
    const script = tapScript(input)
    for (let i = 0; i < script.length - 2; i++) {
      const marker = script[i + 2]
      if (script[i] !== 0 || script[i + 1] !== 'IF' || !(marker instanceof Uint8Array) ||
          marker.length !== 3 || hex.encode(marker) !== '6f7264') continue
      const index = inscriptionIndex++
      const inscription = readEnvelope(script, i + 3)
      if (!inscription) continue
      i = inscription.end
      const { mime, pointer, chunks, size, inline, delegateId } = inscription
      const sat = pointer !== undefined && pointer < total ? Number(pointer) : offset
      if (sat < first || sat >= first + target.value) continue
      if (delegateId) {
        const inscriptionId = tx.txid && /^[a-f0-9]{64}$/.test(tx.txid) ? `${tx.txid}i${index}` : undefined
        return { kind: 'delegate', delegateId, inscriptionId }
      }
      if (!mime) continue

      const image = previewImages.has(mime)
      const text = mime.startsWith('text/') || mime === 'application/json'
      if (!inline || !size || size > 350_000 || (!image && !text)) return { kind: 'file', mime }
      const body = new Uint8Array(image ? size : Math.min(size, 1_024))
      let length = 0
      for (const chunk of chunks) {
        const part = chunk.subarray(0, body.length - length)
        body.set(part, length)
        length += part.length
        if (length === body.length) break
      }
      if (image) return { kind: 'image', src: `data:${mime};base64,${base64.encode(body)}` }
      const decoded = utf8.decode(body)
      return { kind: 'text', text: decoded.slice(0, 240) + (decoded.length > 240 ? '…' : '') }
    }
    offset += input.prevout.value
  }
  return null
}

export function readVaultPreview(transactions: FundingTransaction[], address: string): InscriptionPreview | null {
  for (const tx of transactions) {
    for (const [index, output] of tx.vout.entries()) {
      if (output.scriptpubkey_address !== address) continue
      const preview = readInscriptionPreview(tx, index)
      if (preview) return preview
    }
  }
  return null
}
