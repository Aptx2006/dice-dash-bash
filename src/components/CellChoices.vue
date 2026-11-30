<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { Cell, GameState } from '../game/types.ts'
import { sameCell } from '../game/types.ts'
import { TOOLS } from '../game/tools.ts'
import { cellToolTargets, inspectCellTool, parseCellCoordinates } from '../game/cellPreview.ts'
const props = defineProps<{ state: GameState; playerId: string; uid: number; target: Cell | null }>()
const emit = defineEmits<{ select: [cell: Cell]; confirm: []; cancel: [] }>()
const card = computed(() => props.state.players.find(player => player.id === props.playerId)?.hand.find(card => card.uid === props.uid))
const name = computed(() => card.value ? TOOLS[card.value.toolId].name : '道具')
const x = ref<string | number>(''), y = ref<string | number>(''), error = ref('')
watch(() => props.target, target => { if (target) { x.value = String(target.x); y.value = String(target.y); error.value = '' } }, { immediate: true })
const preview = computed(() => {
  const draft = parseCellCoordinates(x.value, y.value)
  return props.target && draft && sameCell(draft, props.target) ? inspectCellTool(props.state, props.playerId, props.uid, props.target) : null
})
watch([x, y], () => { error.value = '' })
function selectCoordinates() {
  const cell = parseCellCoordinates(x.value, y.value)
  if (!cell || !cellToolTargets(props.state, props.playerId, props.uid).some(target => sameCell(target, cell))) {
    error.value = '请输入合法的整数坐标，或在棋盘点击高亮地块。'; return
  }
  error.value = ''; emit('select', cell)
}
</script>

<template>
  <section class="cell-choices" aria-label="格子道具预览" @keydown.esc.stop.prevent="emit('cancel')">
    <header><strong>{{ name }} · 选格后确认</strong><button type="button" @click="emit('cancel')">取消</button></header>
    <form @submit.prevent="selectCoordinates" novalidate>
      <label>横坐标<input v-model="x" type="number" min="0" :max="state.width - 1" step="1" inputmode="numeric" aria-label="目标横坐标" /></label>
      <label>纵坐标<input v-model="y" type="number" min="0" :max="state.height - 1" step="1" inputmode="numeric" aria-label="目标纵坐标" /></label>
      <button type="submit">预览落点</button>
    </form>
    <p v-if="error" role="alert" class="warning">{{ error }}</p>
    <div v-if="preview" class="cell-result" aria-live="polite">
      <strong>目标 ({{ preview.target.x }},{{ preview.target.y }}) · {{ preview.terrain }}</strong>
      <p>自己结算至 ({{ preview.actorDestination.x }},{{ preview.actorDestination.y }})<span v-if="preview.finished"> · 抵达终点</span><span v-if="preview.boardChanged"> · 场上地形或实体会改变</span></p>
      <p v-if="preview.endsTurn">使用后会交出本回合。</p>
      <p v-for="change in preview.changes.filter(change => change.playerId !== playerId)" :key="change.playerId">{{ state.players.find(player => player.id === change.playerId)?.name }}至 ({{ change.to.x }},{{ change.to.y }})<span v-if="change.finished"> · 抵达终点</span></p>
      <p v-for="warning in preview.warnings" :key="warning" class="warning">{{ warning }}</p>
      <button type="button" class="confirm-cell" :class="{ danger: preview.warnings.length }" :aria-label="`确认使用${name}，目标(${preview.target.x},${preview.target.y})`" @click="emit('confirm')">确认使用{{ name }}</button>
    </div>
    <p v-else>点击棋盘高亮格，或输入坐标查看预计结算。坐标从0开始；预览和取消不耗牌。</p>
    <p v-if="preview" class="footnote">可以改选其他格；确认才消耗此牌，执行时仍会校验最新局面。</p>
  </section>
</template>

<style scoped>
.cell-choices { position:absolute;z-index:5;bottom:.9rem;left:50%;transform:translateX(-50%);width:min(470px,calc(100% - 1.8rem));max-height:calc(100% - 4rem);overflow-y:auto;overscroll-behavior:contain;padding:.65rem .75rem;background:rgba(255,250,240,.97);border:1px solid var(--line-strong);border-radius:16px;box-shadow:0 10px 30px #2c355022; }
header { display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:.5rem;position:sticky;top:-.65rem;background:var(--panel);z-index:1; } strong { font-size:.76rem; } header button { background:transparent;border:0;color:var(--ink-dim);padding:.35rem; }
form { display:flex;gap:.4rem;align-items:end;flex-wrap:wrap; } label { display:grid;gap:.15rem;font-size:.65rem;color:var(--ink-dim);flex:1;min-width:60px; } input { width:100%;min-width:0;padding:.35rem .45rem;border:1px solid var(--line-strong);border-radius:7px;background:white;color:var(--ink);font:inherit;font-size:.8rem; } button { cursor:pointer;font-family:inherit; } form button,.confirm-cell { border:1px solid #b8c8a9;background:#e5f2df;border-radius:9px;color:var(--ink);padding:.4rem .65rem;font-size:.72rem; }
.cell-result { margin-top:.5rem;padding-top:.45rem;border-top:1px solid var(--line); } p { font-size:.67rem;line-height:1.5;margin:.35rem 0;color:var(--ink-dim); }.warning { color:#9a4e27; }.danger { background:#fff0e3;border-color:#daa46e; }.footnote { font-size:.6rem; } .confirm-cell { margin-top:.2rem; } button:focus-visible,input:focus-visible { outline:3px solid var(--gold);outline-offset:2px; }
@media(max-height:480px) { .cell-choices { bottom:.4rem;padding:.4rem; } header { top:-.4rem;margin-bottom:.2rem; }.footnote { display:none; } }
</style>
