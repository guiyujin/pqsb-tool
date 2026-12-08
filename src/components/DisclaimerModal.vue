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
        <span class="badge warn">使用须知</span>
        <h2 id="disclaimer-title">实验性工具风险提示</h2>
        <p class="modal-lead">
          使用 Quantum Inscriptions（Bitcoin 主网）前，请确认以下事项：
        </p>
        <ul class="modal-list">
          <li>
            <strong>实验性协议：</strong>基于开源 <code>EspressoSystems/PQSB</code> 方案，脚本与前端未经第三方审计，建议先用小额测试。
          </li>
          <li>
            <strong>密钥独立备份：</strong>PQSB 金库文件（<code>lock.json</code>）在浏览器本地生成，<strong>与钱包助记词无关</strong>，付款前请下载保存。
          </li>
          <li>
            <strong>链上风险自负：</strong>交易一旦广播不可逆；因丢失密钥、参数或费率设置及网络拥堵造成的资产损失需自行承担。
          </li>
        </ul>

        <label class="modal-check">
          <input v-model="agreed" type="checkbox" />
          <span>我已知晓本工具属实验性质并自行承担使用风险</span>
        </label>

        <button type="button" class="btn-primary" :disabled="!agreed" @click="accept">
          同意并继续 →
        </button>
      </section>
    </div>
  </Teleport>
</template>
