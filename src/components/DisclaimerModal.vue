<script setup lang="ts">
import { onMounted, ref } from 'vue'

const STORAGE_KEY = 'pqsb.disclaimerAccepted.v1'

const open = ref(false)
const agreed = ref(false)

onMounted(() => {
  try {
    if (localStorage.getItem(STORAGE_KEY) !== '1') {
      open.value = true
    }
  } catch {
    open.value = true
  }
})

function accept() {
  if (!agreed.value) return
  try {
    localStorage.setItem(STORAGE_KEY, '1')
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  open.value = false
}

function reopen() {
  agreed.value = false
  open.value = true
}

defineExpose({ reopen })
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" role="presentation">
      <section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="disclaimer-title">
        <span class="badge warn">IMPORTANT NOTICE · 使用前必读</span>
        <h2 id="disclaimer-title">实验性工具与风险免责声明</h2>
        <p class="modal-lead">
          在继续使用 Quantum Inscriptions（Bitcoin 主网）前，请认真阅读并确认以下事项：
        </p>
        <ul class="modal-list">
          <li>
            <strong>实验性协议，未经审计：</strong>本工具基于开源 <code>EspressoSystems/PQSB</code> 实验性密码学方案，相关脚本与前端代码未经第三方安全审计，请先用小额测试验证。
          </li>
          <li>
            <strong>非投资与交易建议：</strong>本页面仅提供链上铭刻与金库构建技术工具，所展示的费率、算力与安全档位估算不构成任何投资、财务或交易建议。
          </li>
          <li>
            <strong>请认真阅读每一步操作引导：</strong>PQSB 金库密钥文件（<code>lock.json</code>）在浏览器本地随机生成，<strong>与你的钱包助记词无关</strong>。付款前务必下载并离线备份 <code>lock.json</code> 与订单恢复包。
          </li>
          <li>
            <strong>资产损失概不负责：</strong>因未备份或丢失密钥文件、误改参数、超低费率导致打包延迟、网络拥堵或第三方验证规则造成的 BTC 及铭文资产损失，均由使用者自行承担，本工具及开发者概不负责。
          </li>
        </ul>

        <label class="modal-check">
          <input v-model="agreed" type="checkbox" />
          <span>我已认真阅读上述说明，理解本工具属实验性质并自愿承担全部使用风险</span>
        </label>

        <button type="button" class="btn-primary" :disabled="!agreed" @click="accept">
          我已知晓风险并同意使用 →
        </button>
      </section>
    </div>
  </Teleport>
</template>
