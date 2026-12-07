<script setup lang="ts">
import { ref } from 'vue'
import DisclaimerModal from './components/DisclaimerModal.vue'
import RecentBlocks from './components/RecentBlocks.vue'
import UniSatConnect from './components/UniSatConnect.vue'
import UniSatInscribe from './components/UniSatInscribe.vue'
import VaultManager from './components/VaultManager.vue'

type Tab = 'inscribe' | 'vaults' | 'blocks'

const activeTab = ref<Tab>('inscribe')
const disclaimerRef = ref<InstanceType<typeof DisclaimerModal> | null>(null)
const walletConnectRef = ref<InstanceType<typeof UniSatConnect> | null>(null)
</script>

<template>
  <div class="app-bg">
    <header class="topbar">
      <div class="shell topbar-inner">
        <div class="brand-group">
          <div class="brand">
            <img class="brand-mark" src="/codecat.svg" width="34" height="34" alt="">
            <div>
              <div class="brand-title">QUANTUM <em>INSCRIPTIONS</em></div>
              <div class="brand-sub">PQSB SegWit v0 · Bitcoin Mainnet</div>
            </div>
          </div>
          <div class="topbar-actions">
            <nav class="nav-tabs" aria-label="功能导航">
              <button type="button" :class="{ active: activeTab === 'inscribe' }" @click="activeTab = 'inscribe'">
                量子铭刻
              </button>
              <button type="button" :class="{ active: activeTab === 'vaults' }" @click="activeTab = 'vaults'">
                金库管理 / 解锁
              </button>
              <button type="button" :class="{ active: activeTab === 'blocks' }" @click="activeTab = 'blocks'">
                最近区块
              </button>
            </nav>
            <a class="promo-pill" href="https://codecat.fun/register?aff=PQSBTOOL"
              target="_blank" rel="noopener noreferrer">
              <strong>想使用 AI 自己实现试试？</strong>
              <span class="promo-arrow" aria-hidden="true">↗</span>
            </a>
          </div>
        </div>

        <UniSatConnect ref="walletConnectRef" />
      </div>
    </header>

    <main class="shell main-wrap">
      <section class="hero">
        <div class="hero-badge">ESPRESSO PQSB · BITCOIN MAINNET</div>
        <h1>Quantum <em>Inscriptions</em></h1>
        <p>
          无需比特币软分叉，在 <strong>Bitcoin 主网</strong> 将 Ordinals 铭文直接铭刻进 <strong>PQSB P2WSH 抗量子哈希金库</strong>。浏览器本地生成密钥，UniSat / OKX 钱包直连付款，零平台服务费。
        </p>
      </section>

      <UniSatInscribe v-show="activeTab === 'inscribe'" @connect-wallet="walletConnectRef?.openChooser()"
        @open-vaults="activeTab = 'vaults'" />
      <VaultManager v-if="activeTab === 'vaults'" />
      <RecentBlocks v-if="activeTab === 'blocks'" />

      <footer class="footer">
        <div class="footer-links">
          <a href="https://github.com/guiyujin/pqsb-tool" target="_blank" rel="noopener noreferrer">项目源码（GitHub）↗</a>
          <a href="https://github.com/EspressoSystems/PQSB" target="_blank" rel="noopener noreferrer">EspressoSystems/PQSB ↗</a>
          <a href="https://docs.ordinals.com/inscriptions.html" target="_blank" rel="noopener noreferrer">Ordinals 规范 ↗</a>
          <a href="https://mempool.space" target="_blank" rel="noopener noreferrer">Mempool.space ↗</a>
          <button type="button" class="text-link" @click="disclaimerRef?.reopen()">免责声明</button>
        </div>
        <span class="footer-warn">实验性密码学协议（未经审计）· 妥善备份 lock.json，先小额验证再用于高价值资产</span>
      </footer>
    </main>
    <DisclaimerModal ref="disclaimerRef" />
  </div>
</template>
