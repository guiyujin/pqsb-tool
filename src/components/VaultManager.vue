<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { explorerBase, fetchAddressTransactions, fetchAddressUtxos, fetchFundingTransaction } from '../mempool-api'
import type { AddressUtxo } from '../mempool-api'
import { buildUnlockCliHint, verifyVaultJson } from '../pqsb-vault'
import type { VaultSummary } from '../pqsb-vault'
import { readInscriptionPreview, readVaultPreview } from '../recent-blocks'
import type { FundingTransaction, InscriptionPreview } from '../recent-blocks'
import { loadStoredVaults, removeStoredVault, saveStoredVault } from '../vault-storage'
import type { StoredVaultEntry } from '../vault-storage'
import { useWalletStore } from '../wallet-store'
import InscriptionPreviewView from './InscriptionPreview.vue'

const { address: walletAddress } = useWalletStore()

const vaults = ref<StoredVaultEntry[]>([])
const vaultPreviews = ref<Record<string, InscriptionPreview | null | 'unavailable'>>({})
const inspected = ref<VaultSummary>()
const inspectLabel = ref('')
const utxos = ref<AddressUtxo[]>([])
const previews = ref<Record<string, InscriptionPreview | null | 'unavailable'>>({})
const loadingUtxo = ref(false)
const utxoError = ref('')
const importError = ref('')
const targetDest = ref('')
const spendFee = ref(2200)
const copiedCmd = ref(false)
let utxoQuery: AbortController | undefined

onMounted(() => {
  vaults.value = loadStoredVaults()
  if (walletAddress.value) targetDest.value = walletAddress.value
})
onBeforeUnmount(() => utxoQuery?.abort())

watch(vaults, async (entries, _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  const pending = entries.filter(({ address, network }) => network !== 'regtest' && vaultPreviews.value[address] === undefined)
  for (let i = 0; i < pending.length && !request.signal.aborted; i += 4) {
    await Promise.all(pending.slice(i, i + 4).map(async ({ address, network, revealTxid }) => {
      if (network === 'regtest') return
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
      try {
        let preview = null
        if (revealTxid && /^[a-f0-9]{64}$/.test(revealTxid)) {
          const reveal = await fetchFundingTransaction(network, revealTxid, signal)
          preview = readVaultPreview([reveal], address)
        }
        if (!preview) {
          preview = readVaultPreview(await fetchAddressTransactions(network, address, signal), address)
        }
        if (!request.signal.aborted) vaultPreviews.value[address] = preview
      } catch {
        if (!request.signal.aborted) vaultPreviews.value[address] = 'unavailable'
      }
    }))
  }
})

function clearUtxos() {
  utxoQuery?.abort()
  loadingUtxo.value = false
  utxos.value = []
  previews.value = {}
}

function refreshList() {
  vaults.value = loadStoredVaults()
}

function downloadVault(entry: Pick<StoredVaultEntry, 'address' | 'vault'>) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(entry.vault, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `pqsb-lock-${entry.address.slice(0, 10)}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function inspectEntry(entry: StoredVaultEntry) {
  importError.value = ''
  utxoError.value = ''
  clearUtxos()
  try {
    inspected.value = verifyVaultJson(entry.vault)
    inspectLabel.value = entry.label || `pqsb-lock-${entry.address.slice(0, 10)}.json`
    if (!targetDest.value && walletAddress.value) targetDest.value = walletAddress.value
    if (inspected.value.vault.network === 'main' || inspected.value.vault.network === 'test') {
      await queryUtxos(inspected.value.vault.network, inspected.value.address)
    }
  } catch (cause) {
    importError.value = cause instanceof Error ? cause.message : '金库校验失败。'
  }
}

async function queryUtxos(network: 'main' | 'test', addr: string) {
  clearUtxos()
  const request = new AbortController()
  utxoQuery = request
  loadingUtxo.value = true
  utxoError.value = ''
  let outputs: AddressUtxo[]
  try {
    outputs = await fetchAddressUtxos(network, addr, AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]))
    if (request.signal.aborted) return
    utxos.value = outputs
  } catch (cause) {
    if (!request.signal.aborted) utxoError.value = cause instanceof Error ? cause.message : '查询链上 UTXO 失败。'
    return
  } finally {
    if (!request.signal.aborted) loadingUtxo.value = false
  }

  const transactions = new Map<string, Promise<FundingTransaction>>()
  for (let i = 0; i < outputs.length && !request.signal.aborted; i += 4) {
    await Promise.all(outputs.slice(i, i + 4).map(async (utxo) => {
      const outpoint = `${utxo.txid}:${utxo.vout}`
      try {
        let transaction = transactions.get(utxo.txid)
        if (!transaction) {
          transaction = fetchFundingTransaction(network, utxo.txid, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]))
          transactions.set(utxo.txid, transaction)
        }
        const preview = readInscriptionPreview(await transaction, utxo.vout)
        if (!request.signal.aborted) previews.value[outpoint] = preview
      } catch {
        if (!request.signal.aborted) previews.value[outpoint] = 'unavailable'
      }
    }))
  }
}

async function onImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  importError.value = ''
  utxoError.value = ''
  clearUtxos()
  try {
    if (file.size > 500_000) throw new Error('金库文件过大。')
    const raw = await file.text()
    const summary = verifyVaultJson(raw)
    inspected.value = summary
    inspectLabel.value = file.name
    vaults.value = saveStoredVault({
      id: summary.address,
      address: summary.address,
      network: summary.vault.network,
      level: summary.level,
      createdAt: new Date().toISOString(),
      label: file.name,
      vault: summary.vault,
    })
    if (!targetDest.value && walletAddress.value) targetDest.value = walletAddress.value
    if (summary.vault.network === 'main' || summary.vault.network === 'test') {
      await queryUtxos(summary.vault.network, summary.address)
    }
  } catch (cause) {
    importError.value = cause instanceof Error ? cause.message : '导入金库文件失败。'
  }
}

function deleteEntry(addr: string) {
  vaults.value = removeStoredVault(addr)
  if (inspected.value?.address === addr) {
    inspected.value = undefined
    clearUtxos()
  }
}

function cliCommandFor(utxo: AddressUtxo): string {
  if (!inspected.value) return ''
  const filename = inspectLabel.value.endsWith('.json') ? inspectLabel.value : 'lock.json'
  const dest = targetDest.value.trim() || walletAddress.value || '<YOUR_BTC_ADDRESS>'
  return buildUnlockCliHint(filename, `${utxo.txid}:${utxo.vout}`, utxo.value, dest, spendFee.value)
}

async function copyText(text: string) {
  await navigator.clipboard.writeText(text)
  copiedCmd.value = true
  setTimeout(() => {
    copiedCmd.value = false
  }, 1600)
}
</script>

<template>
  <div class="vault-manager">
    <section class="card-panel">
      <div class="card-head">
        <div>
          <span class="kicker">VAULT INSPECTOR &amp; RECOVERY</span>
          <h2>PQSB 金库管理与解锁核验</h2>
        </div>
        <label class="btn-outline upload-btn">
          导入 lock.json 核验
          <input type="file" accept="application/json,.json" @change="onImportFile" hidden />
        </label>
      </div>
      <p class="muted-desc">
        支持读取本工作台、Ord Dropz 或官方 PQSB CLI 生成的 <code>p2wsh-pins</code> 金库文件。所有私钥仅保存在你的本地文件与浏览器存储中，永远不会上传至服务器。
      </p>
      <p v-if="importError" class="alert error">{{ importError }}</p>

      <div v-if="vaults.length" class="vault-list">
        <div
          v-for="entry in vaults"
          :key="entry.address"
          class="vault-row"
          :class="{ active: inspected?.address === entry.address }"
        >
          <div class="vault-row-main" @click="inspectEntry(entry)">
            <div class="vault-row-top">
              <span class="badge" :class="entry.network">{{ entry.network === 'main' ? 'MAINNET' : entry.network === 'test' ? 'TESTNET4' : 'REGTEST' }}</span>
              <span class="badge subtle">{{ entry.level ? `${entry.level}-bit` : '自定义档位' }}</span>
              <span class="vault-label">{{ entry.label || 'Quantum Vault' }}</span>
            </div>
            <div class="mono vault-addr">{{ entry.address }}</div>
            <div class="vault-meta">
              <span>创建于 {{ new Date(entry.createdAt).toLocaleString('zh-CN') }}</span>
              <span v-if="entry.inscriptionId" class="mono">铭文 {{ entry.inscriptionId }}</span>
            </div>
            <InscriptionPreviewView v-if="entry.network !== 'regtest'" :preview="vaultPreviews[entry.address]"
              empty-label="暂无铭文预览" />
          </div>
          <div class="vault-row-actions">
            <button type="button" class="btn-ghost" @click="inspectEntry(entry)">查询 UTXO</button>
            <button type="button" class="btn-ghost" @click="downloadVault(entry)">导出 JSON</button>
            <button type="button" class="btn-ghost danger" @click="deleteEntry(entry.address)">移除</button>
          </div>
        </div>
      </div>
      <div v-else class="empty-box">
        浏览器本地暂未缓存金库记录。你可以先在「Quantum 铭刻」生成新金库，或点击右上角导入已有的 <code>lock.json</code>。
      </div>
    </section>

    <section v-if="inspected" class="card-panel">
      <div class="card-head">
        <div>
          <span class="kicker">CRYPTOGRAPHIC VERIFICATION</span>
          <h3>金库密码学核验结果</h3>
        </div>
        <button type="button" class="btn-outline" @click="downloadVault({ address: inspected.address, vault: inspected.vault })">
          下载标准 lock.json
        </button>
      </div>

      <dl class="kv-grid">
        <dt>P2WSH 地址</dt>
        <dd class="mono">{{ inspected.address }}</dd>
        <dt>网络 / 档位</dt>
        <dd>{{ inspected.vault.network.toUpperCase() }} · {{ inspected.level ? `${inspected.level}-bit` : 'Custom' }} ({{ inspected.vault.scalars.length }} commitments, {{ inspected.vault.pins }} pins)</dd>
        <dt>脚本规模</dt>
        <dd class="mono">{{ inspected.scriptBytes }} bytes · {{ inspected.ops }} / 201 ops</dd>
        <dt>状态</dt>
        <dd>
          <span v-if="inspected.spentBy" class="text-warn">已签出花费：{{ inspected.spentBy }}</span>
          <span v-else class="text-ok">未标记花费（可用于单次解锁）</span>
        </dd>
      </dl>

      <div class="utxo-box">
        <div class="utxo-head">
          <h4>链上 UTXO 状态</h4>
          <button
            v-if="inspected.vault.network !== 'regtest'"
            type="button"
            class="btn-ghost"
            :disabled="loadingUtxo"
            @click="queryUtxos(inspected.vault.network as 'main' | 'test', inspected.address)"
          >
            {{ loadingUtxo ? '查询中…' : '刷新余额 ↻' }}
          </button>
        </div>

        <p v-if="utxoError" class="alert error">{{ utxoError }}</p>
        <p v-else-if="loadingUtxo" class="muted-desc">正在通过 mempool.space 查询金库 UTXO…</p>
        <p v-else-if="!utxos.length" class="muted-desc">该金库地址当前暂无未花费 UTXO（可能尚未付款或已解锁转出）。</p>
        <div v-else class="utxo-items">
          <div class="unlock-inputs">
            <label>
              接收解锁铭文的普通地址 (bc1p / bc1q)
              <input v-model.trim="targetDest" type="text" placeholder="bc1p… 或 bc1q…" spellcheck="false" />
            </label>
            <label>
              解锁矿工费 (sats · ~1,073 vB)
              <input v-model.number="spendFee" type="number" min="1100" max="500000" step="100" />
            </label>
          </div>
          <div v-for="u in utxos" :key="`${u.txid}:${u.vout}`" class="utxo-card">
            <div class="utxo-row">
              <span class="mono">{{ u.txid }}:{{ u.vout }}</span>
              <strong>{{ u.value.toLocaleString('en-US') }} sats</strong>
              <span class="badge" :class="u.status.confirmed ? 'ok' : 'warn'">
                {{ u.status.confirmed ? `已确认 #${u.status.block_height}` : '内存池待确认' }}
              </span>
              <a
                :href="`${explorerBase(inspected.vault.network as 'main' | 'test')}/tx/${u.txid}`"
                target="_blank"
                rel="noopener noreferrer"
              >
                Mempool ↗
              </a>
            </div>
            <InscriptionPreviewView :preview="previews[`${u.txid}:${u.vout}`]" />
            <div class="cli-block">
              <div class="cli-label">使用官方 EspressoSystems/PQSB CLI 本地解锁命令：</div>
              <pre><code>{{ cliCommandFor(u) }}</code></pre>
              <button type="button" class="btn-ghost" @click="copyText(cliCommandFor(u))">
                {{ copiedCmd ? '已复制命令 ✓' : '复制解锁命令' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
