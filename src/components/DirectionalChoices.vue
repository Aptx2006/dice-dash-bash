<script setup lang="ts">
import { computed } from 'vue'
import type { Dir, GameState } from '../game/types.ts'
import { DIRS, DIR_LABEL, sameCell, type Cell } from '../game/types.ts'
import { TOOLS } from '../game/tools.ts'
import { activePlayer, towCandidates } from '../game/engine.ts'
import { inspectDirectionalTool, type DirectionalPreview } from '../game/directionalPreview.ts'

const props = defineProps<{ state: GameState; playerId: string; uid: number; targetId?: string | null; targetCell?: Cell | null }>()
const emit = defineEmits<{ choose: [dir: Dir]; target: [id: string]; back: []; cancel: [] }>()
const card = computed(() => activePlayer(props.state).hand.find(card => card.uid === props.uid)!)
const tool = computed(() => TOOLS[card.value.toolId])
const picking = computed(() => card.value.toolId === 'tow' && !props.targetId)
const candidates = computed(() => picking.value ? towCandidates(props.state)
  .filter(p => !props.targetCell || sameCell(p.cell, props.targetCell)) : [])
const seat = (id: string) => props.state.players.findIndex(p => p.id === id) + 1
const target = computed(() => props.state.players.find(player => player.id === props.targetId))
const choices = computed(() => picking.value ? [] : DIRS.map(dir => ({ dir,
  preview: inspectDirectionalTool(props.state, props.playerId, props.uid, dir, props.targetId ?? undefined),
})))
const arrows: Record<Dir, string> = { up: '↑', right: '→', down: '↓', left: '←' }
function summary(preview: DirectionalPreview) {
  const changes = preview.changes.map(change => `${change.playerId === props.playerId ? '自己' : props.state.players.find(player => player.id === change.playerId)?.name ?? '目标'}到(${change.to.x},${change.to.y})${change.finished ? '，抵达终点' : ''}`)
  if (preview.boardChanged) changes.push('地形或场上实体会改变')
  return changes.length ? changes.join('；') : '未改变棋子或地形，仍会消耗此牌'
}
</script>

<template>
  <section class="directional-choices" :aria-label="picking ? '选择牵引目标' : '道具效果预览'">
    <header>
      <strong>{{ tool.name }} · {{ picking ? (targetCell ? '选择同格玩家' : '先选择目标') : target ? `${seat(target.id)}号 ${target.name}，再选方向` : '先看效果，再选方向' }}</strong>
      <span>
        <button v-if="target || targetCell" type="button" @click="emit('back')">{{ target ? '重选目标' : '查看所有目标' }}</button>
        <button type="button" @click="emit('cancel')">取消</button>
      </span>
    </header>
    <div v-if="picking" class="target-list">
      <button v-for="player in candidates" :key="player.id" type="button" @click="emit('target', player.id)">
        <b :style="{ borderColor: player.pieceColor }">{{ seat(player.id) }}</b>{{ player.name }}
        <small v-if="!targetCell">({{ player.cell.x }},{{ player.cell.y }})</small>
      </button>
      <p v-if="!candidates.length">目前没有合法牵引目标，可以取消后使用其他牌。</p>
    </div>
    <div v-else class="directional-grid">
      <button v-for="{ dir, preview } in choices" :key="dir" type="button" :disabled="!preview" :class="{ danger: !!preview?.warnings.length }"
        :aria-label="`向${DIR_LABEL[dir]}使用${tool.name}，${preview ? summary(preview) + (preview.warnings.length ? '；' + preview.warnings.join('；') : '') : '没有合法落点'}`"
        @click="emit('choose', dir)">
        <span class="arrow" aria-hidden="true">{{ arrows[dir] }}</span><span><strong>向{{ DIR_LABEL[dir] }}</strong><small>{{ preview ? summary(preview) : '没有合法落点' }}</small><small v-for="warning in preview?.warnings" :key="warning" class="warning">{{ warning }}</small></span>
      </button>
    </div>
    <p v-if="!picking">显示本步预计结算结果；点方向即消耗卡牌。坐标从0开始，随机奖励牌面在执行时抽取。</p>
  </section>
</template>

<style scoped>
.target-list button { display: flex; align-items: center; gap: .3rem; overflow-wrap: anywhere; }
.target-list b { flex: none; border: 3px solid; border-radius: 50%; width: 1.55rem; line-height: 1.18rem; background: white; }
.directional-choices { position: absolute; z-index: 5; bottom: .9rem; left: 50%; transform: translateX(-50%); width: min(490px, calc(100% - 1.8rem)); max-height: min(340px, 60%); overflow-y: auto; overscroll-behavior: contain; padding: .65rem .75rem; background: rgba(255,250,240,.97); border: 1px solid var(--line-strong); border-radius: 16px; box-shadow: 0 10px 30px #2c355022; }
header { display: flex; align-items: center; justify-content: space-between; gap: .4rem; margin-bottom: .5rem; font-size: .76rem; } header strong { min-width: 0; overflow-wrap: anywhere; } header > span { display: flex; flex: none; } header button { border: none; background: transparent; color: var(--ink-dim); padding: .3rem; font-size: .7rem; }
.directional-grid { display: grid; grid-template-columns: 1fr 1fr; gap: .4rem; }.directional-grid > button { display: flex; text-align: left; gap: .5rem; align-items: center; background: #f1f5e8; border: 1px solid #c4cdb7; border-radius: 10px; color: var(--ink); padding: .5rem; min-width: 0; }.directional-grid > button.danger { background: #fff0e3; border-color: #daa46e; }.directional-grid > button:disabled { background: #eee9de; border-color: #d9d1c4; }
.arrow { font-size: 1.3rem; flex: none; }.directional-grid strong, .directional-grid small { display: block; font-size: .72rem; line-height: 1.5; overflow-wrap: anywhere; }.directional-grid small { font-size: .65rem; color: var(--ink-dim); }.directional-grid .warning { color: #9a4e27; }
p { margin: .5rem 0 0; font-size: .65rem; line-height: 1.6; color: var(--ink-dim); }.target-list { display: flex; flex-wrap: wrap; gap: .4rem; }.target-list button { border: 1px solid var(--line-strong); background: #f1f5e8; color: var(--ink); border-radius: 9px; padding: .55rem .7rem; font: inherit; font-size: .78rem; }.target-list small { color: var(--ink-dim); }
@media (max-height: 480px) { .directional-choices { bottom: .4rem; max-height: calc(100% - 3.5rem); padding: .4rem; } .directional-grid > button { padding: .3rem; } }
</style>
