<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { formatChainLabel, initWallet, useWalletStore, walletNames, type WalletKind } from '../wallet-store'

const {
  address,
  chain,
  balance,
  restoring,
  busy,
  error,
  isConnected,
  isNetworkMatched,
  walletKind,
  errorWallet,
  shortAddress,
  connectOrSwitchWallet,
  disconnectWallet,
  clearWalletError,
} = useWalletStore()

const copied = ref(false)
const menuOpen = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const chooser = ref<HTMLDialogElement | null>(null)

function onDocClick(event: MouseEvent) {
  if (!menuOpen.value || !rootRef.value) return
  if (!rootRef.value.contains(event.target as Node)) {
    menuOpen.value = false
  }
}

onMounted(() => {
  initWallet()
  document.addEventListener('click', onDocClick)
})

onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
})

async function copyAddress() {
  if (!address.value) return
  await navigator.clipboard.writeText(address.value)
  copied.value = true
  setTimeout(() => {
    copied.value = false
  }, 1500)
}

async function switchAccount() {
  menuOpen.value = false
  await connectOrSwitchWallet('main', walletKind.value)
}

function openChooser() {
  if (busy.value || restoring.value || !chooser.value || chooser.value.open) return
  menuOpen.value = false
  clearWalletError()
  chooser.value.showModal()
}

function selectWallet(kind: WalletKind) {
  chooser.value?.close()
  void connectOrSwitchWallet('main', kind)
}

async function disconnect() {
  menuOpen.value = false
  await disconnectWallet()
}

defineExpose({ openChooser })
</script>

<template>
  <div ref="rootRef" class="wallet-bar">
    <span class="net-badge-main"><span class="dot main"></span>Bitcoin 主网</span>

    <div class="wallet-dropdown-wrap">
      <button
        type="button"
        class="wallet-trigger"
        :class="isConnected ? (isNetworkMatched ? 'wallet-pill trigger' : 'btn-warning') : 'btn-connect'"
        :disabled="restoring || busy"
        :aria-haspopup="isConnected ? undefined : 'dialog'"
        :aria-expanded="isConnected ? menuOpen : undefined"
        @click="isConnected ? menuOpen = !menuOpen : openChooser()"
        @keydown.esc="menuOpen = false"
      >
        <template v-if="isConnected">
          <span v-if="isNetworkMatched" class="status-dot ok" aria-hidden="true"></span>
          <span>{{ walletNames[walletKind] }}</span>
          <span v-if="isNetworkMatched" class="wallet-addr-chip">{{ shortAddress }}</span>
          <span v-else>{{ formatChainLabel(chain) }}</span>
          <span class="caret" aria-hidden="true">▾</span>
        </template>
        <template v-else>{{ restoring ? '恢复钱包…' : busy ? '等待钱包授权…' : '连接钱包' }}</template>
      </button>

      <div v-if="isConnected && menuOpen" class="wallet-menu">
        <div class="wallet-menu-head">
          <span class="badge ok">{{ walletNames[walletKind] }} 已连接</span>
          <span v-if="balance !== null" class="mono wallet-menu-bal">{{ balance.total.toLocaleString('en-US') }} sats</span>
        </div>
        <div class="wallet-menu-addr mono">{{ address }}</div>
        <div class="wallet-menu-actions">
          <button type="button" class="menu-item" @click="copyAddress">
            {{ copied ? '✓ 已复制地址' : '复制完整地址' }}
          </button>
          <button type="button" class="menu-item" :disabled="busy" @click="switchAccount">
            {{ isNetworkMatched ? '切换 / 重新授权账户' : '切换到 Bitcoin 主网' }}
          </button>
          <button type="button" class="menu-item" :disabled="busy" @click="openChooser">
            切换钱包
          </button>
          <button type="button" class="menu-item danger" @click="disconnect">
            断开连接
          </button>
        </div>
      </div>
    </div>

    <Teleport to="body">
      <dialog ref="chooser" class="modal-card wallet-picker" aria-labelledby="wallet-picker-title">
        <div class="wallet-picker-head">
          <h2 id="wallet-picker-title">选择钱包</h2>
          <button type="button" class="popover-close" aria-label="关闭钱包选择" @click="chooser?.close()">×</button>
        </div>
        <p class="modal-lead">选择一个浏览器钱包，在扩展弹窗中授权连接 Bitcoin 主网。</p>
        <div class="wallet-picker-options">
          <button
            v-for="kind in (['unisat', 'okx'] as const)"
            :key="kind"
            type="button"
            class="btn-ghost"
            @click="selectWallet(kind)"
          >
            {{ walletNames[kind] }} 钱包
          </button>
        </div>
      </dialog>
    </Teleport>

    <div v-if="error" class="wallet-popover" role="alert">
      <div class="popover-body">
        <span>{{ error }}</span>
        <a
          :href="errorWallet === 'okx' ? 'https://web3.okx.com/download' : 'https://unisat.io/download'"
          target="_blank"
          rel="noopener noreferrer"
          class="popover-link"
        >
          下载 / 检查 {{ walletNames[errorWallet] }} 扩展 ↗
        </a>
      </div>
      <button type="button" class="popover-close" @click="clearWalletError" aria-label="关闭提示">×</button>
    </div>
  </div>
</template>
