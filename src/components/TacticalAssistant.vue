<script setup lang="ts">
import { readLocalSuggestion } from '../agent/readAiResponse.ts'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { DIR_LABEL, DIRS, sameCell, type Cell, type Dir, type GameState } from '../game/types.ts'
import { isTacticalMissingDetail, type TacticalRunEvent, type TacticalRunResult, type TacticalRunStatus } from '../agent/types.ts'
import { activePlayer } from '../game/engine.ts'
import { parseCellCoordinates } from '../game/cellPreview.ts'
import { createTacticalSnapshot, inspectTacticalAction, listTacticalActions, noActionHint, tacticalSnapshotKey } from '../game/tactical.ts'
import { createTacticalConfirmation, resolveTacticalConfirmation, authorizeTacticalConfirmation, type TacticalConfirmation } from '../game/tacticalConfirmation.ts'
import { remoteTurnRemainingMs } from '../game/turnClock.ts'
import type { RemoteGameControls } from '../network/types.ts'
import { createTacticalSession, tacticalConfirmationSeconds, tacticalFailureMessage, tacticalFollowUpGoal, tacticalWaitMs, TACTICAL_GOAL_MAX_LENGTH, TACTICAL_PAGE_WAIT_MS, TACTICAL_TURN_RESERVE_MS } from '../agent/tacticalSession.ts'

const props = defineProps<{ state: GameState; myId: string; canInteract: boolean; localTurnSeconds?: number; remote?: RemoteGameControls }>()
const emit = defineEmits<{ applied: []; landingPreview: [cell: Cell | null] }>()
const open = ref(false)
const toggleButton = ref<HTMLButtonElement | null>(null)
const goal = ref('尽快接近终点')
const analyzedGoal = ref('')
const followUpDirection = ref<Dir | null>(null)
const followUpX = ref<string | number>('')
const followUpY = ref<string | number>('')
const loading = ref(false)
const applying = ref(false)
const feedback = ref('')
const run = shallowRef<TacticalRunResult | null>(null)
const confirmation = ref<TacticalConfirmation | null>(null)
const previewedConfirmation = shallowRef<TacticalConfirmation | null>(null)
const currentTime = () => Date.now() + (props.remote?.serverOffsetMs ?? 0)
const now = ref(currentTime())
const turnReserveSeconds = TACTICAL_TURN_RESERVE_MS / 1000
const shortTurnMessage = '回合时间不足，已停止分析。你可以继续出牌。'
function turnRemainingMs(serverNow = currentTime()) {
  if (props.remote) return remoteTurnRemainingMs(props.remote.deadlineAt, props.remote.timerHoldUntil, serverNow)
  return props.localTurnSeconds === undefined ? null : props.localTurnSeconds * 1000
}
const remainingTurnMs = computed(() => turnRemainingMs(Math.max(now.value, currentTime())))
const lowOnTime = computed(() => tacticalWaitMs(remainingTurnMs.value) === 0)
const goals = ['尽快接近终点', '优先避开危险', '比较可用移动方案']
const labels: Record<TacticalRunStatus, string> = {
  awaiting_confirmation: '有一个行动建议', no_actions: '暂无可分析行动', unavailable: '助手暂时不可用',
  needs_input: '请补充目标信息', unsupported: '该目标暂不支持',
  failed: '本次分析未完成', step_limit: '已达到分析步数上限', timeout: '分析已超时', cancelled: '已取消分析',
}
const session = createTacticalSession()
let requestTimer: ReturnType<typeof setTimeout> | undefined
let clockTimer: ReturnType<typeof setInterval> | undefined
let requestedKey = ''
const currentKey = computed(() => tacticalSnapshotKey(props.state))
const eligible = computed(() => props.canInteract && props.state.phase === 'action' && !props.state.pendingReward && activePlayer(props.state).id === props.myId)
const missing = computed(() => {
  const detail = run.value?.missing
  return detail && eligible.value && requestedKey === currentKey.value && goal.value.trim() === analyzedGoal.value ? detail : undefined
})
const followUpActions = computed(() => {
  if (!missing.value) return []
  const kind = { move_direction: 'move', blink_target: 'blink', teleport_target: 'teleport' }[missing.value]
  return listTacticalActions(props.state, props.myId).filter(action => action.kind === kind)
})
const followUpDirections = computed(() => DIRS.filter(dir => followUpActions.value.some(action => action.dir === dir)))
const followUpCell = computed(() => parseCellCoordinates(followUpX.value, followUpY.value))
const followUpGoal = computed(() => {
  const cell = followUpCell.value
  const action = missing.value === 'move_direction'
    ? followUpActions.value.find(action => action.dir === followUpDirection.value)
    : followUpActions.value.find(action => cell && action.target && sameCell(cell, action.target))
  return action ? tacticalFollowUpGoal(analyzedGoal.value, action) : ''
})
const pending = computed(() => confirmation.value?.status === 'pending')
const collapsedStatus = computed(() => applying.value ? '确认中' : loading.value ? '分析中'
  : pending.value ? '待确认' : run.value ? '查看结果' : feedback.value ? '查看状态' : '')
const inspection = computed(() => pending.value && confirmation.value
  ? inspectTacticalAction(props.state, props.myId, confirmation.value.actionId) : null)
const secondsLeft = computed(() => tacticalConfirmationSeconds(confirmation.value?.expiresAt ?? 0,
  Math.max(now.value, currentTime()), remainingTurnMs.value))
const landing = computed(() => {
  const preview = inspection.value
  return eligible.value && secondsLeft.value && preview && !sameCell(preview.from, preview.to) ? preview.to : null
})
const boardLanding = computed(() => !open.value && previewedConfirmation.value === confirmation.value ? landing.value : null)
watch(boardLanding, cell => emit('landingPreview', cell))
const citedSources = computed(() => run.value?.sources.filter(source => run.value?.proposal?.sourceIds.includes(source.id)) ?? [])
const needsRoll = computed(() => !props.state.finished && props.state.phase === 'turnStart'
  && activePlayer(props.state).id === props.myId && !props.state.pendingReward
  && (!props.remote || (props.remote.connected && !props.remote.busy && !props.remote.pauseReason)))
const availability = computed(() => {
  if (props.state.finished) return '本局已经结束，开始新对局后再来分析。'
  if (props.remote && !props.remote.connected) return '房间连接中断，重新连接后再分析。'
  if (props.remote?.pauseReason) return props.remote.pauseReason
  if (props.remote?.busy) return '正在等待服务端确认操作。'
  if (activePlayer(props.state).id !== props.myId) return '等待其他选手完成回合。'
  if (props.state.pendingReward) return '先选好奖励，再分析接下来的行动。'
  if (props.state.phase !== 'action') return '投骰进入行动阶段后，可以请助手比较下一步。'
  if (!props.canInteract) return '等待当前动画播放完毕。'
  if (lowOnTime.value && !pending.value) return `回合只剩${turnReserveSeconds}秒以内，请继续出牌。`
  return '分析移动、冲刺、瞬步与瞬移。你确认后才会出牌。'
})

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-response')
  return value as Record<string, unknown>
}
function text(value: unknown, max: number): value is string { return typeof value === 'string' && value.length <= max }
function count(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 }
function readRun(value: unknown): TacticalRunResult {
  const result = record(value)
  if (typeof result.status !== 'string' || !Object.hasOwn(labels, result.status) || !text(result.reason, 2000) ||
    !text(result.runId, 100) || !text(result.model, 100) || !count(result.steps) || !count(result.elapsedMs) ||
    !Array.isArray(result.sources) || result.sources.length > 24 || !Array.isArray(result.events) || result.events.length > 100) throw new Error('invalid-response')
  const sources = result.sources.map(value => {
    const source = record(value)
    if (!text(source.id, 100) || !text(source.title, 300) || !text(source.text, 10000) || !text(source.source, 300) ||
      !Array.isArray(source.sourceLines) || source.sourceLines.length !== 2 || !source.sourceLines.every(count)) throw new Error('invalid-source')
    return source as unknown as TacticalRunResult['sources'][number]
  })
  const events = result.events.map(value => {
    const event = record(value)
    if (!count(event.id) || !count(event.step) || !count(event.durationMs) || !text(event.time, 100) ||
      !['model', 'tool', 'validation', 'stop'].includes(String(event.kind)) || !['ok', 'error'].includes(String(event.status)) ||
      !text(event.title, 300) || !text(event.detail, 5000) || (event.toolName !== undefined && !text(event.toolName, 100)) ||
      (event.errorCode !== undefined && !text(event.errorCode, 100))) throw new Error('invalid-event')
    return event as unknown as TacticalRunEvent
  })
  let proposal: TacticalRunResult['proposal']
  if (result.status === 'awaiting_confirmation') {
    const p = record(result.proposal)
    const sourceIds = new Set(sources.map(source => source.id))
    if (!text(p.actionId, 200) || !p.actionId || !text(p.label, 300) || !text(p.reason, 2000) || !p.reason.trim() ||
      !count(p.expiresAt) || !Array.isArray(p.sourceIds) || p.sourceIds.length > 5 || !p.sourceIds.every(id => text(id, 100) && sourceIds.has(id))) throw new Error('invalid-proposal')
    proposal = p as unknown as TacticalRunResult['proposal']
  }
  let usage: TacticalRunResult['usage'] = null
  if (result.usage != null) {
    const u = record(result.usage)
    if (![u.prompt_tokens, u.completion_tokens, u.total_tokens].every(count)) throw new Error('invalid-usage')
    usage = u as unknown as TacticalRunResult['usage']
  }
  const missing = result.missing
  if (missing !== undefined && (result.status !== 'needs_input' || !isTacticalMissingDetail(missing))) throw new Error('invalid-clarification')
  return { runId: result.runId, status: result.status as TacticalRunStatus, reason: result.reason, model: result.model,
    steps: result.steps, elapsedMs: result.elapsedMs, sources, events, proposal, usage, missing }
}

function stopWaiting(message: string) {
  session.cancel()
  clearTimeout(requestTimer)
  loading.value = false
  feedback.value = message
}

function revokePending() {
  const result = run.value
  const current = confirmation.value
  if (!pending.value || applying.value || !props.remote || !result?.proposal || !current) return
  void props.remote.discardSuggestion(result.runId).catch(() => {
    if (run.value === result && confirmation.value === current) {
      feedback.value = '本页已撤下建议，未收到服务器撤销回执。原建议最迟将在有效期结束时失效。'
    }
  })
}

function discard() {
  if (!confirmation.value || applying.value) return
  revokePending()
  feedback.value = resolveTacticalConfirmation(confirmation.value, 'reject', props.state, props.myId, props.canInteract).message
}

function close() {
  if (!open.value) return
  if (loading.value) stopWaiting('已取消分析。')
  if (pending.value) discard()
  open.value = false
  toggleButton.value?.focus({ preventScroll: true })
}

function minimize() {
  open.value = false
  toggleButton.value?.focus({ preventScroll: true })
}

function showLanding() {
  if (!landing.value) return
  previewedConfirmation.value = confirmation.value
  minimize()
}

function onPanelKeydown(event: KeyboardEvent) {
  if (!open.value || event.key !== 'Escape' || event.isComposing) return
  // 开关和棋盘都可能持有焦点；先关闭助手，避免同一次按键继续清除棋盘选牌。
  event.preventDefault()
  event.stopPropagation()
  close()
}

async function analyze() {
  if (loading.value || applying.value || !eligible.value) return
  const waitMs = tacticalWaitMs(turnRemainingMs())
  if (!waitMs) { feedback.value = `回合只剩${turnReserveSeconds}秒以内，请继续出牌。`; return }
  const input = goal.value.trim()
  if (!input || input.length > TACTICAL_GOAL_MAX_LENGTH) { feedback.value = '请用1至120字描述你的目标。'; return }
  if (!listTacticalActions(props.state, props.myId).length) { feedback.value = noActionHint(props.state, props.myId); return }
  if (pending.value) discard()
  run.value = null
  followUpDirection.value = null
  followUpX.value = ''
  followUpY.value = ''
  confirmation.value = null
  feedback.value = ''
  requestedKey = currentKey.value
  analyzedGoal.value = input
  const snapshot = createTacticalSnapshot(props.state, props.myId)
  const request = session.begin(input, requestedKey)
  loading.value = true
  const waitUntil = performance.now() + waitMs
  const expiryMessage = () => waitMs < TACTICAL_PAGE_WAIT_MS || !tacticalWaitMs(turnRemainingMs())
    ? shortTurnMessage : tacticalFailureMessage(undefined, true)
  requestTimer = setTimeout(() => {
    if (!session.expire(request)) return
    loading.value = false
    feedback.value = expiryMessage()
  }, waitMs)
  try {
    let body: unknown
    if (props.remote) body = await props.remote.suggest(request.goal, request.signal)
    else {
      const response = await fetch('/api/agent/tactical', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot, playerId: props.myId, goal: request.goal }), signal: request.signal,
      })
      body = await readLocalSuggestion(response)
    }
    if (!session.owns(request)) return
    if (performance.now() >= waitUntil || !tacticalWaitMs(turnRemainingMs())) { stopWaiting(expiryMessage()); return }
    const result = readRun(body)
    if (request.snapshotKey !== currentKey.value || !eligible.value) { feedback.value = '局面已经改变，请重新分析。'; return }
    run.value = result
    if (result.proposal && result.status === 'awaiting_confirmation') {
      confirmation.value = createTacticalConfirmation(props.state, props.myId, result.proposal.actionId, request.snapshotKey, result.proposal.expiresAt, currentTime())
      if (!confirmation.value) feedback.value = '建议已过期或当前无法执行，请重新分析。'
    }
  } catch (error) {
    if (!session.owns(request)) return
    feedback.value = performance.now() >= waitUntil || !tacticalWaitMs(turnRemainingMs()) ? expiryMessage() : tacticalFailureMessage(error)
  } finally {
    if (session.finish(request)) { clearTimeout(requestTimer); loading.value = false }
  }
}

function analyzeFollowUp() {
  const next = followUpGoal.value
  if (!next || next.length > TACTICAL_GOAL_MAX_LENGTH || loading.value || applying.value || lowOnTime.value) return
  goal.value = next
  void analyze()
}

async function accept() {
  if (!confirmation.value || applying.value) return
  if (goal.value.trim() !== analyzedGoal.value) { invalidateChangedGoal(); return }
  if (turnRemainingMs() === 0 && pending.value) {
    confirmation.value.status = 'expired'
    feedback.value = '本回合已到时，建议已失效。'
    return
  }
  if (props.remote) {
    if (!run.value || run.value.proposal?.actionId !== confirmation.value.actionId) return
    const authorized = authorizeTacticalConfirmation(confirmation.value, 'accept', props.state, props.myId, props.canInteract, currentTime())
    feedback.value = authorized.message
    if (!authorized.ok) return
    applying.value = true
    try {
      const ok = await props.remote.applySuggestion(confirmation.value.actionId, run.value.runId)
      confirmation.value.status = ok ? 'applied' : 'stale'
      feedback.value = ok ? '服务端已执行确认的行动。' : '未能确认行动结果，请查看最新局面后再操作。'
      if (ok) emit('applied')
    } finally { applying.value = false }
    return
  }
  const result = resolveTacticalConfirmation(confirmation.value, 'accept', props.state, props.myId, props.canInteract)
  feedback.value = result.message
  if (result.ok) emit('applied')
}

function resultText(value: unknown): string {
  try {
    const output = JSON.stringify(value, null, 2) ?? ''
    return output.length > 1800 ? `${output.slice(0, 1800)}\n…` : output
  } catch { return '结果无法展示。' }
}

function invalidateChangedGoal() {
  if (loading.value) stopWaiting('目标已经修改，已取消原分析，请按新目标重新分析。')
  if (confirmation.value?.status === 'pending') {
    revokePending()
    confirmation.value.status = 'stale'
    feedback.value = '目标已经修改，原建议已失效。请按新目标重新分析。'
  }
}

watch(goal, value => {
  if (analyzedGoal.value && value.trim() !== analyzedGoal.value) invalidateChangedGoal()
}, { flush: 'sync' })

watch([currentKey, () => props.canInteract], () => {
  if ((loading.value || pending.value) && (requestedKey !== currentKey.value || !eligible.value)) {
    if (loading.value) stopWaiting('局面已经改变，已取消本次分析。')
    if (confirmation.value?.status === 'pending') { confirmation.value.status = 'stale'; feedback.value = '局面已经改变，请重新分析再执行。' }
  }
}, { flush: 'sync' })

watch(remainingTurnMs, remaining => {
  if (loading.value && !tacticalWaitMs(remaining)) stopWaiting(shortTurnMessage)
  if (pending.value && remaining === 0) {
    confirmation.value!.status = 'expired'
    feedback.value = '本回合已到时，建议已失效。'
  }
})

onMounted(() => {
  window.addEventListener('keydown', onPanelKeydown, true)
  clockTimer = setInterval(() => {
    now.value = currentTime()
    if (confirmation.value?.status === 'pending' && now.value >= confirmation.value.expiresAt) {
      confirmation.value.status = 'expired'
      feedback.value = '建议已过期，请按当前局面重新分析。'
    }
  }, 1000)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onPanelKeydown, true)
  session.cancel()
  clearTimeout(requestTimer)
  clearInterval(clockTimer)
  revokePending()
  if (confirmation.value?.status === 'pending') confirmation.value.status = 'rejected'
})
</script>

<template>
  <div class="tactical-assistant">
    <button ref="toggleButton" class="tactical-toggle" type="button" :aria-expanded="open" aria-controls="tactical-panel"
      :title="open ? '收起面板，保留当前分析和未确认建议' : '展开战术助手'" @click="open ? minimize() : open = true">
      <span aria-hidden="true">✦</span> 战术助手 <span v-if="loading" class="tactical-dot" aria-label="正在分析"></span>
      <small v-if="!open && collapsedStatus" class="tactical-collapsed-status" role="status">{{ boardLanding ? `预览 (${boardLanding.x}, ${boardLanding.y})` : collapsedStatus }}</small>
      <small v-if="!open && pending" class="tactical-collapsed-status" aria-hidden="true">{{ secondsLeft }}秒</small>
    </button>
    <section v-if="open" id="tactical-panel" class="tactical-panel" aria-label="战术助手">
      <header>
        <div><small>下一步怎么走</small><h2>战术助手</h2></div>
        <div class="tactical-window-actions">
          <button type="button" class="tactical-minimize" aria-label="收起战术助手，保留分析和建议" @click="minimize">收起</button>
          <button type="button" class="tactical-close" aria-label="关闭战术助手" title="取消分析并关闭；未确认建议将放弃" @click="close">×</button>
        </div>
      </header>
      <p class="tactical-availability">{{ availability }}</p>
      <button v-if="needsRoll" class="tactical-primary" type="button" @click="minimize">返回手牌，先投骰</button>
      <p class="tactical-session-note">未确认建议仅在当前页面有效，刷新或离开后请重新分析。</p>
      <p class="tactical-session-note">收起后分析继续；关闭或按Esc会取消分析并放弃未确认建议。</p>
      <form @submit.prevent="analyze">
        <label for="tactical-goal">这一步的目标</label>
        <div class="tactical-goals">
          <button v-for="item in goals" :key="item" type="button" :class="{ selected: goal === item }" :disabled="loading" @click="goal = item">{{ item }}</button>
        </div>
        <input id="tactical-goal" v-model="goal" :maxlength="TACTICAL_GOAL_MAX_LENGTH" :disabled="loading" placeholder="例如：优先避开危险" />
        <div class="tactical-buttons">
          <button v-if="loading" type="button" @click="stopWaiting('已取消分析，你可以继续出牌。')">取消分析</button>
          <button class="tactical-primary" type="submit" :disabled="loading || applying || !eligible || lowOnTime">{{ loading ? '正在比较行动…' : applying ? '正在执行…' : run ? '重新分析' : '分析当前局面' }}</button>
        </div>
      </form>
      <p v-if="run && analyzedGoal" class="tactical-analyzed-goal">本次分析目标：{{ analyzedGoal }}</p>
      <p v-if="loading" class="tactical-feedback" role="status">{{ remainingTurnMs === null
        ? '正在读取局面并查阅规则，最多等待45秒。你可以取消，或收起面板继续出牌。'
        : `正在分析，将预留${turnReserveSeconds}秒给你出牌。你可以取消或收起面板。` }}</p>
      <p v-if="feedback" class="tactical-feedback" role="status">{{ feedback }}</p>
      <div v-if="eligible && !loading && !applying && !pending && (feedback || run || lowOnTime)" class="tactical-buttons">
        <button type="button" @click="minimize">继续出牌</button>
      </div>
      <section v-if="pending && inspection && run?.proposal" class="tactical-proposal" aria-live="polite" aria-label="待确认的行动建议">
        <div class="tactical-proposal-heading"><strong>{{ inspection.action.label }}</strong><small>{{ secondsLeft }}秒内有效</small></div>
        <p>{{ run.proposal.reason }}</p>
        <p class="tactical-preview">{{ inspection.summary }}</p>
        <p v-for="warning in inspection.warnings" :key="warning" class="tactical-warning">{{ warning }}</p>
        <p class="tactical-confirm-copy">确认后将消耗对应手牌并执行这一步。</p>
        <div class="tactical-buttons">
          <button v-if="landing" type="button" title="在棋盘标记落点，保留待确认建议" @click="showLanding">查看落点</button>
          <button type="button" @click="discard">放弃</button>
          <button type="button" class="tactical-primary" :disabled="!eligible || !secondsLeft" @click="accept">确认执行</button>
        </div>
      </section>
      <p v-else-if="run && !feedback" class="tactical-feedback" role="status"><strong>{{ labels[run.status] }}</strong><br />{{ run.reason }}</p>
      <form v-if="missing && followUpActions.length" class="tactical-follow-up" aria-label="补充原目标" @submit.prevent="analyzeFollowUp">
        <div v-if="missing === 'move_direction'" class="tactical-goals" role="group" aria-label="可用移动方向">
          <button v-for="dir in followUpDirections" :key="dir" type="button" :class="{ selected: followUpDirection === dir }"
            :aria-pressed="followUpDirection === dir" @click="followUpDirection = dir">向{{ DIR_LABEL[dir] }}</button>
        </div>
        <div v-else class="tactical-coordinates">
          <label>X坐标<input v-model.number="followUpX" type="number" min="0" step="1" required /></label>
          <label>Y坐标<input v-model.number="followUpY" type="number" min="0" step="1" required /></label>
        </div>
        <p v-if="followUpGoal.length > TACTICAL_GOAL_MAX_LENGTH" class="tactical-session-note" role="status">补充后超过120字，请在目标框缩短描述并重新分析。</p>
        <p v-else-if="missing !== 'move_direction' && followUpX !== '' && followUpY !== '' && !followUpGoal" class="tactical-session-note" role="status">这个格子当前不可选，请输入其他坐标。</p>
        <div class="tactical-buttons">
          <button type="submit" class="tactical-primary" :disabled="!followUpGoal || followUpGoal.length > TACTICAL_GOAL_MAX_LENGTH || lowOnTime">补充并分析</button>
        </div>
      </form>
      <div v-if="citedSources.length" class="tactical-sources">
        <details v-for="source in citedSources" :key="source.id">
          <summary>{{ source.title }} <code>{{ source.id }}</code></summary>
          <p>{{ source.text }}</p>
        </details>
      </div>
      <details v-if="run" class="tactical-trace">
        <summary>查看分析过程 · {{ run.steps }}步 · {{ (run.elapsedMs / 1000).toFixed(1) }}秒</summary>
        <small class="tactical-run-id">任务 {{ run.runId }}</small>
        <ol><li v-for="event in run.events" :key="event.id" :class="{ error: event.status === 'error' }">
          <div><strong>{{ event.title }}</strong><small>第{{ event.step }}步 · {{ event.durationMs }}ms</small></div>
          <p>{{ event.detail }}</p>
          <details v-if="event.toolName || event.result !== undefined"><summary>工具与结果</summary><code>{{ event.toolName }}</code><pre v-if="event.args">{{ resultText(event.args) }}</pre><pre v-if="event.result !== undefined">{{ resultText(event.result) }}</pre></details>
          <small v-if="event.errorCode">{{ event.errorCode }}</small>
        </li></ol>
        <small v-if="run.usage">本次共{{ run.usage.total_tokens }} tokens · {{ run.model }}</small>
      </details>
    </section>
  </div>
</template>

<style scoped>
.tactical-assistant { position: absolute; inset: 0; z-index: 7; pointer-events: none; color: var(--ink, #34384c); font-size: .8rem; }
.tactical-assistant button, .tactical-assistant input, .tactical-panel { pointer-events: auto; }
.tactical-assistant button { border: 1px solid var(--line-strong, #d7cdbd); border-radius: 10px; padding: .48rem .7rem; background: #fffaf0; color: var(--navy, #34384c); font: inherit; cursor: pointer; }
.tactical-assistant button:disabled { cursor: default; opacity: .55; }
.tactical-assistant button:focus-visible, .tactical-assistant input:focus-visible, .tactical-assistant summary:focus-visible { outline: 3px solid #c1934a; outline-offset: 2px; }
.tactical-toggle { position: absolute; right: .9rem; bottom: 3.2rem; display: flex; align-items: center; gap: .4rem; box-shadow: 0 4px 12px #302d3015; font-weight: 700 !important; }
.tactical-toggle > span:first-child { color: #af7638; }
.tactical-dot { width: 7px; height: 7px; background: #3f9a62; border-radius: 50%; }
.tactical-collapsed-status { font-size: .65rem; color: #52654e; font-weight: 400; }
.tactical-panel { --tactical-padding: 1rem; position: absolute; right: .9rem; top: 7rem; bottom: 6.2rem; width: min(352px, calc(100% - 1.8rem)); max-height: 600px; box-sizing: border-box; padding: var(--tactical-padding); overflow-y: auto; overflow-wrap: anywhere; background: rgba(255, 250, 240, .98); border: 1px solid var(--line-strong, #d7cdbd); border-radius: 16px; box-shadow: 0 12px 42px #29233026; backdrop-filter: blur(10px); }
.tactical-panel header { position: sticky; top: calc(-1 * var(--tactical-padding)); z-index: 1; display: flex; align-items: flex-start; justify-content: space-between; gap: .5rem; margin: calc(-1 * var(--tactical-padding)) calc(-1 * var(--tactical-padding)) .7rem; padding: .7rem var(--tactical-padding) .25rem; background: #fffaf0; border-bottom: 1px solid #ded8c8; }
.tactical-window-actions { display: flex; align-items: center; gap: .3rem; flex: none; }
.tactical-assistant .tactical-minimize { font-size: .72rem; padding: .25rem .4rem; }
.tactical-panel h2 { font-size: 1.15rem; margin: .18rem 0 .6rem; }
.tactical-panel header small { font-size: .68rem; color: #8a7154; }
.tactical-assistant .tactical-close { font-size: 1.3rem; padding: .1rem .5rem; background: transparent; border-color: transparent; line-height: 1.2; }
.tactical-availability { font-size: .75rem; line-height: 1.6; color: var(--ink-dim, #656572); margin: 0 0 .75rem; }
.tactical-session-note, .tactical-analyzed-goal { font-size: .7rem; line-height: 1.6; color: var(--ink-dim, #656572); margin: .45rem 0 .7rem; }
.tactical-panel label { display: block; font-weight: 700; margin-bottom: .5rem; }
.tactical-goals { display: flex; flex-wrap: wrap; gap: .3rem; margin-bottom: .55rem; }
.tactical-goals button { font-size: .68rem; padding: .3rem .45rem; background: #f7efdf; }
.tactical-goals button.selected { border-color: #ae8147; background: #eddbbc; }
.tactical-panel input { width: 100%; min-width: 0; box-sizing: border-box; font: inherit; background: white; color: var(--ink, #34384c); border: 1px solid #d7cdbd; border-radius: 9px; padding: .6rem; }
.tactical-buttons { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: .5rem; margin-top: .65rem; }
.tactical-assistant .tactical-primary { color: #fffaf0; background: var(--navy, #34384c); border-color: var(--navy, #34384c); font-weight: 700; }
.tactical-feedback { margin: .8rem 0 0; border-radius: 10px; padding: .65rem; background: #f0ebdf; line-height: 1.65; }
.tactical-follow-up { margin-top: .7rem; }
.tactical-coordinates { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
.tactical-coordinates label { margin: 0; }
.tactical-coordinates input { margin-top: .3rem; }
.tactical-proposal { padding: .8rem; margin-top: .8rem; border: 1px solid #b6ccb5; border-radius: 12px; background: #f0f5e9; }
.tactical-proposal-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .3rem; }
.tactical-proposal-heading strong { font-size: .88rem; }
.tactical-proposal-heading small { color: #5f765e; }
.tactical-proposal p { font-size: .76rem; line-height: 1.6; margin: .55rem 0 0; }
.tactical-preview { color: #52654e; }
.tactical-warning { color: #955d28; }
.tactical-confirm-copy { font-weight: 700; }
.tactical-sources, .tactical-trace { margin-top: .7rem; font-size: .72rem; }
.tactical-sources details { padding: .5rem 0; border-top: 1px solid #ded8c8; }
.tactical-assistant summary { cursor: pointer; line-height: 1.6; }
.tactical-sources p { line-height: 1.7; white-space: pre-wrap; margin: .4rem 0; }
.tactical-assistant code { font-size: .65rem; color: #827362; }
.tactical-trace { border-top: 1px solid #d7cdbd; padding-top: .65rem; }
.tactical-run-id { display: block; margin-top: .4rem; color: #827362; }
.tactical-trace ol { padding-left: 1rem; margin: .5rem 0; }
.tactical-trace li { padding: .45rem 0; border-bottom: 1px dashed #ded8c8; }
.tactical-trace li > div { display: flex; justify-content: space-between; flex-wrap: wrap; gap: .2rem; }
.tactical-trace li p { margin: .3rem 0; line-height: 1.5; }
.tactical-trace li.error { color: #8e4a39; }
.tactical-trace pre { max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: .3rem 0; font-size: .65rem; background: #ebe6d9; padding: .4rem; border-radius: 6px; }
@media (max-width: 600px) {
  .tactical-panel { top: 6rem; bottom: 6rem; --tactical-padding: .8rem; }
  .tactical-toggle { right: .7rem; bottom: 3rem; font-size: .73rem !important; padding: .4rem .55rem; }
}
@media (min-height: 521px) and (max-height: 780px) {
  .tactical-panel { position: fixed; top: .6rem; bottom: .6rem; right: .6rem; width: min(380px, calc(100% - 1.2rem)); max-height: none; z-index: 20; }
}
@media (max-height: 520px) {
  .tactical-panel { position: fixed; inset: .5rem; width: auto; max-height: none; z-index: 20; }
}
</style>
