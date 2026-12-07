<script setup lang="ts">
import type { InscriptionPreview } from '../recent-blocks'

defineProps<{ preview?: InscriptionPreview | null | 'unavailable'; emptyLabel?: string }>()
</script>

<template>
  <img v-if="preview && preview !== 'unavailable' && preview.kind === 'image'" class="preview-image"
    :src="preview.src" width="64" height="64" alt="铭文图片预览" loading="lazy">
  <p v-else-if="preview && preview !== 'unavailable' && preview.kind === 'text'" class="preview-text">{{ preview.text }}</p>
  <p v-else class="preview-status">
    {{ preview === 'unavailable' ? '预览暂不可用'
      : preview ? preview.mime : preview === undefined ? '正在读取铭文…' : (emptyLabel || '入库交易未识别到铭文内容') }}
  </p>
</template>

<style scoped>
.preview-image { display: block; margin-top: 8px; border-radius: 5px; object-fit: contain; background: var(--surface); }
.preview-status { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.preview-text {
  margin: 8px 0 0;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  font-size: 13px;
}
</style>
