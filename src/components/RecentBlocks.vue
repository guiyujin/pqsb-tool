<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { explorerBase, fetchFundingTransaction } from '../mempool-api'
import { olderBlockPage, readInscriptionPreview, recentBlocks } from '../recent-blocks'
import type { FundingTransaction, InscriptionPreview, PqsbIndex, PqsbIndexEntry } from '../recent-blocks'
import InscriptionPreviewView from './InscriptionPreview.vue'

const officialExplorer = 'https://quantum.espressosys.com'
const bitcoinExplorer = explorerBase('main')
const index = ref<ReturnType<typeof recentBlocks>>()
const loading = ref(false)
const loadingOlder = ref(false)
const error = ref('')
const olderError = ref('')
const selectedKey = ref('')
const blockStrip = ref<HTMLElement | null>(null)
const mayScrollLeft = ref(false)
const mayScrollRight = ref(false)
const previews = ref<Record<string, InscriptionPreview | null | 'unavailable'>>({})
const controller = new AbortController()
const updatedAt = computed(() => index.value
  ? new Date(index.value.updated * 1_000).toLocaleString('zh-CN', { hour12: false })
  : '')
const sections = computed(() => index.value ? [
  { key: 'mempool', height: null, hash: '', entries: index.value.mempool },
  ...index.value.blocks.map((block) => ({ key: block.hash, ...block })),
] : [])
const selectedSection = computed(() => sections.value.find((section) => section.key === selectedKey.value))
const nextHeight = computed(() => {
  const oldest = index.value?.blocks.at(-1)
  return oldest && index.value && oldest.height > index.value.startHeight ? oldest.height - 1 : null
})
const formatAmount = new Intl.NumberFormat('en-US')

function funding(entry: PqsbIndexEntry) {
  return entry.kind === 'funding' ? { txid: entry.txid, vout: entry.n } : entry.funding
}

const fundingRequests = new Map<string, Promise<FundingTransaction>>()
function loadFunding(txid: string) {
  let request = fundingRequests.get(txid)
  if (!request) {
    request = fetchFundingTransaction('main', txid, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
      .catch((error) => {
        fundingRequests.delete(txid)
        throw error
      })
    fundingRequests.set(txid, request)
  }
  return request
}

async function loadPreview(entry: PqsbIndexEntry) {
  const previous = funding(entry)
  if (!previous || !/^[a-f0-9]{64}$/.test(previous.txid)) {
    previews.value[entry.id] = null
    return
  }
  try {
    previews.value[entry.id] = readInscriptionPreview(await loadFunding(previous.txid), previous.vout)
  } catch {
    if (!controller.signal.aborted) previews.value[entry.id] = 'unavailable'
  }
}

watch(() => selectedSection.value?.entries, async (entries) => {
  const missing = entries?.filter((entry) => previews.value[entry.id] === undefined) ?? []
  for (let i = 0; i < missing.length && !controller.signal.aborted; i += 4) {
    await Promise.all(missing.slice(i, i + 4).map(loadPreview))
  }
})

async function loadOlder() {
  const snapshot = index.value
  const height = nextHeight.value
  if (!snapshot || height === null || loadingOlder.value || loading.value) return
  loadingOlder.value = true
  olderError.value = ''
  try {
    let page = olderBlockPage(snapshot.recentHashes, height, snapshot.startHeight)
    if (!page.length) {
      const response = await fetch(`${bitcoinExplorer}/api/blocks/${height}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok) throw new Error('区块数据不可用')
      const blocks = await response.json() as { height: number; id: string }[]
      page = olderBlockPage(blocks.map(({ height, id }) => [height, id]), height, snapshot.startHeight)
    }
    if (!page.length) throw new Error('缺少连续的区块数据')
    snapshot.blocks.push(...page.map(snapshot.blockFor))
  } catch {
    if (!controller.signal.aborted) olderError.value = '更早区块加载失败，点击重试。'
  } finally {
    loadingOlder.value = false
  }
}

function loadOnScroll() {
  const strip = blockStrip.value
  syncScrollButtons()
  if (strip && !olderError.value && strip.scrollLeft > 0 &&
      strip.scrollWidth - strip.scrollLeft - strip.clientWidth < 120) void loadOlder()
}

function syncScrollButtons() {
  const strip = blockStrip.value
  mayScrollLeft.value = !!strip && strip.scrollLeft > 1
  mayScrollRight.value = !!strip && strip.scrollWidth - strip.scrollLeft - strip.clientWidth > 1
}

watch(blockStrip, (strip, _, onCleanup) => {
  if (!strip) return
  const observer = new ResizeObserver(syncScrollButtons)
  observer.observe(strip)
  onCleanup(() => observer.disconnect())
  syncScrollButtons()
}, { flush: 'post' })

watch(() => sections.value.length, syncScrollButtons, { flush: 'post' })

async function moveBlocks(direction: -1 | 1) {
  const strip = blockStrip.value
  if (!strip) return
  if (direction === 1 && !mayScrollRight.value) {
    await loadOlder()
    await nextTick()
  }
  strip.scrollBy({ left: direction * strip.clientWidth * 0.8, behavior: 'smooth' })
}

async function refresh() {
  loading.value = true
  error.value = ''
  olderError.value = ''
  try {
    const response = await fetch(`${officialExplorer}/index.json`, {
      cache: 'no-cache',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
    })
    if (!response.ok) throw new Error('索引不可用')
    const snapshot = recentBlocks(await response.json() as PqsbIndex)
    previews.value = {}
    index.value = snapshot
    if (!selectedSection.value) {
      selectedKey.value = (snapshot.blocks.find((block) => block.entries.length) ?? snapshot.blocks[0])?.hash ?? 'mempool'
    }
    if (blockStrip.value) blockStrip.value.scrollLeft = 0
  } catch {
    if (!controller.signal.aborted) error.value = '读取官方索引失败，请稍后刷新。'
  } finally {
    loading.value = false
  }
}

onMounted(refresh)
onBeforeUnmount(() => controller.abort())
</script>

<template>
  <section class="card-panel recent-blocks" aria-labelledby="recent-blocks-title">
    <div class="blocks-toolbar">
      <div>
        <h2 id="recent-blocks-title">最近区块</h2>
        <p class="blocks-source">
          <a :href="officialExplorer" target="_blank" rel="noopener noreferrer">Espresso PQSB 官方索引 ↗</a>
          <span v-if="updatedAt"> · 更新于 {{ updatedAt }}</span>
        </p>
      </div>
      <div class="blocks-actions">
        <template v-if="index">
          <button class="btn-outline" type="button" aria-label="查看较新区块" title="查看较新区块"
            :disabled="!mayScrollLeft" @click="moveBlocks(-1)">←</button>
          <button class="btn-outline" type="button" aria-label="查看更早区块" title="查看更早区块"
            :disabled="!mayScrollRight && (nextHeight === null || loading || loadingOlder)" @click="moveBlocks(1)">→</button>
        </template>
        <button class="btn-outline" type="button" :disabled="loading || loadingOlder" @click="refresh">
          {{ loading ? '加载中…' : '刷新' }}
        </button>
      </div>
    </div>

    <p v-if="error" class="blocks-error" role="status">{{ error }}</p>
    <p v-else-if="!index" class="blocks-source" role="status">正在读取主网区块…</p>

    <div v-if="index" ref="blockStrip" class="block-strip" role="group" tabindex="0"
      aria-label="选择区块或内存池，向右滑动加载更早区块" @scroll.passive="loadOnScroll">
      <button v-for="section in sections" :key="section.key" class="block-tile" type="button"
        :class="{ pending: section.height === null, populated: section.entries.length > 0 }"
        :aria-pressed="selectedKey === section.key" aria-controls="recent-block-details"
        @click="selectedKey = section.key">
        <span class="tile-label">{{ section.height === null ? '待确认' : '已确认' }}</span>
        <strong>{{ section.height === null ? '内存池' : `#${section.height}` }}</strong>
        <span class="tile-count">{{ section.entries.length }} 条 PQSB 记录</span>
      </button>
      <button v-if="nextHeight !== null" class="block-tile older-tile" type="button"
        :disabled="loading || loadingOlder" @click="loadOlder">
        {{ loadingOlder ? '加载中…' : olderError ? '重试 ↻' : '更早区块 →' }}
      </button>
    </div>
    <p v-if="olderError" class="blocks-error" role="status">{{ olderError }}</p>

    <section v-if="selectedSection" id="recent-block-details" class="block-group" aria-labelledby="selected-block-title">
      <h3 id="selected-block-title" class="block-title">
        <a v-if="selectedSection.height !== null" :href="`${bitcoinExplorer}/block/${selectedSection.hash}`"
          target="_blank" rel="noopener noreferrer">区块 #{{ selectedSection.height }} ↗</a>
        <span v-else>内存池</span>
        <span class="block-count">{{ selectedSection.entries.length }} 条记录</span>
      </h3>
      <p v-if="!selectedSection.entries.length" class="blocks-empty">
        {{ selectedSection.height === null ? '官方索引暂未列出待确认交易' : '未发现已验证的 PQSB 交易' }}
      </p>
      <div v-else class="block-entries">
        <article v-for="entry in selectedSection.entries" :key="entry.id" class="block-entry">
          <div class="entry-summary">
            <strong>{{ entry.kind === 'funding' ? '金库入库' : '金库解锁' }}</strong>
            <span>{{ formatAmount.format(entry.value) }} sat</span>
            <span v-if="entry.level" class="entry-level">{{ entry.level }}-bit</span>
          </div>
          <InscriptionPreviewView :preview="previews[entry.id]" inline-delegate />
          <div class="entry-links">
            <a :href="`${bitcoinExplorer}/tx/${entry.txid}`" target="_blank" rel="noopener noreferrer"
              :title="entry.txid">交易 {{ entry.txid.slice(0, 8) }}… ↗</a>
            <a v-if="entry.funding" :href="`${bitcoinExplorer}/tx/${entry.funding.txid}#vout=${entry.funding.vout}`"
              target="_blank" rel="noopener noreferrer">入库交易 ↗</a>
          </div>
        </article>
      </div>
    </section>
  </section>
</template>

<style scoped>
.blocks-toolbar, .block-title, .entry-summary, .entry-links {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.blocks-toolbar { justify-content: space-between; }
.blocks-actions { display: flex; align-items: center; gap: 6px; }
.blocks-toolbar h2 { margin: 0; font-size: 20px; }
.blocks-source, .blocks-empty { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.blocks-source a, .block-title a, .entry-links a { color: var(--accent); }
.blocks-error { color: var(--danger); }
.block-strip {
  position: relative;
  display: flex;
  gap: 10px;
  min-width: 0;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  margin-top: 16px;
  padding: 3px 3px 10px;
  scrollbar-width: thin;
}
.block-tile {
  position: relative;
  flex: 1 0 144px;
  min-height: 92px;
  display: grid;
  align-content: center;
  gap: 5px;
  padding: 9px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface-3);
  text-align: left;
}
.block-tile strong { font: 700 15px var(--mono); }
.tile-label, .tile-count { font-size: 11px; color: var(--muted); }
.block-tile.populated { background: var(--accent-dim); }
.block-tile:hover, .block-tile[aria-pressed="true"] { border-color: var(--accent); }
.block-tile[aria-pressed="true"] { box-shadow: inset 0 -3px var(--accent); }
.block-tile.pending { margin-right: 12px; border-style: dashed; }
.block-tile.pending::before {
  content: '';
  position: absolute;
  inset: 0 -12px 0 auto;
  border-left: 1px dashed var(--border-strong);
}
.block-tile.pending .tile-label { color: var(--warn); }
.block-tile.older-tile {
  border-style: dashed;
  color: var(--accent);
  font-size: 13px;
  text-align: center;
}
.block-group { border-top: 1px solid var(--border); margin-top: 6px; padding-top: 14px; }
.block-title { margin: 0 0 6px; font-size: 14px; }
.block-count { font-size: 12px; font-weight: 400; color: var(--muted); }
.block-entries { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr)); gap: 10px; }
.block-entry { min-width: 0; background: var(--surface-3); border: 1px solid var(--border); border-radius: 9px; padding: 12px; }
.entry-summary, .entry-links { font-size: 12px; }
.entry-summary > span { font-family: var(--mono); }
.entry-level { padding: 2px 6px; border-radius: 4px; background: var(--accent-dim); color: var(--accent); }
.entry-links { margin-top: 8px; overflow-wrap: anywhere; }
</style>
