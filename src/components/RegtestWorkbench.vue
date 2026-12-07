<script setup lang="ts">
import { computed, ref } from 'vue'

interface Receipt {
  inscriptionId: string
  contentHash: string
  commitTxid: string
  revealTxid: string
  spendTxid: string
  vaultAddress: string
  lockedSatpoint: string
  releasedSatpoint: string
  revealHeight: number
  spendHeight: number
  sat: number
  lockedSats: number
  releasedSats: number
  inscriptionFeesSats: number
  spendFeeSats: number
  spendVsize: number
}

const limit = 100_000
const mode = ref<'text' | 'image'>('text')
const content = ref('')
const file = ref<File>()
const busy = ref(false)
const error = ref('')
const result = ref<Receipt>()
const textBytes = computed(() => new TextEncoder().encode(content.value).length)
const size = computed(() => (mode.value === 'text' ? textBytes.value : file.value?.size ?? 0))
const inscription = computed(() => (mode.value === 'text' ? new Blob([content.value], { type: 'text/plain' }) : file.value))

const stages = [
  ['01', '写入铭文', '用 Taproot commit / reveal 把内容绑定到一聪。'],
  ['02', '存入量子锁', '揭示交易直接把这枚聪送入新的 PQSB P2WSH 锁。'],
  ['03', '解锁并核验', '运行 PQSB 求解器，核对解锁前后聪编号和内容。'],
]

function changeMode(next: 'text' | 'image') {
  mode.value = next
  error.value = ''
}

function selectFile(event: Event) {
  const selected = (event.target as HTMLInputElement).files?.[0]
  error.value = ''
  file.value = undefined
  if (!selected) return
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(selected.type)) {
    error.value = '请选择 PNG、JPEG 或 WebP 图片。'
    return
  }
  file.value = selected
}

async function run() {
  if (busy.value || !size.value || size.value > limit) return
  const input = inscription.value
  if (!input) return
  result.value = undefined
  error.value = ''
  busy.value = true
  try {
    const response = await fetch('/api/inscribe', {
      method: 'POST',
      headers: { 'Content-Type': input.type },
      body: input,
    })
    const value = await response.json().catch(() => null)
    if (!response.ok || !value) throw new Error(value?.error || '请先按 README 启动本地 Regtest 服务 (python3 scripts/regtest/inscribe.py)。')
    result.value = value as Receipt
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '运行失败。'
  } finally {
    busy.value = false
  }
}

function download() {
  const url = URL.createObjectURL(new Blob([JSON.stringify(result.value, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'pqsb-regtest-receipt.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
</script>

<template>
  <div class="regtest-grid">
    <section class="card-panel">
      <div class="card-head">
        <div>
          <span class="kicker">LOCAL REGTEST SANDBOX</span>
          <h2>本地 Regtest 端到端闭环验证</h2>
        </div>
        <span class="badge subtle">64-bit · Bitcoin Core + ord</span>
      </div>
      <p class="muted-desc">
        需要本机配置 <code>PQSB_APP</code>、<code>bitcoind</code> 与 <code>ord</code> 并运行 <code>python3 scripts/regtest/inscribe.py</code>。每次运行自动起私有链完成铭刻、入锁与 PQSB 解锁全流程。
      </p>

      <form @submit.prevent="run" class="regtest-form">
        <div class="seg-tabs">
          <button type="button" :class="{ active: mode === 'text' }" :disabled="busy" @click="changeMode('text')">文本</button>
          <button type="button" :class="{ active: mode === 'image' }" :disabled="busy" @click="changeMode('image')">图片</button>
        </div>

        <div v-if="mode === 'text'">
          <label for="regtest-content">铭刻内容</label>
          <textarea
            id="regtest-content"
            v-model="content"
            placeholder="输入想写入本地测试链的内容…"
            :disabled="busy"
            spellcheck="false"
          ></textarea>
        </div>
        <div v-else>
          <label for="regtest-image">上传图片</label>
          <input id="regtest-image" type="file" accept="image/png,image/jpeg,image/webp" :disabled="busy" @change="selectFile" />
        </div>

        <div class="field-meta">
          <span :class="{ invalid: size > limit }">{{ size.toLocaleString('en-US') }} / 100,000 字节</span>
          <button v-if="mode === 'text'" class="text-link" type="button" :disabled="busy" @click="content = 'Hello, Quantum Inscriptions!'">
            填入示例
          </button>
          <span v-else>PNG / JPEG / WebP</span>
        </div>

        <div class="mini-stats">
          <div><span>测试档位</span><strong>64-bit</strong></div>
          <div><span>入锁金额</span><strong>10,000 sat</strong></div>
          <div><span>解锁费</span><strong>2,200 sat</strong></div>
        </div>

        <button class="btn-primary" :disabled="busy || !size || size > limit">
          {{ busy ? '正在运行私有测试链…' : '铭刻并验证解锁 ↗' }}
        </button>

        <p v-if="busy" class="alert info" role="status">正在启动本地节点、构建交易、求解 PQSB 签名并核对铭文…</p>
        <p v-if="error" class="alert error" role="alert">{{ error }}</p>
      </form>
    </section>

    <aside class="card-panel">
      <span class="kicker">TRANSACTION FLOW</span>
      <h3>一枚聪的验证路径</h3>
      <ol class="step-list">
        <li v-for="[n, title, detail] of stages" :key="n">
          <span class="step-num">{{ result ? '✓' : n }}</span>
          <div>
            <strong>{{ title }}</strong>
            <p>{{ detail }}</p>
          </div>
        </li>
      </ol>
      <div v-if="result" class="regtest-receipt">
        <div class="card-head">
          <h4>Regtest 回执已验证</h4>
          <button class="btn-ghost" type="button" @click="download">下载回执</button>
        </div>
        <dl class="kv-grid compact">
          <dt>铭文 ID</dt><dd class="mono">{{ result.inscriptionId }}</dd>
          <dt>聪明号</dt><dd class="mono">#{{ result.sat }}</dd>
          <dt>入锁 satpoint</dt><dd class="mono">{{ result.lockedSatpoint }}</dd>
          <dt>解锁 satpoint</dt><dd class="mono">{{ result.releasedSatpoint }}</dd>
          <dt>内容 SHA-256</dt><dd class="mono">{{ result.contentHash }}</dd>
        </dl>
      </div>
    </aside>
  </div>
</template>
