<script setup lang="ts">
import { ref, watch } from 'vue'
import type { InscriptionPreview } from '../recent-blocks'

const props = withDefaults(
  defineProps<{
    preview?: InscriptionPreview | null | 'unavailable'
    emptyLabel?: string
    size?: 'sm' | 'lg'
    delegateLink?: boolean
    inlineDelegate?: boolean
  }>(),
  {
    size: 'sm',
    delegateLink: true,
  },
)

const delegateFrame = ref<HTMLElement | null>(null)
const delegateVisible = ref(false)
watch(delegateFrame, (element, _, onCleanup) => {
  delegateVisible.value = false
  if (!element) return
  const observer = new IntersectionObserver(([entry]) => {
    delegateVisible.value = entry?.isIntersecting ?? false
  })
  observer.observe(element)
  onCleanup(() => observer.disconnect())
})
</script>

<template>
  <div class="insc-preview" :class="[size, { empty: !preview || preview === 'unavailable' }]">
    <template v-if="preview && preview !== 'unavailable'">
      <div v-if="preview.kind === 'image'" class="insc-thumb">
        <img :src="preview.src" alt="铭文图片预览" loading="lazy" />
      </div>
      <div v-else-if="preview.kind === 'text'" class="insc-text-card">
        <span class="insc-tag">TEXT / JSON</span>
        <p>{{ preview.text }}</p>
      </div>
      <div v-else-if="preview.kind === 'delegate'" class="insc-delegate">
        <div v-if="inlineDelegate && preview.inscriptionId" ref="delegateFrame" class="insc-delegate-frame">
          <iframe v-if="delegateVisible"
            :src="`https://a.0rdinals.com/content/${preview.inscriptionId}`"
            title="委托铭文预览" sandbox="allow-scripts" referrerpolicy="no-referrer" tabindex="-1" />
        </div>
        <span class="insc-tag">委托铭文</span>
        <a v-if="delegateLink" :href="`https://ordinals.com/inscription/${preview.inscriptionId ?? preview.delegateId}`"
          target="_blank" rel="noopener noreferrer" :title="`内容来源：${preview.delegateId}`">
          {{ preview.inscriptionId ? '查看铭文 ↗' : '查看委托内容 ↗' }}
        </a>
      </div>
      <div v-else class="insc-file-card">
        <span class="insc-tag">{{ preview.mime }}</span>
      </div>
    </template>
    <div v-else class="insc-empty">
      <span v-if="preview === 'unavailable'">预览暂不可用</span>
      <span v-else-if="preview === undefined">正在读取铭文…</span>
      <span v-else>{{ props.emptyLabel || '未识别到内联铭文' }}</span>
    </div>
  </div>
</template>

<style scoped>
.insc-preview {
  display: flex;
  align-items: center;
  min-width: 0;
}

.insc-thumb {
  width: 52px;
  height: 52px;
  border-radius: 8px;
  background: #050809;
  border: 1px solid var(--border-strong);
  display: grid;
  place-items: center;
  overflow: hidden;
  flex: none;
}

.insc-preview.lg .insc-thumb {
  width: 96px;
  height: 96px;
  border-radius: 10px;
}

.insc-thumb img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  image-rendering: pixelated;
}

.insc-text-card {
  width: 100%;
  min-width: 0;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
}

.insc-text-card p {
  margin: 4px 0 0;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.5;
  color: var(--text);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.insc-preview.lg .insc-text-card p {
  -webkit-line-clamp: 6;
}

.insc-tag {
  display: inline-block;
  font: 700 10px var(--mono);
  letter-spacing: 0.06em;
  color: var(--accent);
  background: var(--accent-dim);
  padding: 2px 6px;
  border-radius: 4px;
}

.insc-delegate {
  width: 100%;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.insc-delegate-frame {
  width: 100%;
  aspect-ratio: 1;
  overflow: hidden;
  border-radius: 8px;
  background: var(--bg);
}

.insc-delegate-frame iframe {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  pointer-events: none;
}

.insc-delegate a {
  color: var(--accent);
  font-size: 12px;
}

.insc-file-card, .insc-empty {
  font-size: 12px;
  color: var(--muted);
}
</style>
