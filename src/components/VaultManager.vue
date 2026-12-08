<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { explorerBase, fetchAddressTransactions, fetchAddressUtxos, fetchFundingTransaction } from '../mempool-api'
import type { AddressUtxo } from '../mempool-api'
import { getVaultLevelSpec, verifyVaultJson } from '../pqsb-vault'
import type { VaultSummary } from '../pqsb-vault'
import { readInscriptionPreview, readVaultPreview } from '../recent-blocks'
import type { FundingTransaction, InscriptionPreview } from '../recent-blocks'
import { isVaultStorageChange, loadStoredVaults, mergeVaultSignature, removeStoredVault, saveStoredVault } from '../vault-storage'
import type { StoredVaultEntry } from '../vault-storage'
import { useWalletStore } from '../wallet-store'
import InscriptionPreviewView from './InscriptionPreview.vue'
import VaultUnlock from './VaultUnlock.vue'
import { VaultFundingUnavailable, verifyVaultSpendBackup } from '../vault-unlock'

const { address: walletAddress } = useWalletStore()

const vaults = ref<StoredVaultEntry[]>([])
const vaultPreviews = ref<Record<string, InscriptionPreview | null | 'unavailable'>>({})
const inspected = ref<VaultSummary>()
const inspectedEntry = ref<StoredVaultEntry>()
const utxos = ref<AddressUtxo[]>([])
const previews = ref<Record<string, InscriptionPreview | null | 'unavailable'>>({})
const loadingUtxo = ref(false)
const utxoError = ref('')
const importError = ref('')
const importNotice = ref('')
const signatureError = ref('')
const openUnlock = ref('')
const copiedKey = ref('')
const showCryptoDetails = ref(false)
let utxoQuery: AbortController | undefined
let utxoPreviewAddress: string | undefined

const inspectedSpec = computed(() => inspected.value && getVaultLevelSpec(inspected.value.vault))

onMounted(() => {
  window.addEventListener('storage', syncStoredSignature)
  vaults.value = loadStoredVaults()
  if (vaults.value.length > 0 && vaults.value[0]) {
    void inspectEntry(vaults.value[0])
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('storage', syncStoredSignature)
  utxoQuery?.abort()
})

async function readAddressPreview(network: 'main' | 'test', address: string, signal: AbortSignal, reveal?: Promise<FundingTransaction>) {
  if (reveal) {
    try {
      const preview = readVaultPreview([await reveal], address)
      if (preview) return preview
    } catch {
      signal.throwIfAborted()
    }
  }
  return readVaultPreview(await fetchAddressTransactions(network, address, signal), address)
}

watch([vaults, () => inspected.value?.address], async ([entries], _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  const pending = entries.filter(({ address, network }) =>
    network !== 'regtest' &&
    vaultPreviews.value[address] === undefined &&
    address !== utxoPreviewAddress,
  )
  for (let i = 0; i < pending.length && !request.signal.aborted; i += 4) {
    await Promise.all(
      pending.slice(i, i + 4).map(async ({ address, network, revealTxid }) => {
        if (network === 'regtest' || address === utxoPreviewAddress || vaultPreviews.value[address] !== undefined) return
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
        try {
          const reveal = revealTxid && /^[a-f0-9]{64}$/.test(revealTxid)
            ? fetchFundingTransaction(network, revealTxid, signal)
            : undefined
          const preview = await readAddressPreview(network, address, signal, reveal)
          if (!request.signal.aborted) vaultPreviews.value[address] = preview
        } catch {
          if (!request.signal.aborted) vaultPreviews.value[address] = 'unavailable'
        }
      }),
    )
  }
})

function clearUtxos() {
  utxoQuery?.abort()
  utxoPreviewAddress = undefined
  loadingUtxo.value = false
  utxos.value = []
  previews.value = {}
  openUnlock.value = ''
}

function refreshList() {
  vaults.value = loadStoredVaults()
  if (inspected.value) {
    inspectedEntry.value = vaults.value.find((item) => item.address === inspected.value?.address)
  }
}

function applyStoredSignature(summary: VaultSummary, cached?: StoredVaultEntry) {
  signatureError.value = ''
  try {
    const vault = mergeVaultSignature(summary.address, summary.vault, cached?.vault)
    inspected.value = { ...summary, vault, spentBy: vault.spent_by }
  } catch (cause) {
    inspected.value = summary
    signatureError.value = cause instanceof Error ? cause.message : '无法读取金库签名记录。'
  }
}

function syncStoredSignature(event: StorageEvent) {
  const summary = inspected.value
  if (event.storageArea !== localStorage || !isVaultStorageChange(event.key, summary?.address)) return
  refreshList()
  if (summary) applyStoredSignature(summary, inspectedEntry.value)
}

function downloadVault(entry: Pick<VaultSummary, 'scriptHash' | 'vault'>) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(entry.vault, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `pqsb-lock-${entry.scriptHash.slice(0, 16)}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function copyText(key: string, text: string) {
  await navigator.clipboard.writeText(text)
  copiedKey.value = key
  setTimeout(() => {
    if (copiedKey.value === key) copiedKey.value = ''
  }, 1500)
}

async function inspectEntry(entry: StoredVaultEntry) {
  importError.value = ''
  importNotice.value = ''
  utxoError.value = ''
  clearUtxos()
  try {
    const summary = verifyVaultJson(entry.vault)
    inspectedEntry.value = entry
    applyStoredSignature(summary)
    if (summary.vault.network === 'main' || summary.vault.network === 'test') {
      await queryUtxos(summary.vault.network, summary.address)
    }
  } catch (cause) {
    inspected.value = undefined
    inspectedEntry.value = undefined
    importError.value = cause instanceof Error ? cause.message : '金库校验失败。'
  }
}

async function queryUtxos(network: 'main' | 'test', addr: string) {
  clearUtxos()
  const request = new AbortController()
  utxoQuery = request
  utxoPreviewAddress = addr
  const revealTxid = inspectedEntry.value?.revealTxid
  loadingUtxo.value = true
  utxoError.value = ''
  let outputs: AddressUtxo[] = []
  try {
    outputs = await fetchAddressUtxos(network, addr, AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]))
    if (request.signal.aborted) return
    utxos.value = outputs
    if (outputs.length === 1 && outputs[0]) {
      openUnlock.value = `${outputs[0].txid}:${outputs[0].vout}`
    }
  } catch (cause) {
    if (!request.signal.aborted) utxoError.value = cause instanceof Error ? cause.message : '查询链上 UTXO 失败。'
  } finally {
    if (!request.signal.aborted) loadingUtxo.value = false
  }

  const transactions = new Map<string, Promise<FundingTransaction>>()
  for (let i = 0; i < outputs.length && !request.signal.aborted; i += 4) {
    await Promise.all(
      outputs.slice(i, i + 4).map(async (utxo) => {
        const outpoint = `${utxo.txid}:${utxo.vout}`
        try {
          let transaction = transactions.get(utxo.txid)
          if (!transaction) {
            transaction = fetchFundingTransaction(network, utxo.txid, AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]))
            transactions.set(utxo.txid, transaction)
          }
          const preview = readInscriptionPreview(await transaction, utxo.vout)
          if (!request.signal.aborted) {
            previews.value[outpoint] = preview
            if (preview && (!vaultPreviews.value[addr] || vaultPreviews.value[addr] === 'unavailable')) {
              vaultPreviews.value[addr] = preview
            }
          }
        } catch {
          if (!request.signal.aborted) previews.value[outpoint] = 'unavailable'
        }
      }),
    )
  }
  if (!request.signal.aborted && vaultPreviews.value[addr] === undefined) {
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
      const reveal = revealTxid && /^[a-f0-9]{64}$/.test(revealTxid)
        ? transactions.get(revealTxid) ?? fetchFundingTransaction(network, revealTxid, signal)
        : undefined
      const preview = await readAddressPreview(network, addr, signal, reveal)
      if (!request.signal.aborted) vaultPreviews.value[addr] = preview
    } catch {
      if (!request.signal.aborted) vaultPreviews.value[addr] = 'unavailable'
    }
  }
  if (utxoQuery === request) utxoPreviewAddress = undefined
}

async function onImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  importError.value = ''
  importNotice.value = ''
  utxoError.value = ''
  clearUtxos()
  try {
    if (file.size > 500_000) throw new Error('金库文件过大。')
    const raw = await file.text()
    let summary = verifyVaultJson(raw)
    let markerOnly = false
    if (summary.vault.spend_hex) {
      try {
        summary = await verifyVaultSpendBackup(summary, AbortSignal.timeout(12_000))
      } catch (cause) {
        const marker = summary.spentBy
        if (!(cause instanceof VaultFundingUnavailable) || !marker || !/^[0-9a-f]{64}$/i.test(marker)) throw cause
        // The marker protects against signing again. Keep unverified witness bytes out of storage.
        summary = { ...summary, vault: { ...summary.vault, spend_hex: undefined } }
        markerOnly = true
      }
    }
    vaults.value = saveStoredVault({
      id: summary.address,
      address: summary.address,
      network: summary.vault.network,
      level: summary.level,
      createdAt: new Date().toISOString(),
      label: file.name,
      vault: summary.vault,
    })
    const cached = vaults.value.find(({ address }) => address === summary.address)
    inspectedEntry.value = cached
    applyStoredSignature(summary, cached)
    if (markerOnly && !cached?.vault.spend_hex) {
      importNotice.value = '已恢复签出标记。请保留原备份，联网后重新导入以核验签名交易。'
    }
    if (summary.vault.network === 'main' || summary.vault.network === 'test') {
      await queryUtxos(summary.vault.network, summary.address)
    }
  } catch (cause) {
    importError.value = cause instanceof Error ? cause.message : '导入金库文件失败。'
  }
}

function deleteEntry(addr: string) {
  try { vaults.value = removeStoredVault(addr) }
  catch (cause) {
    importError.value = cause instanceof Error ? cause.message : '移除金库记录失败。'
    return
  }
  if (inspected.value?.address === addr) {
    inspected.value = undefined
    inspectedEntry.value = undefined
    clearUtxos()
    if (vaults.value.length > 0 && vaults.value[0]) {
      void inspectEntry(vaults.value[0])
    }
  }
}

function updateSignedVault(summary: VaultSummary) {
  if (inspected.value?.address === summary.address) inspected.value = summary
  refreshList()
}

function shortAddr(addr: string) {
  return `${addr.slice(0, 12)}…${addr.slice(-8)}`
}
</script>

<template>
  <div class="vault-workspace">
    <!-- Left Column: Vault List -->
    <section class="card-panel vault-sidebar">
      <div class="card-head">
        <div>
          <span class="kicker">LOCAL VAULTS</span>
          <h2>我的量子金库</h2>
        </div>
        <label class="btn-outline accent upload-btn">
          + 导入 lock.json
          <input type="file" accept="application/json,.json" @change="onImportFile" hidden />
        </label>
      </div>
      <p class="muted-desc">
        支持本工具、Ord Dropz 或 PQSB CLI 生成的 <code>p2wsh-pins</code> / <code>p2wsh-tags</code> 文件，密钥仅在本地核验。
      </p>
      <p v-if="importError" class="alert error" style="margin-bottom: 12px;">{{ importError }}</p>
      <p v-if="importNotice" class="alert warn" role="status">{{ importNotice }}</p>

      <div v-if="vaults.length" class="vault-list">
        <div
          v-for="entry in vaults"
          :key="entry.address"
          class="vault-card-item"
          :class="{ active: inspected?.address === entry.address }"
          @click="inspectEntry(entry)"
        >
          <InscriptionPreviewView
            v-if="entry.network !== 'regtest'"
            :preview="vaultPreviews[entry.address]"
            :delegate-link="entry.network === 'main'"
            empty-label="暂无铭文"
            size="sm"
          />
          <div class="vault-card-body">
            <div class="vault-row-top">
              <span class="badge" :class="entry.network">
                {{ entry.network === 'main' ? 'MAINNET' : entry.network === 'test' ? 'TESTNET4' : 'REGTEST' }}
              </span>
              <span class="badge subtle">{{ entry.level ? `${entry.level}-bit` : '自定义' }}</span>
              <span v-if="entry.vault.spent_by" class="badge warn">已签出</span>
            </div>
            <div class="vault-label">{{ entry.label || 'Quantum Vault' }}</div>
            <div class="mono vault-addr-short" :title="entry.address">{{ shortAddr(entry.address) }}</div>
            <div class="vault-meta">
              <span>{{ new Date(entry.createdAt).toLocaleString('zh-CN') }}</span>
            </div>
          </div>
        </div>
      </div>
      <div v-else class="empty-box">
        浏览器本地暂无金库记录。可在「量子铭刻」生成新金库，或点击右上角导入已有的 <code>lock.json</code>。
      </div>
    </section>

    <!-- Right Column: Selected Vault Detail, Preview & Unlock -->
    <section class="vault-detail-col">
      <div v-if="!inspected" class="card-panel empty-box">
        请从左侧选择一个金库，或导入 <code>lock.json</code> 查看链上余额、铭文预览并执行解锁。
      </div>

      <template v-else>
        <!-- Vault Summary & Details -->
        <div class="card-panel">
          <div class="card-head">
            <div>
              <span class="kicker">VAULT OVERVIEW &amp; DETAILS</span>
              <h3>{{ inspectedEntry?.label || 'Quantum Vault' }}</h3>
            </div>
            <div class="vault-row-actions">
              <button type="button" class="btn-outline" @click="downloadVault({ scriptHash: inspected.scriptHash, vault: inspected.vault })">
                ⬇ 导出 lock.json
              </button>
              <button type="button" class="btn-ghost danger" @click="deleteEntry(inspected.address)">
                移除记录
              </button>
            </div>
          </div>

          <div class="vault-badges-bar">
            <span class="badge" :class="inspected.vault.network">
              {{ inspected.vault.network === 'main' ? 'BITCOIN MAINNET' : inspected.vault.network === 'test' ? 'TESTNET4' : 'REGTEST' }}
            </span>
            <span class="badge subtle">
              {{ inspected.level ? `${inspected.level}-bit` : 'Custom' }} · {{ inspected.vault.scalars.length }} commits · {{ inspected.vault.lock === 'p2wsh-tags' ? `${inspected.vault.joins.length} tags` : `${inspected.vault.pins} pins` }}
            </span>
            <span v-if="signatureError" class="badge warn">签名记录损坏或冲突</span>
            <span v-else-if="inspected.spentBy" class="badge warn">已记录签出</span>
            <span v-else class="badge ok">未签出</span>
          </div>
          <p v-if="signatureError" class="alert error" role="alert">
            {{ signatureError }} 恢复前请勿用这里导出的备份重新签名。
          </p>

          <div class="order-addresses" style="margin-top: 14px;">
            <div class="addr-row">
              <span>金库 P2WSH 收款地址</span>
              <div class="mono addr-val">
                <span>{{ inspected.address }}</span>
                <span class="copy-row">
                  <button type="button" class="btn-ghost xs" @click="copyText('addr', inspected.address)">
                    {{ copiedKey === 'addr' ? '已复制 ✓' : '复制' }}
                  </button>
                  <a
                    v-if="inspected.vault.network !== 'regtest'"
                    :href="`${explorerBase(inspected.vault.network)}/address/${inspected.address}`"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="btn-ghost xs"
                  >
                    Mempool ↗
                  </a>
                </span>
              </div>
            </div>
          </div>

          <div class="crypto-toggle">
            <button type="button" class="text-link" @click="showCryptoDetails = !showCryptoDetails">
              {{ showCryptoDetails ? '收起密码学与脚本详情 ▴' : '查看密码学与脚本详细信息 ▾' }}
            </button>
          </div>

          <dl v-if="showCryptoDetails" class="kv-grid crypto-details">
            <dt>ScriptHash (SHA-256)</dt>
            <dd class="mono">{{ inspected.scriptHash }}</dd>
            <dt>Witness 脚本规模</dt>
            <dd class="mono">{{ inspected.scriptBytes.toLocaleString('en-US') }} bytes · {{ inspected.ops }} / 201 ops</dd>
            <dt>短签名字节限制 (D)</dt>
            <dd class="mono">[{{ inspected.vault.limits.join(', ') }}]</dd>
            <dt v-if="inspectedSpec">解锁耗时参考</dt>
            <dd v-if="inspectedSpec">RTX 5090 {{ inspectedSpec.rtx5090Estimate }} · M3 GPU {{ inspectedSpec.m3GpuEstimate }}</dd>
            <dt>花费记录 (spent_by)</dt>
            <dd>
              <a
                v-if="inspected.spentBy && inspected.vault.network !== 'regtest' && /^[a-f0-9]{64}$/.test(inspected.spentBy)"
                class="text-warn mono"
                :href="`${explorerBase(inspected.vault.network)}/tx/${inspected.spentBy}`"
                target="_blank"
                rel="noopener noreferrer"
              >
                {{ inspected.spentBy }} ↗
              </a>
              <span v-else-if="inspected.spentBy" class="text-warn mono">{{ inspected.spentBy }}</span>
              <span v-else-if="signatureError" class="text-warn">待恢复</span>
              <span v-else class="text-ok">null（尚未花费）</span>
            </dd>
          </dl>
        </div>

        <!-- On-Chain UTXOs, Inscription Preview & Unlock -->
        <div class="card-panel">
          <div class="card-head">
            <div>
              <span class="kicker">ON-CHAIN HOLDINGS &amp; UNLOCK</span>
              <h3>链上资产预览与解锁</h3>
            </div>
            <button
              v-if="inspected.vault.network !== 'regtest'"
              type="button"
              class="btn-outline"
              :disabled="loadingUtxo"
              @click="queryUtxos(inspected.vault.network as 'main' | 'test', inspected.address)"
            >
              {{ loadingUtxo ? '查询中…' : '刷新链上状态 ↻' }}
            </button>
          </div>

          <p v-if="utxoError" class="alert error">{{ utxoError }}</p>
          <p v-else-if="loadingUtxo" class="muted-desc">正在通过 mempool.space 读取金库 UTXO 与铭文内容…</p>
          <div v-else-if="!utxos.length" class="empty-box">
            <p style="margin: 0;">该金库地址当前没有未花费 UTXO（可能尚未打入资金，或已解锁转出）。</p>
            <p v-if="inspected.spentBy" class="muted-desc" style="margin: 8px 0 0;">
              已记录解锁交易：<span class="mono">{{ inspected.spentBy }}</span>
            </p>
          </div>

          <div v-else class="utxo-items">
            <p v-if="utxos.length > 1" class="alert warn" style="margin: 0 0 12px;">
              该金库有 {{ utxos.length }} 笔未花费输出；PQSB 仅能签出一次，签出其中一笔后其余输出将无法再单独签出。
            </p>

            <div v-for="u in utxos" :key="`${u.txid}:${u.vout}`" class="utxo-card">
              <div class="utxo-preview-grid">
                <InscriptionPreviewView
                  :preview="previews[`${u.txid}:${u.vout}`]"
                  :delegate-link="inspected.vault.network === 'main'"
                  empty-label="该输出未识别到内联 Ordinals 铭文"
                  size="lg"
                />
                <div class="utxo-meta-col">
                  <div class="utxo-row">
                    <strong class="utxo-amount">{{ u.value.toLocaleString('en-US') }} sats</strong>
                    <span class="badge" :class="u.status.confirmed ? 'ok' : 'warn'">
                      {{ u.status.confirmed ? `已确认 #${u.status.block_height}` : '内存池待确认' }}
                    </span>
                  </div>
                  <div class="mono utxo-outpoint">{{ u.txid }}:{{ u.vout }}</div>
                  <div class="vault-row-actions">
                    <a
                      :href="`${explorerBase(inspected.vault.network as 'main' | 'test')}/tx/${u.txid}`"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="btn-ghost xs"
                    >
                      Mempool 交易 ↗
                    </a>
                    <a
                      v-if="inspected.vault.network === 'main' && previews[`${u.txid}:${u.vout}`] && previews[`${u.txid}:${u.vout}`] !== 'unavailable'"
                      :href="`https://ordinals.com/output/${u.txid}:${u.vout}`"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="btn-ghost xs"
                    >
                      Ordinals.com ↗
                    </a>
                    <button
                      v-if="utxos.length > 1"
                      type="button"
                      class="btn-outline xs"
                      @click="openUnlock = openUnlock === `${u.txid}:${u.vout}` ? '' : `${u.txid}:${u.vout}`"
                    >
                      {{ openUnlock === `${u.txid}:${u.vout}` ? '收起解锁面板' : '解锁此输出' }}
                    </button>
                  </div>
                </div>
              </div>

              <VaultUnlock
                v-if="!signatureError && openUnlock === `${u.txid}:${u.vout}`"
                :summary="inspected"
                :utxo="u"
                :wallet-address="walletAddress ?? undefined"
                @signed="updateSignedVault"
              />
            </div>
          </div>
        </div>
      </template>
    </section>
  </div>
</template>
