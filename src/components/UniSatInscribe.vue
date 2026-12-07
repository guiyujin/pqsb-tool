<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { sha256 } from '@scure/btc-signer/utils.js'
import { hex } from '@scure/base'
import {
  broadcastTxHex,
  explorerBase,
  fetchRecommendedFees,
  fetchTxHex,
  fetchTxStatus,
} from '../mempool-api'
import type { RecommendedFees, TxStatus } from '../mempool-api'
import {
  PQSB_LEVELS,
  buildUnlockCliHint,
  estimatePqsbWithdrawal,
  generatePqsbVault,
  getPqsbLevelSpec,
  matchLevel,
  pqsbSpendVsize,
  verifyVaultJson,
  withdrawalReserve,
} from '../pqsb-vault'
import type { P2wshVaultJson, VaultSummary } from '../pqsb-vault'
import {
  MAX_INSCRIPTION_BYTES,
  SUPPORTED_MIMES,
  buildReveal,
  createOrder,
  maxPostage,
  minPostage,
  postage as defaultPostage,
  restoreOrder,
} from '../unisat-inscription'
import type { Order } from '../unisat-inscription'
import { saveStoredVault } from '../vault-storage'
import { useWalletStore, walletNames } from '../wallet-store'

interface OrderBackup {
  order: Order
  vault: P2wshVaultJson
  fundingTxid?: string
  revealTxid?: string
}

const ACTIVE_ORDER_KEY = 'pqsb.activeOrder.v1'
const TXID_RE = /^[a-f0-9]{64}$/
const POSTAGE_OPTIONS = [2500, 5000, 10_000, 25_000]
const emit = defineEmits<{ 'connect-wallet': [] }>()

const {
  selectedNetwork,
  address: walletAddress,
  isConnected,
  isNetworkMatched,
  walletKind,
  restoring: walletRestoring,
  busy: walletBusy,
  connectOrSwitchWallet,
  getWallet,
  getPaymentWallet,
} = useWalletStore()

const contentMode = ref<'file' | 'text'>('file')
const textInput = ref('')
const selectedFile = ref<File | null>(null)
const payloadBytes = ref<Uint8Array | null>(null)
const payloadMime = ref('')
const payloadName = ref('')
const payloadSha256 = ref('')
const previewUrl = ref('')
const pixelatedPreview = ref(true)
const dragOver = ref(false)

const vaultMode = ref<'auto' | 'import'>('auto')
const securityLevel = ref<number | ''>(80)
const importedVault = ref<VaultSummary | null>(null)
const importedVaultName = ref('')
const postageSats = ref<number | ''>(defaultPostage)

const feeRate = ref<number | ''>(2)
const feeStats = ref<RecommendedFees | null>(null)
const selectedFeePreset = ref<string | null>(null)
const loadingFees = ref(false)

const activeOrder = ref<OrderBackup | null>(null)
const downloadedLock = ref(false)
const downloadedOrder = ref(false)
const backupConfirmed = ref(false)
const verifiedLockReupload = ref(false)

const fundingTxid = ref('')
const commitStatus = ref<TxStatus | null>(null)
const commitInMempool = ref(false)
const revealTxid = ref('')
const revealHex = ref('')
const revealBroadcasted = ref(false)
const revealMempoolStatus = ref<'unknown' | 'not_found' | 'mempool' | 'confirmed'>('unknown')
const revealBlockHeight = ref<number | undefined>()
const autoChainReveal = ref(true)
const autoChainedOnce = ref(false)

const busyLabel = ref('')
const errorMsg = ref('')
const infoMsg = ref('')
const copiedField = ref('')

let pollTimer: number | undefined

const networkLabel = computed(() => 'Bitcoin 主网')
const explorer = computed(() => explorerBase(selectedNetwork.value))
const levelSpec = computed(() => getPqsbLevelSpec(securityLevel.value))
const displayedLevelSpec = computed(() => {
  const vault = activeOrder.value?.vault
  if (vault) return getPqsbLevelSpec(matchLevel(vault.limits, vault.scalars.length, vault.pins))
  return vaultMode.value === 'import'
    ? getPqsbLevelSpec(importedVault.value?.level ?? 0)
    : levelSpec.value
})
const hasValidPayload = computed(
  () => !!payloadBytes.value && payloadBytes.value.length > 0 && payloadBytes.value.length <= MAX_INSCRIPTION_BYTES,
)

const feePresets = computed(() => {
  const stats = feeStats.value
  return [
    { id: 'low', label: '', value: 0.5 },
    { id: 'standard', label: '标准 ', value: stats?.hourFee ?? 1 },
    { id: 'quick', label: '快速 ', value: stats?.halfHourFee ?? 1.5 },
    { id: 'fastest', label: '极速 ', value: stats?.fastestFee ?? 2 },
  ].map((preset) => ({ ...preset, value: Math.round(preset.value * 100) / 100 }))
    .filter(({ value }) => value >= 0.1 && value <= 1000)
})

const activeFeePreset = computed(() => {
  const matching = feePresets.value.filter(({ value }) => value === feeRate.value)
  return matching.find(({ id }) => id === selectedFeePreset.value)
    ?? matching.find(({ id }) => id === 'quick')
    ?? matching[0]
})

const draftPostage = computed(() => {
  const value = postageSats.value
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minPostage && value <= maxPostage
    ? value : null
})
const draftFeeRate = computed(() => {
  if (typeof feeRate.value !== 'number') return null
  const rate = Math.round(feeRate.value * 100) / 100
  return Number.isFinite(rate) && rate >= 0.1 && rate <= 1000 ? rate : null
})
const displayedPostage = computed(() => activeOrder.value?.order.postage ?? draftPostage.value)
const displayedFeeRate = computed(() => activeOrder.value?.order.feeRate ?? draftFeeRate.value)
const withdrawalVsize = computed(() => {
  const layout = activeOrder.value?.vault ?? (vaultMode.value === 'import' ? importedVault.value?.vault : levelSpec.value)
  return layout ? pqsbSpendVsize(layout) : null
})
const withdrawal = computed(() => {
  const balance = displayedPostage.value
  const rate = displayedFeeRate.value
  const size = withdrawalVsize.value
  return balance !== null && rate !== null && size !== null ? estimatePqsbWithdrawal(balance, rate, size) : null
})

const previewEstimate = computed(() => {
  const fee = draftFeeRate.value
  const balance = draftPostage.value
  if (!hasValidPayload.value || !payloadBytes.value || fee === null || balance === null) return null
  const estimatedRevealVsize = Math.ceil((payloadBytes.value.length + 180) / 4) + 120
  const estRevealFee = Math.max(1, Math.ceil(estimatedRevealVsize * fee))
  const estCommitFee = Math.max(1, Math.ceil(154 * fee))
  return {
    revealFee: estRevealFee,
    commitFee: estCommitFee,
    totalWithCommit: balance + estRevealFee + estCommitFee,
  }
})

const currentStep = computed(() => {
  if (revealBroadcasted.value && revealTxid.value) return 4
  if (fundingTxid.value && TXID_RE.test(fundingTxid.value.trim().toLowerCase())) return 3
  if (activeOrder.value) return 2
  return 1
})

const canBroadcastReveal = computed(() => {
  const txid = fundingTxid.value.trim().toLowerCase()
  return !!activeOrder.value && TXID_RE.test(txid) && (commitInMempool.value || !!commitStatus.value?.confirmed) && !revealBroadcasted.value
})

onMounted(() => {
  void refreshFeeRates()
  restoreActiveOrderFromStorage()
})

onUnmounted(() => {
  stopPolling()
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
})

watch(selectedNetwork, () => {
  errorMsg.value = ''
  infoMsg.value = ''
  void refreshFeeRates()
  if (importedVault.value && importedVault.value.vault.network !== selectedNetwork.value) {
    importedVault.value = null
    importedVaultName.value = ''
  }
})

watch(textInput, (val) => {
  if (contentMode.value !== 'text') return
  const encoded = new TextEncoder().encode(val)
  if (!encoded.length) {
    payloadBytes.value = null
    payloadMime.value = ''
    payloadName.value = ''
    payloadSha256.value = ''
    return
  }
  payloadBytes.value = encoded
  payloadMime.value = 'text/plain'
  payloadName.value = 'inscription.txt'
  payloadSha256.value = hex.encode(sha256(encoded))
})

function switchContentMode(mode: 'file' | 'text') {
  contentMode.value = mode
  errorMsg.value = ''
  if (mode === 'text') {
    const encoded = new TextEncoder().encode(textInput.value)
    payloadBytes.value = encoded.length ? encoded : null
    payloadMime.value = encoded.length ? 'text/plain' : ''
    payloadName.value = encoded.length ? 'inscription.txt' : ''
    payloadSha256.value = encoded.length ? hex.encode(sha256(encoded)) : ''
  } else if (selectedFile.value) {
    void loadFile(selectedFile.value)
  } else {
    payloadBytes.value = null
    payloadMime.value = ''
    payloadName.value = ''
    payloadSha256.value = ''
  }
}

function inferMimeFromFile(file: File): string {
  if (file.type && SUPPORTED_MIMES.includes(file.type as (typeof SUPPORTED_MIMES)[number])) {
    return file.type
  }
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html'
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain'
  return file.type
}

async function loadFile(file: File) {
  errorMsg.value = ''
  const mime = inferMimeFromFile(file)
  if (!SUPPORTED_MIMES.includes(mime as (typeof SUPPORTED_MIMES)[number])) {
    errorMsg.value = `不支持的文件类型 (${file.type || file.name})。支持 PNG、JPEG、WebP、GIF、SVG、HTML、TXT、JSON。`
    return
  }
  if (file.size === 0 || file.size > MAX_INSCRIPTION_BYTES) {
    errorMsg.value = `文件大小须在 1 – ${MAX_INSCRIPTION_BYTES.toLocaleString('en-US')} 字节之间。`
    return
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  selectedFile.value = file
  payloadBytes.value = bytes
  payloadMime.value = mime
  payloadName.value = file.name
  payloadSha256.value = hex.encode(sha256(bytes))
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = mime.startsWith('image/') ? URL.createObjectURL(file) : ''
}

function onFileChange(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (file) void loadFile(file)
}

function onDropFile(event: DragEvent) {
  dragOver.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) {
    contentMode.value = 'file'
    void loadFile(file)
  }
}

async function onImportVault(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMsg.value = ''
  try {
    if (file.size > 500_000) throw new Error('金库文件过大。')
    const raw = await file.text()
    const summary = verifyVaultJson(raw, selectedNetwork.value)
    if (summary.spentBy) {
      throw new Error(`该金库已标记花费 (${summary.spentBy})，PQSB 金库不可二次使用。`)
    }
    importedVault.value = summary
    importedVaultName.value = file.name
    vaultMode.value = 'import'
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '读取金库文件失败。'
  }
}

async function refreshFeeRates() {
  const previousRate = feeRate.value
  loadingFees.value = true
  try {
    const stats = await fetchRecommendedFees(selectedNetwork.value)
    feeStats.value = stats
    if (!activeOrder.value && feeRate.value === previousRate && stats.halfHourFee >= 0.1) {
      feeRate.value = Math.max(0.1, Math.round(stats.halfHourFee * 100) / 100)
    }
  } catch {
    // Keep manual feeRate if mempool.space is unreachable
  } finally {
    loadingFees.value = false
  }
}

function persistActiveOrder(backup: OrderBackup | null) {
  if (!backup) {
    localStorage.removeItem(ACTIVE_ORDER_KEY)
    return
  }
  localStorage.setItem(ACTIVE_ORDER_KEY, JSON.stringify(backup))
}

function restoreActiveOrderFromStorage() {
  try {
    const raw = localStorage.getItem(ACTIVE_ORDER_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as OrderBackup
    if (!parsed?.order || !parsed?.vault) return
    const restored = restoreOrder(parsed.order)
    const vaultSummary = verifyVaultJson(parsed.vault)
    activeOrder.value = {
      order: restored,
      vault: vaultSummary.vault,
      fundingTxid: parsed.fundingTxid,
      revealTxid: parsed.revealTxid,
    }
    selectedNetwork.value = 'main'
    if (restored.network !== 'BITCOIN_MAINNET') {
      throw new Error('仅支持导入 Bitcoin 主网的订单备份。')
    }
    fundingTxid.value = parsed.fundingTxid ?? ''
    revealTxid.value = parsed.revealTxid ?? ''
    revealBroadcasted.value = !!parsed.revealTxid
    downloadedLock.value = true
    backupConfirmed.value = true
    if (fundingTxid.value && !revealBroadcasted.value) {
      startPolling()
    } else if (revealTxid.value) {
      void checkRevealState()
    }
  } catch {
    localStorage.removeItem(ACTIVE_ORDER_KEY)
  }
}

async function buildOrder() {
  errorMsg.value = ''
  infoMsg.value = ''
  if (!hasValidPayload.value || !payloadBytes.value) {
    errorMsg.value = '请先上传有效文件或输入铭刻内容。'
    return
  }
  const balance = draftPostage.value
  if (balance === null) {
    errorMsg.value = '金库随附余额须为 546–1,000,000 sat 的整数。'
    return
  }
  const cleanRate = draftFeeRate.value
  if (cleanRate === null) {
    errorMsg.value = '费率须在 0.1 – 1000 sat/vB 之间。'
    return
  }
  feeRate.value = cleanRate
  try {
    let summary: VaultSummary
    if (vaultMode.value === 'import') {
      if (!importedVault.value) throw new Error('请先导入有效的 lock.json 金库文件。')
      summary = importedVault.value
    } else {
      if (!levelSpec.value) throw new Error('请输入支持的抗量子安全档位。')
      summary = generatePqsbVault(selectedNetwork.value, levelSpec.value.level)
    }

    const order = createOrder(payloadBytes.value, payloadMime.value, summary.address, cleanRate, {
      network: selectedNetwork.value,
      postage: balance,
    })

    const nextBackup: OrderBackup = {
      order,
      vault: summary.vault,
    }
    activeOrder.value = nextBackup
    downloadedLock.value = vaultMode.value === 'import'
    downloadedOrder.value = false
    backupConfirmed.value = false
    verifiedLockReupload.value = vaultMode.value === 'import'
    fundingTxid.value = ''
    commitStatus.value = null
    commitInMempool.value = false
    revealTxid.value = ''
    revealBroadcasted.value = false

    saveStoredVault({
      id: summary.address,
      address: summary.address,
      network: selectedNetwork.value,
      level: summary.level,
      createdAt: new Date().toISOString(),
      label: payloadName.value || 'Quantum Inscription',
      postage: balance,
      vault: summary.vault,
    })
    persistActiveOrder(nextBackup)
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '生成订单失败。'
  }
}

function downloadJson(filename: string, data: object) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function downloadVaultLock() {
  if (!activeOrder.value) return
  const short = activeOrder.value.order.vaultAddress.slice(0, 12)
  downloadJson(`pqsb-lock-${short}.json`, activeOrder.value.vault)
  downloadedLock.value = true
}

function downloadOrderBackup() {
  if (!activeOrder.value) return
  const short = activeOrder.value.order.vaultAddress.slice(0, 12)
  downloadJson(`pqsb-order-${short}.json`, {
    ...activeOrder.value,
    fundingTxid: TXID_RE.test(fundingTxid.value.trim().toLowerCase()) ? fundingTxid.value.trim().toLowerCase() : undefined,
    revealTxid: revealTxid.value || undefined,
  })
  downloadedOrder.value = true
}

async function verifyLockReupload(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !activeOrder.value) return
  errorMsg.value = ''
  try {
    const summary = verifyVaultJson(await file.text(), selectedNetwork.value)
    if (summary.address !== activeOrder.value.order.vaultAddress) {
      throw new Error('上传的金库文件地址与当前订单不一致，请检查是否为刚才下载的 lock.json。')
    }
    verifiedLockReupload.value = true
    downloadedLock.value = true
    backupConfirmed.value = true
    infoMsg.value = '金库备份文件校验通过 ✓'
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '校验金库备份失败。'
  }
}

async function importOrderBackup(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMsg.value = ''
  infoMsg.value = ''
  try {
    if (file.size > 900_000) throw new Error('订单备份文件过大。')
    const data = JSON.parse(await file.text()) as OrderBackup
    if (!data?.vault || !data?.order) throw new Error('备份文件缺少 order 或 vault 字段。')
    const restored = restoreOrder(data.order)
    if (restored.network !== 'BITCOIN_MAINNET') {
      throw new Error('当前站点仅支持 Bitcoin 主网订单。')
    }
    const verifiedVault = verifyVaultJson(data.vault, 'main')
    if (verifiedVault.address !== restored.vaultAddress) {
      throw new Error('订单中的金库地址与 vault 私钥推导出的地址不一致。')
    }
    selectedNetwork.value = 'main'
    activeOrder.value = {
      order: restored,
      vault: verifiedVault.vault,
      fundingTxid: data.fundingTxid,
      revealTxid: data.revealTxid,
    }
    fundingTxid.value = data.fundingTxid ?? ''
    revealTxid.value = data.revealTxid ?? ''
    revealBroadcasted.value = !!data.revealTxid
    downloadedLock.value = true
    backupConfirmed.value = true
    persistActiveOrder(activeOrder.value)
    if (fundingTxid.value && !revealBroadcasted.value) {
      startPolling()
    } else if (revealTxid.value) {
      void checkRevealState()
    }
    infoMsg.value = '已从备份恢复订单状态。'
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '恢复订单失败。'
  }
}

async function payWithWallet() {
  if (!activeOrder.value || fundingTxid.value || busyLabel.value || walletBusy.value || walletRestoring.value) return
  errorMsg.value = ''
  infoMsg.value = ''
  if (!backupConfirmed.value || !downloadedLock.value) {
    errorMsg.value = '请先下载 lock.json 金库备份并勾选确认。'
    return
  }
  if (!isConnected.value) {
    emit('connect-wallet')
    return
  }
  const name = walletNames[walletKind.value]
  busyLabel.value = `请在 ${name} 扩展弹窗确认付款交易…`
  try {
    if (!isNetworkMatched.value && !await connectOrSwitchWallet(selectedNetwork.value)) return
    const wallet = await getPaymentWallet()
    const txid = await wallet.sendBitcoin(activeOrder.value.order.commitAddress, activeOrder.value.order.amount, {
      feeRate: activeOrder.value.order.feeRate,
    })
    const cleanTxid = txid.trim().toLowerCase()
    if (!TXID_RE.test(cleanTxid)) {
      throw new Error(`${name} 未返回标准 64 位交易 ID，请从钱包记录复制粘贴。`)
    }
    fundingTxid.value = cleanTxid
    activeOrder.value = { ...activeOrder.value, fundingTxid: cleanTxid }
    persistActiveOrder(activeOrder.value)
    saveStoredVault({
      id: activeOrder.value.order.vaultAddress,
      address: activeOrder.value.order.vaultAddress,
      network: selectedNetwork.value,
      level: verifyVaultJson(activeOrder.value.vault).level,
      createdAt: new Date().toISOString(),
      label: payloadName.value || 'Quantum Inscription',
      fundingTxid: cleanTxid,
      postage: activeOrder.value.order.postage,
      vault: activeOrder.value.vault,
    })
    downloadOrderBackup()
    autoChainedOnce.value = false
    infoMsg.value = autoChainReveal.value
      ? 'Commit 已广播，正在自动监听内存池并链式广播 Reveal…'
      : 'Commit 付款交易已发出，正在监听内存池并准备广播 Reveal…'
    startPolling()
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : `${name} 付款已取消或失败。`
  } finally {
    busyLabel.value = ''
  }
}

async function checkCommitState() {
  const txid = fundingTxid.value.trim().toLowerCase()
  if (!TXID_RE.test(txid)) return
  try {
    const [status, rawHex] = await Promise.all([
      fetchTxStatus(selectedNetwork.value, txid),
      fetchTxHex(selectedNetwork.value, txid),
    ])
    commitStatus.value = status
    commitInMempool.value = !!rawHex
    if (rawHex && autoChainReveal.value && !autoChainedOnce.value && !revealBroadcasted.value && !busyLabel.value) {
      autoChainedOnce.value = true
      await broadcastReveal()
      return
    }
    if (rawHex && status?.confirmed) {
      stopPolling()
    }
  } catch {
    // Transient network error while polling
  }
}

function startPolling() {
  stopPolling()
  void checkCommitState()
  pollTimer = window.setInterval(() => {
    void checkCommitState()
  }, 2000)
}

function stopPolling() {
  if (pollTimer !== undefined) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
}

async function checkRevealState() {
  const txid = revealTxid.value.trim().toLowerCase()
  if (!TXID_RE.test(txid)) return
  try {
    const status = await fetchTxStatus(selectedNetwork.value, txid)
    if (revealTxid.value !== txid) return
    revealMempoolStatus.value = status?.confirmed ? 'confirmed' : status ? 'mempool' : 'not_found'
    revealBlockHeight.value = status?.block_height
  } catch {
    if (revealTxid.value !== txid) return
    revealMempoolStatus.value = 'unknown'
    revealBlockHeight.value = undefined
  }
}

async function copyRevealRawHex() {
  if (!activeOrder.value) return
  const txid = fundingTxid.value.trim().toLowerCase()
  if (!TXID_RE.test(txid)) return
  errorMsg.value = ''
  try {
    if (!revealHex.value) {
      const rawCommit = await fetchTxHex(selectedNetwork.value, txid)
      if (!rawCommit) throw new Error('暂未从 mempool.space 获取到 Commit 原文。')
      const signed = buildReveal(activeOrder.value.order, txid, rawCommit)
      revealHex.value = signed.hex
    }
    await copyValue('revealHex', revealHex.value)
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '生成 Reveal Raw Hex 失败。'
  }
}

async function broadcastReveal(forceRebroadcast = false) {
  if (!activeOrder.value || busyLabel.value || (revealBroadcasted.value && !forceRebroadcast)) return
  const txid = fundingTxid.value.trim().toLowerCase()
  if (!TXID_RE.test(txid)) {
    errorMsg.value = '请填写有效的 64 位 Commit 交易 ID。'
    return
  }
  errorMsg.value = ''
  infoMsg.value = ''
  busyLabel.value = '正在校验 Commit 输出并广播 Reveal 到 Mempool…'
  try {
    const rawCommit = await fetchTxHex(selectedNetwork.value, txid)
    if (!rawCommit) {
      throw new Error('mempool.space 暂未索引到该 Commit 交易，请等待几秒后重试。')
    }
    const signed = buildReveal(activeOrder.value.order, txid, rawCommit)
    revealTxid.value = signed.id
    revealHex.value = signed.hex

    await broadcastTxHex(selectedNetwork.value, signed, isNetworkMatched.value ? getWallet() : undefined)

    revealBroadcasted.value = true
    stopPolling()
    activeOrder.value = {
      ...activeOrder.value,
      fundingTxid: txid,
      revealTxid: signed.id,
    }
    persistActiveOrder(activeOrder.value)
    saveStoredVault({
      id: activeOrder.value.order.vaultAddress,
      address: activeOrder.value.order.vaultAddress,
      network: selectedNetwork.value,
      level: verifyVaultJson(activeOrder.value.vault).level,
      createdAt: new Date().toISOString(),
      label: payloadName.value || 'Quantum Inscription',
      fundingTxid: txid,
      revealTxid: signed.id,
      inscriptionId: `${signed.id}i0`,
      postage: activeOrder.value.order.postage,
      vault: activeOrder.value.vault,
    })
    await checkRevealState()
  } catch (cause) {
    errorMsg.value = cause instanceof Error ? cause.message : '广播 Reveal 交易失败。'
  } finally {
    busyLabel.value = ''
  }
}

function resetOrder(clearPayload = false) {
  if (fundingTxid.value && !revealBroadcasted.value) {
    const ok = window.confirm('当前已有已付款但尚未广播 Reveal 的 Commit 交易，请确保已下载订单恢复包 (.json) 后再退出。确定回到第一步重新开始吗？')
    if (!ok) return
  }
  stopPolling()
  activeOrder.value = null
  downloadedLock.value = false
  downloadedOrder.value = false
  backupConfirmed.value = false
  verifiedLockReupload.value = false
  fundingTxid.value = ''
  commitStatus.value = null
  commitInMempool.value = false
  revealTxid.value = ''
  revealHex.value = ''
  revealBroadcasted.value = false
  revealMempoolStatus.value = 'unknown'
  revealBlockHeight.value = undefined
  autoChainedOnce.value = false
  errorMsg.value = ''
  infoMsg.value = ''
  persistActiveOrder(null)
  if (clearPayload) {
    selectedFile.value = null
    textInput.value = ''
    payloadBytes.value = null
    payloadMime.value = ''
    payloadName.value = ''
    payloadSha256.value = ''
    if (previewUrl.value) {
      URL.revokeObjectURL(previewUrl.value)
      previewUrl.value = ''
    }
    importedVault.value = null
    importedVaultName.value = ''
    vaultMode.value = 'auto'
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
}

async function copyValue(key: string, value: string) {
  await navigator.clipboard.writeText(value)
  copiedField.value = key
  setTimeout(() => {
    if (copiedField.value === key) copiedField.value = ''
  }, 1600)
}
</script>

<template>
  <div class="studio-grid">
    <!-- Left Column: Step-by-Step Builder -->
    <div class="studio-main">
      <!-- Top Recover Bar -->
      <div v-if="!activeOrder" class="recover-bar">
        <span>已有中断的订单或备份？</span>
        <label class="text-link upload-inline">
          导入订单备份 JSON 恢复进度
          <input type="file" accept="application/json,.json" @change="importOrderBackup" hidden />
        </label>
      </div>

      <!-- Step 1: Content -->
      <section class="card-panel" :class="{ dimmed: !!activeOrder }">
        <div class="card-head">
          <div>
            <span class="kicker">STEP 01 · INSCRIPTION CONTENT</span>
            <h2>选择铭刻文件或文本</h2>
          </div>
          <div class="seg-tabs">
            <button type="button" :class="{ active: contentMode === 'file' }" :disabled="!!activeOrder" @click="switchContentMode('file')">
              上传文件
            </button>
            <button type="button" :class="{ active: contentMode === 'text' }" :disabled="!!activeOrder" @click="switchContentMode('text')">
              文本 / JSON
            </button>
          </div>
        </div>

        <div v-if="contentMode === 'file'" class="dropzone-wrap">
          <label
            class="dropzone"
            :class="{ over: dragOver, filled: !!selectedFile }"
            @dragover.prevent="dragOver = true"
            @dragleave.prevent="dragOver = false"
            @drop.prevent="onDropFile"
          >
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,text/plain,application/json,text/html" :disabled="!!activeOrder" @change="onFileChange" hidden />
            <div v-if="!selectedFile" class="dropzone-empty">
              <div class="drop-icon">⬡</div>
              <strong>拖拽或点击选择铭刻原文件</strong>
              <span>支持 PNG · JPEG · WebP · GIF · SVG · HTML · TXT · JSON（最大 350 KB）</span>
            </div>
            <div v-else class="dropzone-filled">
              <div v-if="previewUrl" class="thumb-frame">
                <img :src="previewUrl" :class="{ pixelated: pixelatedPreview }" alt="铭文图片预览" />
              </div>
              <div class="file-meta">
                <strong>{{ selectedFile.name }}</strong>
                <span>{{ payloadMime }} · {{ selectedFile.size.toLocaleString('en-US') }} bytes</span>
                <label v-if="previewUrl" class="inline-check" @click.stop>
                  <input v-model="pixelatedPreview" type="checkbox" /> 像素无损放大预览
                </label>
              </div>
              <span v-if="!activeOrder" class="change-pill">更换文件</span>
            </div>
          </label>
        </div>

        <div v-else class="text-editor-wrap">
          <textarea
            v-model="textInput"
            :disabled="!!activeOrder"
            placeholder='输入纯文本或 JSON（例如 {"p":"brc-20", ...}）…'
            spellcheck="false"
          ></textarea>
          <div class="field-meta">
            <span>{{ payloadBytes?.length.toLocaleString('en-US') ?? 0 }} / {{ MAX_INSCRIPTION_BYTES.toLocaleString('en-US') }} bytes</span>
            <button
              v-if="!activeOrder"
              type="button"
              class="text-link"
              @click="textInput = 'Hello, Quantum Inscriptions on Bitcoin L1!'"
            >
              填入示例文本
            </button>
          </div>
        </div>

        <div v-if="payloadSha256" class="sha-bar">
          <span class="sha-label">CONTENT SHA-256</span>
          <code class="mono sha-val">{{ payloadSha256 }}</code>
          <button type="button" class="btn-ghost xs" @click="copyValue('sha256', payloadSha256)">
            {{ copiedField === 'sha256' ? '已复制 ✓' : '复制' }}
          </button>
        </div>
      </section>

      <!-- Step 2: PQSB Vault Config -->
      <section class="card-panel" :class="{ dimmed: !!activeOrder }">
        <div class="card-head">
          <div>
            <span class="kicker">STEP 02 · PQSB SEGWIT v0 VAULT</span>
            <h2>配置抗量子金库 (p2wsh-pins)</h2>
          </div>
          <div class="seg-tabs">
            <button type="button" :class="{ active: vaultMode === 'auto' }" :disabled="!!activeOrder" @click="vaultMode = 'auto'">
              浏览器生成新金库
            </button>
            <button type="button" :class="{ active: vaultMode === 'import' }" :disabled="!!activeOrder" @click="vaultMode = 'import'">
              导入 lock.json
            </button>
          </div>
        </div>

        <div v-if="vaultMode === 'auto'" class="vault-config">
          <label class="field-label">选择抗量子伪造安全档位</label>
          <div class="pill-row level-pills">
            <button
              v-for="spec in Object.values(PQSB_LEVELS)"
              :key="spec.level"
              type="button"
              class="choice-pill"
              :class="{ active: displayedLevelSpec?.level === spec.level }"
              :aria-pressed="displayedLevelSpec?.level === spec.level"
              :disabled="!!activeOrder"
              @click="securityLevel = spec.level"
            >
              {{ spec.level }} bit<span v-if="spec.level === 80" class="pill-tag">推荐</span>
            </button>
          </div>
          <p v-if="displayedLevelSpec" class="field-hint">
            {{ displayedLevelSpec.level }}-bit：{{ displayedLevelSpec.commitments }} commits · {{ displayedLevelSpec.pins }} pins · 解锁参考 {{ displayedLevelSpec.rtx5090Estimate }} (5090) / {{ displayedLevelSpec.m3GpuEstimate }} (M3)
          </p>
          <p v-if="selectedNetwork === 'main' && displayedLevelSpec && displayedLevelSpec.level < 80" class="alert warn">
            提示：主网真实资产建议使用 80-bit 或更高档位；64/72-bit 仅建议在测试网验证。
          </p>
        </div>

        <div v-else class="import-vault-box">
          <label class="btn-outline upload-btn">
            选择本地 lock.json 金库文件
            <input type="file" accept="application/json,.json" :disabled="!!activeOrder" @change="onImportVault" hidden />
          </label>
          <div v-if="importedVault" class="imported-pill">
            <span class="badge ok">校验通过</span>
            <span class="mono">{{ importedVault.address }}</span>
            <span class="muted-inline">({{ importedVaultName }} · {{ importedVault.level || 'Custom' }}-bit)</span>
          </div>
          <p v-else class="muted-desc">
            支持导入本工具、Ord Dropz 或官方 <code>python3 -m qsb2 p2wsh new</code> 生成的尚未花费的 <code>lock.json</code>。
          </p>
        </div>

        <div class="postage-block">
          <div class="postage-head">
            <label for="postage-sats" class="field-label">金库随附余额（sat · 锁在铭文里的个人 BTC，非手续费）</label>
          </div>
          <div class="postage-row">
            <div class="pill-row">
              <button
                v-for="amount in POSTAGE_OPTIONS"
                :key="amount"
                type="button"
                class="choice-pill"
                :class="{ active: displayedPostage === amount }"
                :aria-pressed="displayedPostage === amount"
                :disabled="!!activeOrder"
                @click="postageSats = amount"
              >
                {{ amount.toLocaleString('en-US') }} sat{{ amount === defaultPostage ? '（默认）' : '' }}
              </button>
            </div>
            <div class="unit-input">
              <input
                id="postage-sats"
                :value="activeOrder?.order.postage ?? postageSats"
                type="number"
                inputmode="numeric"
                :min="minPostage"
                :max="maxPostage"
                step="1"
                placeholder="自定义"
                :disabled="!!activeOrder"
                @input="postageSats = ($event.target as HTMLInputElement).valueAsNumber || ''"
              />
              <span>sat</span>
            </div>
          </div>
          <p v-if="!activeOrder && draftPostage === null" class="field-hint warn-text">请输入 546–1,000,000 sat 的整数。</p>
          <div v-if="withdrawal" class="withdrawal-estimate">
            <div>
              <span>将来转出预计矿工费</span>
              <strong>~{{ withdrawal.fee.toLocaleString('en-US') }} sat</strong>
            </div>
            <div>
              <span>转出后退回钱包</span>
              <strong :class="withdrawal.received >= withdrawalReserve ? 'text-ok' : 'text-warn'">
                {{ withdrawal.received >= withdrawalReserve ? `${withdrawal.received.toLocaleString('en-US')} sat` : '余额不足（需 ≥ 546 sat）' }}
              </strong>
            </div>
            <div>
              <span>最高支持转出费率</span>
              <strong>{{ withdrawal.maxFeeRate }} sat/vB</strong>
            </div>
          </div>
          <p v-if="withdrawal" class="field-hint">
            这笔 BTC 仍归你所有：未来将铭文从金库转回普通钱包时，直接从中扣除约 {{ withdrawalVsize?.toLocaleString('en-US') }} vB 的解锁矿工费（按当前 {{ displayedFeeRate }} sat/vB 估算），余下部分（至少 {{ withdrawalReserve }} sat）随铭文退回给你。
          </p>
        </div>
      </section>

      <!-- Step 3: Fee Rate & Build Order (when not yet built) -->
      <section v-if="!activeOrder" class="card-panel">
        <div class="card-head">
          <div>
            <span class="kicker">STEP 03 · FEE RATE &amp; PREPARE</span>
            <h2>设置费率并生成铭刻订单</h2>
          </div>
          <button type="button" class="btn-ghost" :disabled="loadingFees" @click="refreshFeeRates">
            {{ loadingFees ? '同步费率…' : '刷新 Mempool 费率 ↻' }}
          </button>
        </div>

        <label class="field-label" for="inscription-fee-rate">铭刻费率（sat/vB）</label>
        <div class="fee-row">
          <div class="pill-row">
            <button
              v-for="preset in feePresets"
              :key="preset.id"
              type="button"
              class="choice-pill"
              :class="{ active: activeFeePreset?.id === preset.id }"
              :aria-pressed="activeFeePreset?.id === preset.id"
              @click="selectedFeePreset = preset.id; feeRate = preset.value"
            >
              {{ preset.label }}{{ preset.value }}
            </button>
          </div>
          <div class="unit-input">
            <input
              id="inscription-fee-rate"
              v-model.number="feeRate"
              @input="selectedFeePreset = null"
              aria-label="自定义铭刻费率（sat/vB）"
              type="number"
              inputmode="decimal"
              min="0.1"
              max="1000"
              step="0.1"
              placeholder="自定义"
            />
            <span>sat/vB</span>
          </div>
        </div>
        <p v-if="draftFeeRate === null" class="field-hint warn-text">请输入 0.1–1000 sat/vB 的费率。</p>
        <p v-else-if="draftFeeRate < 1" class="alert warn" style="margin: 0 0 14px;">
          提示：低于 1 sat/vB 属于超低费率，部分传统节点默认中继门限为 1 sat/vB，广播 Reveal 或等待打包确认可能需要较长时间。
        </p>

        <button
          type="button"
          class="btn-primary lg"
          :disabled="!hasValidPayload || draftPostage === null || draftFeeRate === null || (vaultMode === 'import' ? !importedVault : !levelSpec)"
          @click="buildOrder"
        >
          生成 PQSB 金库地址与铭刻订单 →
        </button>
      </section>

      <!-- Step 4: Backup Gate, Pay Commit & Broadcast Reveal -->
      <section v-else class="card-panel highlight">
        <div class="card-head">
          <div>
            <span class="kicker">STEP 04 · BACKUP, PAY &amp; BROADCAST</span>
            <h2>备份密钥 · 钱包付款 · 广播上链</h2>
          </div>
          <button type="button" class="btn-ghost" :disabled="!!busyLabel" @click="resetOrder(revealBroadcasted)">
            {{ fundingTxid ? '↺ 回到第一步' : '重新配置订单' }}
          </button>
        </div>

        <div class="order-addresses">
          <div class="addr-row">
            <span>PQSB 金库收款地址 (P2WSH)</span>
            <div class="mono addr-val">
              {{ activeOrder.order.vaultAddress }}
              <button type="button" class="btn-ghost xs" @click="copyValue('vaultAddr', activeOrder.order.vaultAddress)">
                {{ copiedField === 'vaultAddr' ? '已复制' : '复制' }}
              </button>
            </div>
          </div>
          <div class="addr-row">
            <span>Taproot 中转铭刻地址 (Commit)</span>
            <div class="mono addr-val">
              {{ activeOrder.order.commitAddress }}
              <button type="button" class="btn-ghost xs" @click="copyValue('commitAddr', activeOrder.order.commitAddress)">
                {{ copiedField === 'commitAddr' ? '已复制' : '复制' }}
              </button>
            </div>
          </div>
        </div>

        <!-- Backup Gate -->
        <div class="backup-gate">
          <div class="gate-title">
            <strong>1. 务必离线保存 PQSB 金库密钥文件</strong>
            <span class="badge warn" v-if="!downloadedLock">必须先下载</span>
            <span class="badge ok" v-else>已下载</span>
          </div>
          <p class="muted-desc">
            该金库地址与你的钱包助记词无关！如果丢失 <code>lock.json</code>，锁入金库的铭文将<strong>永远无法取出</strong>。
          </p>
          <div class="gate-actions">
            <button type="button" class="btn-outline accent" @click="downloadVaultLock">
              {{ downloadedLock ? '✓ 重新下载 PQSB lock.json' : '⬇ 下载 PQSB lock.json（必需）' }}
            </button>
            <button type="button" class="btn-outline" @click="downloadOrderBackup">
              {{ downloadedOrder ? '✓ 重新下载完整订单备份' : '⬇ 下载订单恢复包 (.json)' }}
            </button>
            <label v-if="!fundingTxid" class="btn-ghost upload-btn">
              {{ verifiedLockReupload ? '✓ 备份文件已校验' : '上传 lock.json 二次核对（可选）' }}
              <input type="file" accept="application/json,.json" @change="verifyLockReupload" hidden />
            </label>
          </div>
          <label v-if="!fundingTxid" class="confirm-check">
            <input v-model="backupConfirmed" type="checkbox" :disabled="!downloadedLock" />
            <span>我确认已下载并妥善保存 <code>lock.json</code>（理解它是一次性随机密钥，丢失无法找回）</span>
          </label>
          <label v-if="!fundingTxid" class="confirm-check" style="margin-top: 8px;">
            <input v-model="autoChainReveal" type="checkbox" />
            <span>Commit 进入内存池后自动链式广播 Reveal（0-conf 无需再手动点击）</span>
          </label>
        </div>

        <!-- Commit Payment -->
        <div v-if="!fundingTxid" class="pay-gate">
          <div class="gate-title">
            <strong>2. 使用钱包支付 Commit 交易</strong>
            <span class="mono">{{ activeOrder.order.amount.toLocaleString('en-US') }} sats (+ Commit 矿工费)</span>
          </div>
          <button
            type="button"
            class="btn-primary lg"
            :disabled="!backupConfirmed || !downloadedLock || !!busyLabel || walletBusy || walletRestoring"
            @click="payWithWallet"
          >
            {{
              walletRestoring
                ? '恢复钱包…'
                : !isConnected
                  ? '连接钱包'
                  : !isNetworkMatched
                    ? `切换到 ${networkLabel} 并支付`
                    : `使用 ${walletNames[walletKind]} 付款 (${activeOrder.order.amount.toLocaleString('en-US')} sats) →`
            }}
          </button>
        </div>

        <!-- Reveal Broadcast -->
        <div v-else class="reveal-gate">
          <div class="gate-title">
            <strong>2. Commit 状态与广播 Reveal</strong>
            <span v-if="commitStatus?.confirmed" class="badge ok">已确认 #{{ commitStatus.block_height }}</span>
            <span v-else-if="commitInMempool" class="badge ok">已在内存池（可立即广播 Reveal）</span>
            <span v-else class="badge warn">等待 Mempool 索引…</span>
          </div>

          <div class="txid-input-row">
            <label>
              Commit 付款交易 ID
              <input v-model.trim="fundingTxid" type="text" class="mono" :disabled="revealBroadcasted || !!busyLabel" spellcheck="false" />
            </label>
            <button type="button" class="btn-outline" :disabled="!!busyLabel" @click="checkCommitState">
              刷新状态
            </button>
            <a :href="`${explorer}/tx/${fundingTxid}`" target="_blank" rel="noopener noreferrer" class="btn-ghost">
              Mempool ↗
            </a>
          </div>

          <div class="gate-actions" v-if="!revealBroadcasted">
            <button
              type="button"
              class="btn-primary lg"
              :disabled="!canBroadcastReveal || !!busyLabel"
              @click="broadcastReveal(false)"
            >
              {{ canBroadcastReveal ? '广播 Reveal 交易并铭刻入库 ↗' : '正在等待 Commit 交易进入内存池…' }}
            </button>
          </div>

          <!-- Success Result -->
          <div v-if="revealBroadcasted && revealTxid" class="success-box">
            <div class="success-head">
              <div class="copy-row">
                <span v-if="revealMempoolStatus === 'confirmed'" class="badge ok">已确认 #{{ revealBlockHeight }}</span>
                <span v-else-if="revealMempoolStatus === 'mempool'" class="badge ok">Mempool 已收录 ✓</span>
                <span v-else-if="revealMempoolStatus === 'not_found'" class="badge warn">Reveal 已提交 · Mempool 暂未查到</span>
                <span v-else class="badge subtle">Reveal 已提交 · Mempool 状态待核查</span>
                <button type="button" class="btn-ghost xs" @click="checkRevealState">刷新核查</button>
              </div>
              <button type="button" class="btn-ghost" :disabled="!!busyLabel" @click="resetOrder(true)">↺ 回到第一步</button>
            </div>
            <div v-if="revealMempoolStatus === 'not_found'" class="gate-actions" style="margin-bottom: 12px;">
              <button type="button" class="btn-outline accent" :disabled="!!busyLabel" @click="broadcastReveal(true)">
                立即通过 Mempool.space 广播 Reveal ↗
              </button>
              <button type="button" class="btn-outline" @click="copyRevealRawHex">
                {{ copiedField === 'revealHex' ? '已复制 Raw Hex ✓' : '复制 Reveal Raw Hex' }}
              </button>
            </div>
            <dl class="kv-grid">
              <dt>Reveal TXID</dt>
              <dd class="mono copy-row">
                <span>{{ revealTxid }}</span>
                <button type="button" class="btn-ghost xs" @click="copyValue('revealTxid', revealTxid)">
                  {{ copiedField === 'revealTxid' ? '已复制 ✓' : '复制 TXID' }}
                </button>
              </dd>
              <dt>铭文 ID</dt>
              <dd class="mono copy-row">
                <span>{{ revealTxid }}i0</span>
                <button type="button" class="btn-ghost xs" @click="copyValue('inscId', `${revealTxid}i0`)">
                  {{ copiedField === 'inscId' ? '已复制 ✓' : '复制 ID' }}
                </button>
              </dd>
              <dt>PQSB 金库输出</dt>
              <dd class="mono">{{ revealTxid }}:0 ({{ activeOrder.order.postage.toLocaleString('en-US') }} sats → {{ activeOrder.order.vaultAddress }})</dd>
            </dl>
            <div class="result-links">
              <a :href="`${explorer}/tx/${revealTxid}`" target="_blank" rel="noopener noreferrer" class="btn-outline">
                在 Mempool 查看 Reveal 交易 ↗
              </a>
              <a
                v-if="selectedNetwork === 'main'"
                :href="`https://ordinals.com/inscription/${revealTxid}i0`"
                target="_blank"
                rel="noopener noreferrer"
                class="btn-outline"
              >
                在 Ordinals.com 查看铭文 ↗
              </a>
              <button type="button" class="btn-outline" @click="downloadOrderBackup">
                保存最终完整回执 (.json)
              </button>
            </div>
            <div class="cli-block">
              <div class="cli-label">日后转出到普通钱包 / 上架市场时，使用官方 PQSB 工具本地解锁：</div>
              <pre><code>{{
                buildUnlockCliHint(
                  `pqsb-lock-${activeOrder.order.vaultAddress.slice(0, 12)}.json`,
                  `${revealTxid}:0`,
                  activeOrder.order.postage,
                  walletAddress || '<YOUR_BTC_ADDRESS>',
                  2200,
                )
              }}</code></pre>
            </div>
            <button type="button" class="btn-primary lg reset-cta" :disabled="!!busyLabel" @click="resetOrder(true)">
              ↺ 回到第一步，开始新的铭刻
            </button>
          </div>
        </div>
      </section>

      <p v-if="busyLabel" class="alert info" role="status">{{ busyLabel }}</p>
      <p v-if="infoMsg" class="alert ok" role="status">{{ infoMsg }}</p>
      <p v-if="errorMsg" class="alert error" role="alert">{{ errorMsg }}</p>
    </div>

    <!-- Right Column: Sticky Live Summary -->
    <aside class="studio-aside">
      <div class="card-panel">
        <div class="card-head">
          <div>
            <span class="kicker">QUANTUM SUMMARY</span>
            <h3>铭刻概览</h3>
          </div>
          <span class="badge main">MAINNET</span>
        </div>

        <ol class="mini-steps">
          <li :class="{ done: currentStep > 1, active: currentStep === 1 }"><span>1</span> 内容与 PQSB 金库配置</li>
          <li :class="{ done: currentStep > 2, active: currentStep === 2 }"><span>2</span> 离线备份 lock.json 密钥</li>
          <li :class="{ done: currentStep > 3, active: currentStep === 3 }"><span>3</span> 钱包支付 Commit 资金</li>
          <li :class="{ done: currentStep >= 4 && revealBroadcasted, active: currentStep === 4 }"><span>4</span> 广播 Reveal 直达金库</li>
        </ol>

        <div class="summary-rows">
          <div>
            <span>网络环境</span>
            <strong>{{ networkLabel }}</strong>
          </div>
          <div>
            <span>安全档位</span>
            <strong>{{ displayedLevelSpec ? `${displayedLevelSpec.level}-bit · ${displayedLevelSpec.commitments} commits` : activeOrder || importedVault ? '自定义金库' : '—' }}</strong>
          </div>
          <div>
            <span>预期解锁算力</span>
            <strong>{{ displayedLevelSpec ? `${displayedLevelSpec.rtx5090Estimate} (5090) / ${displayedLevelSpec.m3GpuEstimate} (M3)` : '—' }}</strong>
          </div>
          <div>
            <span>铭刻负载</span>
            <strong>{{ payloadBytes ? `${payloadBytes.length.toLocaleString('en-US')} bytes` : '未选择' }}</strong>
          </div>
          <div>
            <span>金库随附余额</span>
            <strong>{{ displayedPostage === null ? '—' : `${displayedPostage.toLocaleString('en-US')} sats` }}</strong>
          </div>
          <div>
            <span>选定费率</span>
            <strong>{{ displayedFeeRate === null ? '—' : `${displayedFeeRate} sat/vB` }}</strong>
          </div>
          <div v-if="activeOrder">
            <span>Reveal 费用 ({{ activeOrder.order.revealVsize }} vB)</span>
            <strong>{{ activeOrder.order.revealFee.toLocaleString('en-US') }} sats</strong>
          </div>
          <div v-else-if="previewEstimate">
            <span>预估 Reveal 费用</span>
            <strong>~{{ previewEstimate.revealFee.toLocaleString('en-US') }} sats</strong>
          </div>
          <div class="summary-total">
            <span>钱包支付总额</span>
            <strong v-if="activeOrder">{{ activeOrder.order.amount.toLocaleString('en-US') }} sats</strong>
            <strong v-else-if="previewEstimate && displayedPostage !== null">~{{ (displayedPostage + previewEstimate.revealFee).toLocaleString('en-US') }} sats</strong>
            <strong v-else>—</strong>
          </div>
        </div>

        <div class="safety-note">
          <strong>平台服务费：0 sat（纯开源前端自铭刻）</strong>
          <p>
            仅支付比特币链上矿工费与锁入你本人金库的邮资。所有签名密钥（<code>scalars</code>、<code>key</code>、<code>revealKey</code>）全部在本地浏览器生成。
          </p>
        </div>

        <button
          v-if="activeOrder"
          type="button"
          class="btn-outline summary-reset"
          :disabled="!!busyLabel"
          @click="resetOrder(revealBroadcasted)"
        >
          ↺ 回到第一步重新开始
        </button>
      </div>

      <a
        class="promo-pill"
        href="https://codecat.fun/register?aff=PQSBTOOL"
        target="_blank"
        rel="noopener noreferrer"
      >
        <strong>想使用 AI 自己实现试试？</strong>
        <span class="promo-arrow" aria-hidden="true">↗</span>
      </a>
    </aside>
  </div>
</template>
