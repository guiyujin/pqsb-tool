/// <reference types="@webgpu/types" />
import { IV, K, advanceRounds, shaSchedule } from './sha.ts'
import { prefixTableSize } from './transaction.ts'

const groupSize = 128
const capacity = 4096
export const batchSize = 2 ** 20
const maxBatchSize = 2 ** 23
const uint = (x: number) => `${x}u`

// Constant-index, rolling SHA-256 schedule keeps the 16 words in registers.
function roundsRange(
  startRound: number,
  options: { schedule?: Uint32Array; constWords?: Record<number, number>; headOnly?: boolean } = {},
) {
  const { schedule, constWords, headOnly } = options
  const lines: string[] = []
  for (let i = startRound; i < 64; i++) {
    const n = (offset: number) => `w${(i + offset) & 15}`
    const [a, b, c, d, e, f, g, h] = Array.from({ length: 8 }, (_, j) => `v${(j - i) & 7}`)
    const k = K[i]!
    const schedExpr = schedule || i < 16
      ? ''
      : `${n(0)} += ls1(${n(14)}) + ${n(9)} + ls0(${n(1)});`
    let kwExpr: string
    if (schedule) {
      kwExpr = uint((k + schedule[i]!) >>> 0)
    } else if (i < 16 && constWords && Object.hasOwn(constWords, i)) {
      kwExpr = uint((k + constWords[i]!) >>> 0)
    } else {
      kwExpr = `${uint(k)} + ${n(0)}`
    }
    const skipD = headOnly && i === 63
    lines.push(`
      ${schedExpr}
      let t${i} = ${h} + bs1(${e}) + ((${e} & ${f}) ^ (~${e} & ${g})) + ${kwExpr};
      ${h} = t${i} + bs0(${a}) + ((${a} & ${b}) ^ (${a} & ${c}) ^ (${b} & ${c}));
      ${skipD ? '' : `${d} += t${i};`}`)
  }
  return lines.join('\n')
}

const stateVars = IV.map((_, i) => `var v${i} = s[${i}];`).join(' ')
// advanceRounds returns a..h in order, whereas roundsRange rotates the registers each round.
const midStateVars = (offset: number, skip: number) =>
  IV.map((_, i) => `var v${i} = configs[${offset + ((i + skip) & 7)}];`).join(' ')
const addedState = (offset: number) => IV.map((_, i) => `configs[${offset + i}] + v${i}`).join(', ')

function blockWords(configOffset: number, byteOffset: number, firstBlockWord = 0) {
  const firstWord = Math.floor(byteOffset / 4)
  const bits = (byteOffset % 4) * 8
  return Array.from({ length: 16 }, (_, i) => {
    const word = firstBlockWord + i
    let source = `configs[${configOffset + i}]`
    if (word === firstWord) {
      source = bits === 0 ? 'swap' :
        `((${source} & ${uint((0xffffffff << (32 - bits)) >>> 0)}) | (swap >> ${uint(bits)}))`
    } else if (bits !== 0 && word === firstWord + 1) {
      source = `((${source} & ${uint(0xffffffff >>> bits)}) | (swap << ${uint(32 - bits)}))`
    }
    return `var w${i} = ${source};`
  }).join(' ')
}

function secondBlock(name: string, padding: Uint32Array | undefined, byteOffset: number, configOffset: number) {
  if (!padding) return ''
  const crossesBlock = byteOffset > 60
  return `
fn compressSecond${name}(s: array<u32, 8>, swap: u32) -> array<u32, 8> {
  ${stateVars}
  ${crossesBlock ? blockWords(configOffset, byteOffset, 16) : ''}
  ${roundsRange(0, crossesBlock ? {} : { schedule: shaSchedule(padding) })}
  return array<u32, 8>(${IV.map((_, i) => `s[${i}] + v${i}`).join(', ')});
}`
}

interface ShaderLayout {
  aByteOffset: number
  aPadding?: Uint32Array
  bByteOffset: number
  bPadding?: Uint32Array
  prefixShift: number
  tableBits: number
}

function buildShader(layout: ShaderLayout) {
  const aSkip = Math.floor(layout.aByteOffset / 4)
  const bSkip = Math.floor(layout.bByteOffset / 4)
  const aWords = blockWords(16, layout.aByteOffset)
  const bWords = blockWords(48, layout.bByteOffset)
  const tableShift = 32 - layout.tableBits
  const tableMask = (1 << layout.tableBits) - 1
  const keyExpr = layout.prefixShift === 0 ? '((raw >> 1u) + 1u)' : '(raw + 1u)'
  const secondConstWords: Record<number, number> = {
    8: 0x80000000, 9: 0, 10: 0, 11: 0, 12: 0, 13: 0, 14: 0, 15: 256,
  }

  return `
struct Hits {
  used: atomic<u32>,
  nonce: array<u32, ${capacity}>,
}
@group(0) @binding(0) var<storage, read> configs: array<u32>;
@group(0) @binding(1) var<storage, read> prefixes: array<u32>;
@group(0) @binding(2) var<storage, read_write> hits: Hits;
@group(0) @binding(3) var<storage, read> range: array<u32>;

fn rotr(x: u32, n: u32) -> u32 { return (x >> n) | (x << (32u - n)); }
fn ls0(x: u32) -> u32 { return rotr(x, 7u) ^ rotr(x, 18u) ^ (x >> 3u); }
fn ls1(x: u32) -> u32 { return rotr(x, 17u) ^ rotr(x, 19u) ^ (x >> 10u); }
fn bs0(x: u32) -> u32 { return rotr(x, 2u) ^ rotr(x, 13u) ^ rotr(x, 22u); }
fn bs1(x: u32) -> u32 { return rotr(x, 6u) ^ rotr(x, 11u) ^ rotr(x, 25u); }

fn compressA(swap: u32) -> array<u32, 8> {
  ${midStateVars(8, aSkip)}
  ${aWords}
  ${roundsRange(aSkip)}
  return array<u32, 8>(${addedState(0)});
}

fn compressB(swap: u32) -> array<u32, 8> {
  ${midStateVars(40, bSkip)}
  ${bWords}
  ${roundsRange(bSkip)}
  return array<u32, 8>(${addedState(32)});
}

${secondBlock('A', layout.aPadding, layout.aByteOffset, 64)}
${secondBlock('B', layout.bPadding, layout.bByteOffset, 80)}

fn secondHashHead(state: array<u32, 8>) -> u32 {
  ${IV.map((v, i) => `var v${i} = ${uint(v)};`).join(' ')}
  ${Array.from({ length: 8 }, (_, i) => `var w${i} = state[${i}];`).join(' ')}
  var w8 = 0x80000000u; var w9 = 0u; var w10 = 0u; var w11 = 0u;
  var w12 = 0u; var w13 = 0u; var w14 = 0u; var w15 = 256u;
  ${roundsRange(0, { constWords: secondConstWords, headOnly: true })}
  return ${uint(IV[0]!)} + v0;
}

@compute @workgroup_size(${groupSize})
fn search(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= range[1]) { return; }
  let nonce = range[0] + id.x;
  let swap = (nonce << 24u) | ((nonce & 0xff00u) << 8u) |
    ((nonce >> 8u) & 0xff00u) | (nonce >> 24u);
  let aState = ${layout.aPadding ? 'compressSecondA(compressA(swap), swap)' : 'compressA(swap)'};
  let bState = ${layout.bPadding ? 'compressSecondB(compressB(swap), swap)' : 'compressB(swap)'};
  let a = secondHashHead(aState);
  let b = secondHashHead(bState);
  let raw = (2u * (b - a)) >> ${layout.prefixShift}u;
  let key = ${keyExpr};
  var at = (key * 0x9e3779b1u) >> ${tableShift}u;
  while (prefixes[at] != 0u) {
    if (prefixes[at] == key) {
      let n = atomicAdd(&hits.used, 1u);
      if (n < ${capacity}u) { hits.nonce[n] = nonce; }
      return;
    }
    at = (at + 1u) & ${tableMask}u;
  }
}
`
}

export async function openGpu(gpu?: GPU) {
  const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' })
  if (!adapter || adapter.info.isFallbackAdapter) throw new Error('浏览器未找到可用的 WebGPU 显卡。')
  const device = await adapter.requestDevice()
  const dispatchLimit = Math.min(maxBatchSize, device.limits.maxComputeWorkgroupsPerDimension * groupSize)
  let lost = false
  void device.lost.then(() => { lost = true })
  try {
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    })
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] })
    const size = (capacity + 1) * 4
    const storage = (bytes: number, flags: GPUBufferUsageFlags = 0) => device.createBuffer({
      size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | flags,
    })
    const configs = storage(96 * 4)
    const prefixes = storage(prefixTableSize * 4)
    const slots = [0, 1].map(() => {
      const hits = storage(size, GPUBufferUsage.COPY_SRC)
      const range = storage(8)
      const readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const bind = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [configs, prefixes, hits, range].map((buffer, binding) => ({ binding, resource: { buffer } })),
      })
      return { hits, range, readback, bind }
    })
    const oneZero = new Uint32Array(1)
    const pipelines = new Map<string, Promise<GPUComputePipeline>>()
    let currentPipeline: Promise<GPUComputePipeline> | undefined
    let batchLimit = dispatchLimit

    function getPipeline(layout: ShaderLayout) {
      const padKey = (padding: Uint32Array | undefined, offset: number) =>
        offset > 60 ? 'dynamic' : padding?.join(',') ?? ''
      const key = `${layout.aByteOffset}:${padKey(layout.aPadding, layout.aByteOffset)}|${layout.bByteOffset}:${padKey(layout.bPadding, layout.bByteOffset)}|${layout.prefixShift}:${layout.tableBits}`
      let promise = pipelines.get(key)
      if (!promise) {
        const module = device.createShaderModule({ code: buildShader(layout) })
        promise = device.createComputePipelineAsync({
          layout: pipelineLayout,
          compute: { module, entryPoint: 'search' },
        })
        pipelines.set(key, promise)
      }
      return promise
    }

    function submitSlot(pipeline: GPUComputePipeline, slotIdx: number, first: number, count: number) {
      if (lost) throw new Error('浏览器已断开显卡，请重新打开页面后再试。')
      const slot = slots[slotIdx]!
      let validation: Promise<GPUError | null>
      device.pushErrorScope('validation')
      try {
        device.queue.writeBuffer(slot.range, 0, Uint32Array.of(first, count))
        device.queue.writeBuffer(slot.hits, 0, oneZero)
        const encoder = device.createCommandEncoder()
        const pass = encoder.beginComputePass()
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, slot.bind)
        pass.dispatchWorkgroups(Math.ceil(count / groupSize))
        pass.end()
        encoder.copyBufferToBuffer(slot.hits, 0, slot.readback, 0, size)
        device.queue.submit([encoder.finish()])
      } finally {
        validation = device.popErrorScope()
        // A prequeued batch may be abandoned on success, shutdown or an earlier error.
        // Keep the original rejection visible to readSlot when the batch is consumed.
        void validation.catch(() => {})
      }
      return validation
    }

    async function readSlot(slotIdx: number, validation: Promise<GPUError | null>): Promise<number[] | null> {
      const slot = slots[slotIdx]!
      const [, error] = await Promise.all([slot.readback.mapAsync(GPUMapMode.READ), validation])
      try {
        if (error) throw new Error(`WebGPU 批次计算失败：${error.message}`)
        const view = new Uint32Array(slot.readback.getMappedRange())
        const used = view[0]!
        return used <= capacity ? Array.from(view.subarray(1, 1 + used)) : null
      } finally {
        slot.readback.unmap()
      }
    }

    async function scanWithSlot(pipeline: GPUComputePipeline, slotIdx: number, first: number, count: number): Promise<number[]> {
      const result = await readSlot(slotIdx, submitSlot(pipeline, slotIdx, first, count))
      return result ?? scanHalves(pipeline, slotIdx, first, count)
    }

    async function scanHalves(pipeline: GPUComputePipeline, slotIdx: number, first: number, count: number) {
      const left = Math.floor(count / 2)
      return (await scanWithSlot(pipeline, slotIdx, first, left)).concat(
        await scanWithSlot(pipeline, slotIdx, first + left, count - left),
      )
    }

    async function scan(first: number, count: number): Promise<number[]> {
      const hits: number[] = []
      await scanRange(first, count, (batch) => {
        for (const nonce of batch) hits.push(nonce)
        return false
      })
      return hits
    }

    async function scanRange(
      start: number,
      count: number,
      onBatch: (hits: number[], batchCount: number) => Promise<boolean> | boolean,
    ): Promise<void> {
      if (!currentPipeline) throw new Error('WebGPU 求解器尚未配置。')
      const pipeline = await currentPipeline
      let offset = 0
      let curBatch = Math.min(batchSize, batchLimit)
      function enqueue(slotIdx: number) {
        if (offset >= count) return undefined
        const first = start + offset
        const n = Math.min(curBatch, count - offset)
        const startedAt = performance.now()
        const validation = submitSlot(pipeline, slotIdx, first, n)
        offset += n
        return { slotIdx, first, n, startedAt, validation }
      }

      let pending = enqueue(0)
      while (pending) {
        const next = enqueue(1 - pending.slotIdx)
        const result = await readSlot(pending.slotIdx, pending.validation)
        const elapsed = performance.now() - pending.startedAt
        if (result && elapsed < 25 && curBatch < batchLimit) {
          curBatch = Math.min(batchLimit, curBatch * 2)
        }
        const hits = result ?? (await scanHalves(pipeline, pending.slotIdx, pending.first, pending.n))
        const stop = await onBatch(hits, pending.n)
        if (stop) return
        pending = next
      }
    }

    return {
      configure(a: Uint32Array<ArrayBuffer>, b: Uint32Array<ArrayBuffer>, table: Uint32Array<ArrayBuffer>, prefixShift = 0) {
        const aByteOffset = a[40]!
        const aBlocks = a[41]!
        const bByteOffset = b[40]!
        const bBlocks = b[41]!
        const tableBits = Math.round(Math.log2(table.length))
        if (
          aBlocks < 1 || aBlocks > 2 || bBlocks < 1 || bBlocks > 2 ||
          aByteOffset > 63 || bByteOffset > 63 ||
          (aByteOffset > 60 && aBlocks === 1) || (bByteOffset > 60 && bBlocks === 1) ||
          tableBits < 1 || (1 << tableBits) !== table.length || table.length > prefixTableSize
        ) {
          throw new Error('WebGPU 求解器收到不支持的哈希布局。')
        }
        // Wide first-gate buckets produce many more hits. Keep the expected count
        // below the readback capacity so these batches do not routinely replay.
        const keys = table.reduce((count, key) => count + Number(key !== 0), 0)
        const keyspace = 2 ** (32 - (prefixShift || 1))
        const hitGroups = Math.floor(capacity * 0.75 * keyspace / Math.max(keys, 1) / groupSize)
        batchLimit = Math.min(dispatchLimit, Math.max(hitGroups, 1) * groupSize)
        const aSkip = Math.floor(aByteOffset / 4)
        const bSkip = Math.floor(bByteOffset / 4)
        const cfg = new Uint32Array(96)
        const aState = a.subarray(0, 8)
        const aBlock0 = a.subarray(8, 24)
        const bState = b.subarray(0, 8)
        const bBlock0 = b.subarray(8, 24)
        cfg.set(aState, 0)
        cfg.set(advanceRounds(aState, aBlock0, aSkip), 8)
        cfg.set(aBlock0, 16)
        cfg.set(bState, 32)
        cfg.set(advanceRounds(bState, bBlock0, bSkip), 40)
        cfg.set(bBlock0, 48)
        if (aByteOffset > 60) cfg.set(a.subarray(24, 40), 64)
        if (bByteOffset > 60) cfg.set(b.subarray(24, 40), 80)
        device.queue.writeBuffer(configs, 0, cfg)
        device.queue.writeBuffer(prefixes, 0, table)

        currentPipeline = getPipeline({
          aByteOffset,
          aPadding: aBlocks === 2 ? a.subarray(24, 40) : undefined,
          bByteOffset,
          bPadding: bBlocks === 2 ? b.subarray(24, 40) : undefined,
          prefixShift,
          tableBits,
        })
      },
      scan,
      scanRange,
      close: () => device.destroy(),
    }
  } catch (error) {
    device.destroy()
    throw error
  }
}
