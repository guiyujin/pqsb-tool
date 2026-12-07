export const IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]
export const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n))
export function shaSchedule(input: Uint32Array) {
  const w = new Uint32Array(64)
  w.set(input)
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15]!, y = w[i - 2]!
    w[i] = (rot(x, 7) ^ rot(x, 18) ^ (x >>> 3)) + (rot(y, 17) ^ rot(y, 19) ^ (y >>> 10)) + w[i - 7]! + w[i - 16]!
  }
  return w
}

export function advanceRounds(state: Uint32Array, block: Uint32Array, roundCount: number) {
  let [a, b, c, d, e, f, g, h] = Array.from(state) as [number, number, number, number, number, number, number, number]
  for (let i = 0; i < roundCount; i++) {
    const t = h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + block[i]!
    const u = (rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))
    ;[a, b, c, d, e, f, g, h] = [(t + u) >>> 0, a, b, c, (d + t) >>> 0, e, f, g]
  }
  return Uint32Array.of(a, b, c, d, e, f, g, h)
}

function compress(state: Uint32Array, input: Uint32Array) {
  const w = shaSchedule(input)
  let [a, b, c, d, e, f, g, h] = Array.from(state) as [number, number, number, number, number, number, number, number]
  for (let i = 0; i < 64; i++) {
    const t = h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!
    const u = (rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))
    ;[a, b, c, d, e, f, g, h] = [(t + u) >>> 0, a, b, c, (d + t) >>> 0, e, f, g]
  }
  return Uint32Array.of(a + state[0]!, b + state[1]!, c + state[2]!, d + state[3]!,
    e + state[4]!, f + state[5]!, g + state[6]!, h + state[7]!)
}

export function hashTemplate(preimage: Uint8Array) {
  const padded = new Uint8Array(Math.ceil((preimage.length + 9) / 64) * 64)
  padded.set(preimage)
  padded[preimage.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setBigUint64(padded.length - 8, BigInt(preimage.length) * 8n)
  const words = Uint32Array.from({ length: padded.length / 4 }, (_, i) => view.getUint32(i * 4))
  const offset = preimage.length - 8
  const cut = Math.floor(offset / 64) * 64
  let state = Uint32Array.from(IV)
  for (let i = 0; i < cut / 4; i += 16) state = compress(state, words.subarray(i, i + 16))
  const result = new Uint32Array(42)
  result.set(state)
  result.set(words.subarray(cut / 4), 8)
  result[40] = offset - cut
  result[41] = (padded.length - cut) / 64
  return result
}

export function templateDigest(template: Uint32Array, locktime: number) {
  const words = template.slice(8, 40)
  for (let i = 0; i < 4; i++) {
    const pos = template[40]! + i
    const shift = (3 - pos % 4) * 8
    const word = pos >>> 2
    words[word] = (words[word]! & ~(255 << shift)) | (((locktime >>> (i * 8)) & 255) << shift)
  }
  let state = template.slice(0, 8)
  for (let i = 0; i < template[41]!; i++) state = compress(state, words.subarray(16 * i, 16 * (i + 1)))
  const outer = new Uint32Array(16)
  outer.set(state)
  outer[8] = 0x80000000
  outer[15] = 256
  const result = new Uint8Array(32)
  const view = new DataView(result.buffer)
  compress(Uint32Array.from(IV), outer).forEach((word, i) => view.setUint32(i * 4, word))
  return result
}
