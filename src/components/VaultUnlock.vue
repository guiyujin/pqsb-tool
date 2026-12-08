<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  assertVaultHasNoSpend,
  broadcastTxHex,
  explorerBase,
  fetchAddressUtxos,
  fetchRecommendedFees,
  fetchTxHex,
} from '../mempool-api'
import type { AddressUtxo } from '../mempool-api'
import { Address } from '@scure/btc-signer'
import { btcNetworkFor, pqsbSpendVsize, verifyVaultJson, withdrawalReserve } from '../pqsb-vault'
import type { VaultSummary } from '../pqsb-vault'
import { loadStoredVaults, mergeVaultSignature, saveStoredVault } from '../vault-storage'
import {
  createUnlockPlan,
  recoverSignedUnlock,
  validateSignedUnlock,
  validateUnlockFunding,
} from '../vault-unlock'
import type { UnlockPlan } from '../vault-unlock'
import type { BrowserSolverRequest, BrowserSolverResult } from '../browser-solver/worker'
import { estimateWait, formatHashRate } from '../browser-solver/progress'

const props = defineProps<{
  summary: VaultSummary
  utxo: AddressUtxo
  walletAddress?: string
}>()
const emit = defineEmits<{
  signed: [summary: VaultSummary]
  broadcasted: [txid: string]
}>()

const recipient = ref(props.walletAddress ?? '')
const baseSpendVsize = computed(() => pqsbSpendVsize(props.summary.vault))
const activeVsize = computed(() => {
  const addr = recipient.value.trim()
  if (addr && props.summary.vault.network !== 'regtest') {
    try {
      const decoded = Address(btcNetworkFor(props.summary.vault.network)).decode(addr)
      if (decoded.type === 'wpkh') return baseSpendVsize.value - 12
    } catch { /* Ignore partial address while typing */ }
  }
  return baseSpendVsize.value
})
const fee = ref<number | ''>(baseSpendVsize.value)
const recommendedRate = ref<number | null>(null)
const spend = ref<ReturnType<typeof validateSignedUnlock>>()
const prepared = ref<{ plan: UnlockPlan; funding: string }>()
const error = ref('')
const busy = ref(false)
const copied = ref('')
const broadcastId = ref('')
const solving = ref(false)
const browserProgress = ref<{ attempts: number; rate: number }>()
const securePage = window.isSecureContext
const signingSite = 'https://pqsbtool.codecat.fun/'
const signerHint = computed(() => {
  if (!props.summary.vault.limits.length) return '该金库缺少有效的签名段参数。'
  if (!navigator.gpu || !navigator.locks) return '请使用启用了 WebGPU 的桌面 Chrome 或 Edge。'
  return ''
})
const stopBrowser = ref<() => void>()
let signingRequest: AbortController | undefined

function cancelBrowserSolve() {
  signingRequest?.abort()
  stopBrowser.value?.()
}

onBeforeUnmount(cancelBrowserSolve)

const digits = (value: number) => value.toLocaleString('en-US')
const received = computed(() => (typeof fee.value === 'number' ? props.utxo.value - fee.value : null))
const feeRateDisplay = computed(() =>
  typeof fee.value === 'number' && fee.value > 0 ? (fee.value / activeVsize.value).toFixed(2) : null,
)
const minLowFee = computed(() => Math.max(1, Math.ceil(activeVsize.value * 0.1)))
const feeBelowFloor = computed(() => typeof fee.value !== 'number' || !Number.isSafeInteger(fee.value) || fee.value < minLowFee.value)
const feeBelowOneSatPerVb = computed(() => !feeBelowFloor.value && typeof fee.value === 'number' && fee.value < activeVsize.value)
const maxAffordableFee = computed(() => Math.max(0, props.utxo.value - withdrawalReserve))
const hasSigned = computed(() => !!(props.summary.spentBy || props.summary.vault.spend_hex))
const hasSpentMarkerWithoutHex = computed(() => !!props.summary.spentBy && !props.summary.vault.spend_hex)

const unlockStep = computed(() => {
  if (broadcastId.value) return 4
  if (spend.value) return 3
  if (prepared.value) return 2
  return 1
})

function currentVaultState(): VaultSummary {
  const cached = loadStoredVaults().find(({ address }) => address === props.summary.address)?.vault
  const vault = mergeVaultSignature(props.summary.address, props.summary.vault, cached)
  return { ...props.summary, vault, spentBy: vault.spent_by }
}

watch(
  () => props.walletAddress,
  (next) => {
    if (next && !recipient.value && !prepared.value && !hasSigned.value) {
      recipient.value = next
    }
  },
)

function updateRecoverFields(summary: VaultSummary) {
  if (!summary.vault.spend_hex) return
  const { plan } = recoverSignedUnlock(summary, props.utxo, summary.vault.spend_hex)
  recipient.value = plan.recipient
  fee.value = plan.fee
}

watch([() => props.summary.spentBy, () => props.summary.vault.spend_hex], ([marker, raw]) => {
  if (spend.value || (!marker && !raw)) return
  cancelBrowserSolve()
  prepared.value = undefined
  error.value = ''
  try { updateRecoverFields(props.summary) }
  catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法恢复已签名的交易。'
  }
})

onMounted(async () => {
  try {
    updateRecoverFields(currentVaultState())
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法恢复已签名的交易。'
  }
  if (props.summary.vault.network === 'main' || props.summary.vault.network === 'test') {
    try {
      const stats = await fetchRecommendedFees(props.summary.vault.network)
      recommendedRate.value = Math.max(1, Math.round(stats.halfHourFee))
    } catch {
      // Optional fee rate hint
    }
  }
})

async function assertUnspent(plan: UnlockPlan, signal: AbortSignal) {
  const outputs = await fetchAddressUtxos(plan.network, props.summary.address, signal)
  const [utxo] = outputs
  if (outputs.length !== 1 || !utxo || utxo.txid !== plan.txid || utxo.vout !== plan.vout || utxo.value !== plan.value) {
    throw new Error('该金库须恰好有一笔匹配的未花费余额。请刷新 UTXO 后检查。')
  }
  if (plan.network === 'main' && !utxo.status.confirmed) throw new Error('请等主网入库交易确认后再签名。')
}

async function fetchVerifiedFunding(network: 'main' | 'test', signal: AbortSignal) {
  const funding = await fetchTxHex(network, props.utxo.txid, signal)
  if (!funding) throw new Error('未找到入库交易原文。')
  return funding
}

async function prepareUnlock() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  copied.value = ''
  try {
    const summary = currentVaultState()
    const raw = summary.vault.spend_hex
    if (!raw && summary.spentBy) throw new Error('该金库已签名，请恢复原交易。')
    const recovered = raw ? recoverSignedUnlock(summary, props.utxo, raw) : undefined
    const plan = recovered?.plan ?? createUnlockPlan(summary, props.utxo, recipient.value, fee.value)
    const signal = AbortSignal.timeout(12_000)
    const [funding] = await Promise.all([
      fetchVerifiedFunding(plan.network, signal),
      assertUnspent(plan, signal),
    ])
    validateUnlockFunding(plan, funding)
    if (!recovered && hasSigned.value) return
    if (recovered) storeSpend(recovered.checked, summary.spentBy)
    recipient.value = plan.recipient
    fee.value = plan.fee
    prepared.value = { plan, funding }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '准备解锁失败。'
  } finally {
    busy.value = false
  }
}

async function withVaultLock(fn: () => Promise<void>) {
  await navigator.locks.request(`pqsb-sign-${props.summary.scriptHash}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('另一个页面正在为该金库求解。')
    await fn()
  })
}

function runBrowserSolver({ vault, plan, funding }: BrowserSolverRequest) {
  return new Promise<string | undefined>((resolve, reject) => {
    const worker = new Worker(new URL('../browser-solver/worker.ts', import.meta.url), { type: 'module' })
    function close() {
      worker.terminate()
      stopBrowser.value = undefined
    }
    stopBrowser.value = () => { close(); resolve(undefined) }
    worker.onmessage = ({ data }: MessageEvent<BrowserSolverResult>) => {
      if (data.type === 'progress') { browserProgress.value = data; return }
      close()
      if (data.type === 'signed') resolve(data.hex)
      else reject(new Error(data.message))
    }
    worker.onerror = () => { close(); reject(new Error('浏览器求解组件启动失败。')) }
    try {
      // Worker messages need plain values, including fields nested in Vue proxies.
      worker.postMessage({
        vault: { ...vault, limits: [...vault.limits], scalars: [...vault.scalars] },
        plan: { ...plan, tagPolicy: plan.tagPolicy && { ...plan.tagPolicy } },
        funding,
      })
    } catch (error) { close(); reject(error) }
  })
}

async function signInBrowser() {
  const draft = prepared.value
  if (!draft || busy.value || !securePage || signerHint.value) return
  const { plan, funding } = draft
  busy.value = true
  solving.value = true
  browserProgress.value = undefined
  error.value = ''
  const request = new AbortController()
  signingRequest = request
  try {
    await withVaultLock(async () => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
      await Promise.all([
        assertUnspent(plan, signal),
        assertVaultHasNoSpend(plan.network, props.summary.address, signal),
      ])
      request.signal.throwIfAborted()
      const summary = currentVaultState()
      if (summary.spentBy || summary.vault.spend_hex) throw new Error('该金库已签名，请恢复原交易。')
      const raw = await runBrowserSolver({ vault: summary.vault, plan, funding })
      if (raw) storeSpend(validateSignedUnlock(plan, raw))
    })
  } catch (cause) {
    if (!request.signal.aborted) error.value = cause instanceof Error ? cause.message : '浏览器签名失败。'
  } finally {
    signingRequest = undefined
    solving.value = false
    busy.value = false
  }
}

async function importRecoverSpend(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (file.size > 500_000) throw new Error('签名文件过大。')
    const summary = currentVaultState()
    const network = summary.vault.network
    if (network === 'regtest') throw new Error('请选择主网或 Testnet4 金库。')
    const text = (await file.text()).trim()
    let rawHex = text
    let marker = summary.spentBy
    if (text.startsWith('{')) {
      const signed = verifyVaultJson(text, network)
      if (signed.address !== props.summary.address || !signed.spentBy || !signed.vault.spend_hex) {
        throw new Error('请导入包含本次已签名交易 (spend_hex) 的金库 JSON，或直接导入 .spend.hex 文件。')
      }
      rawHex = signed.vault.spend_hex
      marker = signed.spentBy
    }
    const { plan, checked } = recoverSignedUnlock(summary, props.utxo, rawHex)
    const signal = AbortSignal.timeout(12_000)
    const [funding] = await Promise.all([
      fetchVerifiedFunding(plan.network, signal),
      assertUnspent(plan, signal),
    ])
    validateUnlockFunding(plan, funding)
    prepared.value = { plan, funding }
    recipient.value = plan.recipient
    fee.value = plan.fee
    storeSpend(checked, marker)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法恢复或校验已签名交易。'
  } finally {
    busy.value = false
  }
}

function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function downloadCurrentVault() {
  if (!prepared.value) return
  try {
    download(prepared.value.plan.lockFilename, JSON.stringify(currentVaultState().vault, null, 2))
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法导出金库。'
  }
}

async function copyText(key: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = key
    setTimeout(() => {
      if (copied.value === key) copied.value = ''
    }, 1600)
  } catch {
    error.value = '浏览器未开放剪贴板；请选中内容手动复制。'
  }
}

function storeSpend(checked: ReturnType<typeof validateSignedUnlock>, marker?: string | null) {
  if (marker && marker.toLowerCase() !== checked.id) throw new Error('lock.json 的花费记录与签名交易不匹配。')
  const summary = currentVaultState()
  if ((summary.spentBy && summary.spentBy.toLowerCase() !== checked.id) || (summary.vault.spend_hex && summary.vault.spend_hex.trim().toLowerCase() !== checked.hex)) {
    throw new Error('该金库已有一次签名，请使用此前生成的同一笔交易。')
  }
  const entry = loadStoredVaults().find(({ address }) => address === summary.address)
  if (!entry) throw new Error('请先保留该金库记录后再恢复已签名交易。')
  const vault = { ...summary.vault, spent_by: checked.id, spend_hex: checked.hex }
  saveStoredVault({ ...entry, vault })
  spend.value = checked
  emit('signed', { ...summary, vault, spentBy: checked.id })
}

async function sendUnlock() {
  const plan = prepared.value?.plan
  const tx = spend.value
  if (!plan || !tx || busy.value || broadcastId.value) return
  busy.value = true
  error.value = ''
  try {
    await broadcastTxHex(plan.network, tx)
    broadcastId.value = tx.id
    emit('broadcasted', tx.id)
  } catch (cause) {
    error.value = `${cause instanceof Error ? cause.message : '广播失败。'} 请保留并重试同一笔签名交易。`
  } finally {
    busy.value = false
  }
}

function applyFeeMultiplier(mult: number) {
  fee.value = Math.max(minLowFee.value, Math.ceil(activeVsize.value * mult))
}
</script>

<template>
  <div class="unlock-panel">
    <div class="unlock-head">
      <div>
        <span class="kicker">UNLOCK WIZARD · 3 STEPS</span>
        <h4>解锁并转回普通钱包</h4>
      </div>
      <div class="unlock-steps-pill">
        <span :class="{ active: unlockStep === 1, done: unlockStep > 1 }">1. 设定目标</span>
        <span>→</span>
        <span :class="{ active: unlockStep === 2, done: unlockStep > 2 }">2. 本地签名</span>
        <span>→</span>
        <span :class="{ active: unlockStep === 3, done: unlockStep > 3 }">3. 核验广播</span>
      </div>
    </div>

    <!-- Step 1: Configure destination & fee (or recover spent_by without hex) -->
    <template v-if="!prepared">
      <template v-if="hasSpentMarkerWithoutHex">
        <p class="alert warn" style="margin: 0 0 12px;">
          该金库已签出（<code>{{ summary.spentBy }}</code>），请导入原 <code>.spend.hex</code> 或已签名的 <code>lock.json</code> 恢复交易。
        </p>
        <label class="btn-outline accent upload-btn">
          {{ busy ? '正在校验入库与签名交易…' : '导入已签名文件 (.spend.hex / lock.json)' }}
          <input type="file" accept=".hex,.json,.txt" :disabled="busy" @change="importRecoverSpend" hidden />
        </label>
      </template>

      <template v-else>
        <div class="unlock-form-stack">
          <div class="unlock-field">
            <div class="unlock-label-row">
              <label for="unlock-recipient">接收地址（{{ summary.vault.network === 'main' ? 'Bitcoin 主网' : 'Testnet4' }}）</label>
              <button
                v-if="walletAddress && !hasSigned && recipient !== walletAddress"
                type="button"
                class="text-link"
                @click="recipient = walletAddress"
              >
                填入当前钱包地址
              </button>
            </div>
            <input
              id="unlock-recipient"
              v-model.trim="recipient"
              type="text"
              class="mono"
              :placeholder="summary.vault.network === 'main' ? '输入 bc1p… 或 bc1q… 收款地址' : '输入 tb1p… 或 tb1q… 收款地址'"
              spellcheck="false"
              :disabled="busy || hasSigned"
            />
          </div>

          <div class="unlock-field">
            <div class="unlock-label-row">
              <label for="unlock-fee">解锁矿工费（sat）</label>
              <span class="muted-inline mono">约 {{ digits(activeVsize) }} vB</span>
            </div>
            <div class="unlock-fee-bar">
              <div class="unit-input">
                <input
                  id="unlock-fee"
                  v-model.number="fee"
                  type="number"
                  :min="minLowFee"
                  :max="maxAffordableFee"
                  step="1"
                  :disabled="busy || hasSigned"
                />
                <span>sat</span>
              </div>
              <span v-if="feeRateDisplay" class="badge" :class="feeBelowFloor ? 'warn' : feeBelowOneSatPerVb ? 'warn' : 'ok'">
                ≈ {{ feeRateDisplay }} sat/vB
              </span>
              <div v-if="!hasSigned" class="pill-row">
                <button
                  type="button"
                  class="choice-pill sm"
                  :class="{ active: fee === Math.ceil(activeVsize * 0.5) }"
                  :disabled="Math.ceil(activeVsize * 0.5) > maxAffordableFee"
                  @click="applyFeeMultiplier(0.5)"
                >
                  0.5 sat/vB（{{ digits(Math.ceil(activeVsize * 0.5)) }} sat）
                </button>
                <button
                  type="button"
                  class="choice-pill sm"
                  :class="{ active: fee === activeVsize }"
                  :disabled="activeVsize > maxAffordableFee"
                  @click="applyFeeMultiplier(1)"
                >
                  1 sat/vB（{{ digits(activeVsize) }} sat）
                </button>
                <button
                  v-if="recommendedRate && recommendedRate > 1"
                  type="button"
                  class="choice-pill sm"
                  :class="{ active: fee === Math.ceil(activeVsize * recommendedRate) }"
                  :disabled="Math.ceil(activeVsize * recommendedRate) > maxAffordableFee"
                  @click="applyFeeMultiplier(recommendedRate)"
                >
                  推荐 {{ recommendedRate }} sat/vB（{{ digits(Math.ceil(activeVsize * recommendedRate)) }} sat）
                </button>
                <button
                  type="button"
                  class="choice-pill sm"
                  :class="{ active: fee === activeVsize * 2 }"
                  :disabled="activeVsize * 2 > maxAffordableFee"
                  @click="applyFeeMultiplier(2)"
                >
                  2 sat/vB（{{ digits(activeVsize * 2) }} sat）
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="withdrawal-estimate" style="margin-top: 14px;">
          <div>
            <span>矿工费 / 实时费率</span>
            <strong :class="feeBelowFloor || feeBelowOneSatPerVb ? 'text-warn' : ''">
              {{ typeof fee === 'number' && fee > 0 ? `${digits(fee)} sat · ${feeRateDisplay ?? '—'} sat/vB` : '—' }}
            </strong>
          </div>
          <div>
            <span>预估交易体积</span>
            <strong>~{{ digits(activeVsize) }} vB</strong>
          </div>
          <div>
            <span>预计到账钱包</span>
            <strong :class="received !== null && received >= withdrawalReserve ? 'text-ok' : 'text-warn'">
              {{ received === null ? '—' : received >= withdrawalReserve ? `${digits(received)} sat` : `${digits(received)} sat（不足 ${withdrawalReserve}）` }}
            </strong>
          </div>
        </div>

        <p v-if="!hasSigned && feeBelowFloor" class="field-hint warn-text">
          矿工费最低需 ≥ 0.1 sat/vB（本交易至少 {{ digits(minLowFee) }} sat）。
        </p>
        <p v-else-if="!hasSigned && feeBelowOneSatPerVb" class="alert warn" style="margin: 12px 0 0;">
          费率低于 1 sat/vB 时部分节点可能不予中继；由于 PQSB 仅能签名一次，求解前请确认费率。
        </p>
        <p v-else class="field-hint">
          矿工费从当前 UTXO 末尾扣除；若铭文并非位于 sat 0，请先核对偏移位置。
        </p>

        <div class="vault-row-actions" style="margin-top: 14px;">
          <button
            type="button"
            class="btn-outline accent"
            :disabled="busy || (!hasSigned && (received === null || received < withdrawalReserve || feeBelowFloor))"
            @click="prepareUnlock"
          >
            {{ busy ? '正在核对链上 UTXO 与入库原文…' : hasSigned ? '核验已有签名 →' : '1. 校验金库余额 →' }}
          </button>
        </div>
      </template>
    </template>

    <template v-else-if="prepared && !broadcastId">
      <template v-if="!spend">
        <template v-if="!securePage">
          <p class="muted-desc">在新页面导入当前金库，继续浏览器签名。</p>
          <div class="vault-row-actions" style="margin-bottom: 10px;">
            <a :href="signingSite" target="_blank" rel="noopener noreferrer" class="btn-primary sm">打开浏览器签名 ↗</a>
            <button type="button" class="btn-outline" @click="downloadCurrentVault">
              导出当前金库
            </button>
          </div>
        </template>
        <template v-else-if="!signerHint">
          <p class="muted-desc">签名在浏览器本地计算，请保持页面打开；完成后先核对金额再手动广播，并保存更新后的 <code>lock.json</code>。</p>
          <div v-if="solving" class="solve-status">
            <div role="status">
              <strong>浏览器正在求解…</strong>
              <p class="field-hint">
                {{ browserProgress ? `算力 ${formatHashRate(browserProgress.rate)} · 预计剩余约 ${estimateWait(browserProgress.rate, summary.level, summary.vault.lock)} · 已尝试 ${digits(browserProgress.attempts)} 次` : '正在启动 WebGPU…' }}
              </p>
            </div>
            <button type="button" class="btn-outline" @click="cancelBrowserSolve">停止求解</button>
          </div>
          <button v-else type="button" class="btn-primary sm solve-start" :disabled="busy" @click="signInBrowser">
            2. 在浏览器签名 →
          </button>
        </template>
        <p v-else class="muted-desc" style="margin-bottom: 10px;">{{ signerHint }}</p>
        <button v-if="!solving" type="button" class="btn-ghost" :disabled="busy" @click="prepared = undefined; error = ''">
          返回修改地址或费用
        </button>
      </template>

      <template v-else>
        <p class="muted-desc" style="margin-bottom: 10px;">
          <span class="badge ok" style="margin-right: 6px;">签名校验通过</span> 已核对输入来源、PQSB 见证脚本、收款地址和矿工费，可直接广播上链。
        </p>
        <dl class="kv-grid compact" style="margin-bottom: 12px;">
          <dt>解锁交易 ID</dt><dd class="mono">{{ spend.id }}</dd>
          <dt>接收地址</dt><dd class="mono">{{ prepared.plan.recipient }}</dd>
          <dt>到账金额</dt><dd class="mono">{{ digits(spend.received) }} sat</dd>
          <dt>矿工费 / 体积</dt><dd class="mono">{{ digits(spend.fee) }} sat · {{ spend.vsize }} vB ({{ (spend.fee / spend.vsize).toFixed(2) }} sat/vB)</dd>
        </dl>
        <div class="vault-row-actions">
          <button type="button" class="btn-primary sm" style="width: auto;" :disabled="busy" @click="sendUnlock">
            {{ busy ? '正在广播交易…' : '3. 确认并广播解锁交易 ↗' }}
          </button>
          <button type="button" class="btn-outline" @click="download(prepared.plan.lockFilename.replace('.json', '.spend.hex'), spend.hex)">
            下载签名交易 (.spend.hex)
          </button>
          <button type="button" class="btn-outline" @click="download(prepared.plan.lockFilename, JSON.stringify(currentVaultState().vault, null, 2))">
            下载更新后 lock.json
          </button>
        </div>
      </template>
    </template>

    <!-- Step 4: Broadcast Success -->
    <div v-if="broadcastId && prepared" class="alert ok" role="status">
      <div><strong>解锁交易已成功广播！</strong></div>
      <div class="mono" style="margin: 6px 0; overflow-wrap: anywhere;">{{ broadcastId }}</div>
      <div class="vault-row-actions">
        <a :href="explorerBase(prepared.plan.network) + '/tx/' + broadcastId" target="_blank" rel="noopener noreferrer" class="btn-outline">
          在 Mempool 查看确认状态 ↗
        </a>
        <button type="button" class="btn-ghost" @click="copyText('txid', broadcastId)">
          {{ copied === 'txid' ? '已复制 TXID ✓' : '复制 TXID' }}
        </button>
        <button type="button" class="btn-outline" @click="download(prepared.plan.lockFilename, JSON.stringify(currentVaultState().vault, null, 2))">
          备份最终 lock.json
        </button>
      </div>
    </div>

    <p v-if="error" class="alert error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.solve-start {
  width: auto;
  margin-right: 8px;
}

.solve-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.solve-status .field-hint {
  margin-top: 2px;
}

.solve-status button {
  flex: none;
}
</style>
