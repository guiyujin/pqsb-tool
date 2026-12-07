import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { Script } from '@scure/btc-signer'
import { olderBlockPage, recentBlocks, readInscriptionPreview, readVaultPreview } from '../../src/recent-blocks.ts'

const encode = (text) => new TextEncoder().encode(text)
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
const hash = 'ab'.repeat(32)

function envelope(mime, content, pointer = []) {
  return [0, 'IF', encode('ord'), 1, encode(mime), ...pointer, 0, content, 'ENDIF']
}

function reveal(script) {
  return {
    vin: [{ prevout: { scriptpubkey_type: 'v1_p2tr', value: 6500 }, witness: [
      '11'.repeat(64), hex.encode(Script.encode(['CHECKSIG', ...script])), 'c0' + '22'.repeat(32),
    ] }],
    vout: [{ value: 3200 }, { value: 3200 }],
  }
}

test('preview follows the funded output when two inscriptions share a reveal', () => {
  const tx = reveal([
    ...envelope('text/plain;charset=utf-8', encode('量子铭刻\n第二行')),
    ...envelope('image/png', png, [2, Uint8Array.of(0x80, 0x0c)]),
  ])
  assert.deepEqual(readInscriptionPreview(tx, 0), { kind: 'text', text: '量子铭刻\n第二行' })
  assert.deepEqual(readInscriptionPreview(tx, 1), { kind: 'image', src: 'data:image/png;base64,iVBORw0KGgo=' })
})

test('a plain transfer has no preview, and HTML is displayed as text', () => {
  assert.equal(readInscriptionPreview(reveal([]), 0), null)
  assert.equal(readInscriptionPreview(reveal(envelope('image/png', png)), 1), null)
  assert.deepEqual(readInscriptionPreview(reveal(envelope('text/html', encode('<script>hello</script>'))), 0), {
    kind: 'text', text: '<script>hello</script>',
  })
})

test('the vault list skips other recipients and newer transactions without inscriptions', () => {
  const empty = reveal([])
  empty.vout[0].scriptpubkey_address = 'vault'
  const funded = reveal([
    ...envelope('text/plain', encode('另一个地址的内容')),
    ...envelope('text/plain', encode('这个金库的内容'), [2, Uint8Array.of(0x80, 0x0c)]),
  ])
  funded.vout[0].scriptpubkey_address = 'other'
  funded.vout[1].scriptpubkey_address = 'vault'
  assert.deepEqual(readVaultPreview([empty, funded], 'vault'), { kind: 'text', text: '这个金库的内容' })
  assert.equal(readVaultPreview([funded], 'missing'), null)
})

test('index groups only verified records, preserving empty blocks and pending entries', () => {
  const spend = { kind: 'spend', txid: hash, id: 'spend:0', value: 5000, height: 99, block_hash: hash, ok: true }
  const index = {
    chain: 'main',
    updated: 1,
    start_height: 92,
    recent_blocks: Array.from({ length: 7 }, (_, i) => [94 + i, hash]),
    entries: [spend, { ...spend, height: 100, ok: false }, { ...spend, height: 94 }],
    mempool: [{ ...spend, height: undefined }],
  }
  const result = recentBlocks(index)
  assert.deepEqual(result.blocks.map((block) => [block.height, block.entries.length]), [
    [100, 0], [99, 1], [98, 0], [97, 0], [96, 0], [95, 0],
  ])
  assert.equal(result.mempool.length, 1)
})

test('older pages start immediately below the displayed range and stop at the PQSB scan boundary', () => {
  const blocks = [[94, hash], [91, hash], [93, hash], [92, hash], [95, hash]]
  assert.deepEqual(olderBlockPage(blocks, 94, 92).map(([height]) => height), [94, 93, 92])
  assert.deepEqual(olderBlockPage([[94, hash], [92, hash]], 94, 92).map(([height]) => height), [94])
})
