<script setup lang="ts">
import type { DeliveryPhase } from '../network/commandDelivery.ts'
defineProps<{ phase: DeliveryPhase; connected: boolean }>()
defineEmits<{ recover: [] }>()
</script>

<template>
  <aside v-if="['checking', 'retrying', 'uncertain'].includes(phase)" class="delivery-notice" role="status" aria-live="polite" aria-label="联机操作确认">
    <strong>{{ phase === 'uncertain' ? '这次操作还未确认' : phase === 'checking' ? '正在核对操作回执…' : '正在恢复原操作…' }}</strong>
    <p>{{ phase === 'uncertain' ? '暂时无法确认结果，已停止自动重试。核对期间不会发送其他出牌；恢复连接后可继续核对，或离开房间。' : '可能只是确认响应丢失，正在读取最新局面；不会重复扣牌或连续结束阶段。' }}</p>
    <button v-if="phase === 'uncertain'" type="button" class="pill-button mint" :disabled="!connected" @click="$emit('recover')">{{ connected ? '核对并恢复操作' : '等待连接恢复' }}</button>
  </aside>
</template>

<style scoped>
.delivery-notice { position: fixed; z-index: 180; top: 3.5rem; left: 50%; transform: translateX(-50%); width: min(410px, calc(100vw - 1.5rem)); padding: .8rem 1rem; border: 1px solid var(--line-strong); border-radius: 14px; background: var(--panel); color: var(--ink); box-shadow: var(--shadow-card); }
strong { font-size: .85rem; } p { margin: .4rem 0 0; font-size: .75rem; line-height: 1.6; color: var(--ink-dim); } button { margin-top: .65rem; }
</style>
