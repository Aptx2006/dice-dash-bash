<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import BoardView from './BoardView.vue'
import ToolHand from './ToolHand.vue'
import TacticalAssistant from './TacticalAssistant.vue'
import MovementChoices from './MovementChoices.vue'
import DirectionalChoices from './DirectionalChoices.vue'
import CellChoices from './CellChoices.vue'
import { cardAvailability } from '../game/actionAvailability.ts'
import { cellToolTargets, inspectCellTool } from '../game/cellPreview.ts'
import OpponentInsight from './OpponentInsight.vue'
import RoomStatus from './RoomStatus.vue'
import MatchRules from './MatchRules.vue'
import MatchHistory from './MatchHistory.vue'
import { memberPresence } from '../network/presence.ts'
import { reconcileTutorialStep, tutorialFocus } from '../game/tutorial.ts'
import type { Cell, Dir, GameState, ToolId, ToolInstance } from '../game/types.ts'
import { sameCell } from '../game/types.ts'
import { TOOLS } from '../game/tools.ts'
import {
  activePlayer,
  chooseReward,
  computeMoveTargets,
  decisionPlayer,
  leapTargets,
  playAdjacentTool,
  playBlinkTool,
  playCopyCard,
  playDirectionTool,
  playEndCard,
  playLeapCard,
  playLeapTool,
  playPrepareTowCard,
  playRollCard,
  playSimpleTool,
  playStormCard,
  playTeleportTool,
  playTow,
  resolveMoveCard,
  settlementRanking,
  timeoutTurn,
  towCandidates,
  type MoveTarget,
} from '../game/engine.ts'
import { aiStep } from '../game/ai.ts'
import { createOpponentController } from '../agent/opponentController.ts'
import { listTacticalActions } from '../game/tactical.ts'
import { isDiceReveal } from '../rendering/presentation.ts'
import { characterById } from '../game/characters.ts'
import { readPreference, writePreference } from '../storage/preferences.ts'
import { createLocalTurnClock, remoteTurnRemainingMs, LOCAL_TURN_SECONDS, LOCAL_REWARD_SECONDS, type LocalClockSnapshot } from '../game/turnClock.ts'
import type { RemoteGameControls, RoomCommand, RoomPresentation } from '../network/types.ts'

interface BoardViewApi {
  fitToView: () => void
}

const props = defineProps<{
  state: GameState
  myId: string
  tutorial?: boolean
  initialProgress?: { tutorialStep: number; timeLeft: number; clock?: LocalClockSnapshot }
  saveStatus?: string
  remote?: RemoteGameControls
}>()

const emit = defineEmits<{
  exit: []
  restart: []
  checkpoint: [progress: { tutorialStep: number; timeLeft: number; clock?: LocalClockSnapshot }]
}>()

type TargetMode = 'none' | 'slide' | 'direction' | 'cell' | 'anywhere' | 'adjacent' | 'storm' | 'player-pick' | 'player-dir'

const selectedUid = ref<number | null>(null)
const targetMode = ref<TargetMode>('none')
const towTargetId = ref<string | null>(null)
const pendingCell = ref<Cell | null>(null)
const suggestedLanding = ref<Cell | null>(null)
const localClock = createLocalTurnClock(props.state, props.initialProgress?.timeLeft ?? LOCAL_TURN_SECONDS, props.initialProgress?.clock)
const timeLeft = ref(localClock.sync(props.state).seconds)
const clockSnapshot = ref(localClock.snapshot())
const boardView = ref<BoardViewApi | null>(null)
const rulesPanel = ref<{ showJournal: () => void } | null>(null)
const actionNotice = ref('')
const aiBusy = ref(false)
const thinkingPlayerName = ref('')
const opponentController = createOpponentController()
// 地图标识是教学模式的稳定判据，同时保留 prop 便于后续复用其他教学地图。
const isTutorial = computed(() => props.tutorial === true || props.state.mapId === 'tutorial')
const tutorialStep = ref(isTutorial.value ? reconcileTutorialStep(props.initialProgress?.tutorialStep ?? 0, props.state) : -1)
watch([tutorialStep, timeLeft, clockSnapshot], ([step, seconds, clock]) => {
  emit('checkpoint', { tutorialStep: step, timeLeft: seconds, ...(!props.remote ? { clock } : {}) })
}, { immediate: true, flush: 'post' })

const speedOptions = [
  { value: 0.6, label: '慢速 0.6×' },
  { value: 1, label: '标准 1×' },
  { value: 1.75, label: '快速 1.75×' },
  { value: 3, label: '极速 3×' },
] as const
const savedSpeedPreference = readPreference('dice-animation-speed', '0.6')
const storageNotice = ref(savedSpeedPreference.warning)
const savedSpeed = Number(savedSpeedPreference.value)
const animationSpeed = ref(speedOptions.some((option) => option.value === savedSpeed) ? savedSpeed : 0.6)
watch(animationSpeed, (speed) => {
  storageNotice.value = writePreference('dice-animation-speed', String(speed))
  scheduleAI()
})

interface CardPresentation {
  playerName: string
  icon: string
  title: string
  description: string
  nonce: number
}

interface DicePresentation {
  playerName: string
  move: number
  toolName: string
  revealed: boolean
  nonce: number
}

const aiCardPresentation = ref<CardPresentation | null>(null)
const dicePresentation = ref<DicePresentation | null>(null)
let presentationNonce = 0
let aiCardTimer: number | undefined
let diceRevealTimer: number | undefined
let diceHideTimer: number | undefined
const remotePresentations: RoomPresentation[] = []
function advanceRemotePresentation() {
  if (!props.remote || presenting.value) return
  const next = remotePresentations.shift()
  if (!next) return
  if (next.dice) showDice(next.actorName, next.dice.move, next.dice.toolName)
  else showAiCard(next.actorName, next.card, next.phaseBefore === 'reward' ? '领取奖励' : '交出回合')
}

function scaledDelay(ms: number): number {
  return Math.max(120, Math.round(ms / animationSpeed.value))
}

function showAiCard(playerName: string, card?: ToolInstance, fallback = '继续行动') {
  window.clearTimeout(aiCardTimer)
  const def = card ? TOOLS[card.toolId] : null
  const isReward = !card && fallback === '领取奖励'
  aiCardPresentation.value = {
    playerName,
    icon: def?.icon ?? (isReward ? '🎁' : '⏭'),
    title: def?.name ?? fallback,
    description: def?.desc({ points: card?.points, length: card?.length })
      ?? (isReward ? '已领取一件工具，继续处理当前回合。' : '进入下一个行动阶段。'),
    nonce: ++presentationNonce,
  }
  aiCardTimer = window.setTimeout(() => {
    aiCardPresentation.value = null
    scheduleAI()
    advanceRemotePresentation()
  }, scaledDelay(1400))
}

function showDice(playerName: string, move: number, toolName: string) {
  window.clearTimeout(diceRevealTimer)
  window.clearTimeout(diceHideTimer)
  const nonce = ++presentationNonce
  dicePresentation.value = { playerName, move, toolName, revealed: false, nonce }
  diceRevealTimer = window.setTimeout(() => {
    if (dicePresentation.value?.nonce === nonce) dicePresentation.value.revealed = true
  }, scaledDelay(650))
  diceHideTimer = window.setTimeout(() => {
    if (dicePresentation.value?.nonce === nonce) dicePresentation.value = null
    scheduleAI()
    advanceRemotePresentation()
  }, scaledDelay(2300))
}

watch(
  () => props.state.phase,
  (phase, previous) => {
    if (props.remote) return
    const { move, toolName } = props.state.dice
    if (!isDiceReveal(previous, phase, move, toolName)) return
    showDice(activePlayer(props.state).name, move!, toolName!)
  },
)

const TURN_SECONDS = LOCAL_TURN_SECONDS

const player = computed(() => activePlayer(props.state))
const decisionOwner = computed(() => decisionPlayer(props.state))
const presenting = computed(() => !!dicePresentation.value || !!aiCardPresentation.value)
const canInteract = computed(() => !presenting.value && !props.state.finished && !props.state.pendingReward && !player.value.isAI && player.value.id === props.myId
  && (!props.remote || (props.remote.connected && !props.remote.busy && !props.remote.pauseReason)))
const canChooseReward = computed(() => !presenting.value && !props.state.finished && !!props.state.pendingReward
  && decisionOwner.value.id === props.myId && !decisionOwner.value.isAI
  && (!props.remote || (props.remote.connected && !props.remote.busy && !props.remote.pauseReason)))
const interactionReason = computed(() => props.state.finished ? '本局已结束'
  : props.remote?.pauseReason ? '对局已暂停，请查看房间状态'
  : props.remote && !props.remote.connected ? '正在恢复房间连接'
  : props.remote?.busy ? '正在等待服务端确认'
  : presenting.value ? '骰子或出牌演出中，请稍候'
  : props.state.pendingReward ? `等待${decisionOwner.value.name}领取奖励`
  : player.value.id !== props.myId ? `等待${player.value.name}行动` : '')

watch(() => props.remote?.presentation?.id, () => {
  const current = props.remote?.presentation
  const event = current ? { ...current } : undefined
  if (event && !event.dice && event.phaseBefore === 'turnStart' && props.state.phase === 'action'
    && props.state.dice.move !== null && props.state.dice.toolName !== null) {
    event.dice = { move: props.state.dice.move, toolName: props.state.dice.toolName }
  }
  if (!event || (!event.dice && (event.actorId === props.myId || event.phaseBefore === 'turnStart'))) return
  remotePresentations.push({ ...event })
  if (remotePresentations.length > 24) remotePresentations.shift()
  advanceRemotePresentation()
})

const selectedInstance = computed<ToolInstance | null>(() => {
  if (selectedUid.value == null) return null
  return player.value.hand.find((t) => t.uid === selectedUid.value) ?? null
})

const phaseText = computed(() => {
  const state = props.state
  if (state.finished) return '对局结束'
  if (state.phase === 'reward') return '选择奖励'
  if (state.phase === 'turnStart') return '回合开始'
  if (state.phase === 'action') return '行动阶段'
  if (state.phase === 'turnEnd') return '回合结束'
  return ''
})

const tutorialCopy = computed(() => {
  const steps = [
    {
      title: '欢迎来到基础教学',
      body: '你将和教学机器人完成一轮练习。目标是率先到达旗帜所在的终点。',
      action: '开始教学',
    },
    {
      title: '第一步：投骰',
      body: '把底部的“投骰”牌向上拖出，也可以直接点击牌面。系统会生成一张移动牌。',
    },
    {
      title: '第二步：选择移动',
      body: '把底部的“移动”牌向上拖出或点击牌面，进入方向选择。',
    },
    {
      title: '第三步：选择方向',
      body: '先看移动预览，再点击向上或向右。想重选时点“取消”，卡牌不会消耗。普通角色会沿该方向滑行，不能任意停在中途。',
    },
    {
      title: '第四步：结束行动',
      body: '移动完成后，拖出或点击“结束”牌，进入回合结束阶段。',
    },
    {
      title: '第五步：交出回合',
      body: '再次使用“结束”牌，把行动权交给教学机器人。',
    },
    {
      title: '观察智能体行动',
      body: '教学机器人正在自动完成回合。稍等片刻，行动权会回到你手中。',
    },
    {
      title: '基础教学完成',
      body: '你已经掌握投骰、移动、结束回合和观察行动顺序。拖动棋盘可平移，滚轮可缩放。',
      action: '完成教学',
    },
  ]
  return steps[Math.max(0, tutorialStep.value)]
})

const tutorialFocusTool = computed<ToolId | null>(() => {
  return isTutorial.value ? tutorialFocus(tutorialStep.value) : null
})

const bannerText = computed(() => {
  if (props.state.finished) return '比赛结束'
  if (props.remote?.pauseReason) return '对局暂停'
  if (props.state.pendingReward) return `第 ${props.state.turnNumber} 回合 · 等待${decisionOwner.value.name}领取奖励`
  const thinking = props.remote?.thinkingPlayerName ?? thinkingPlayerName.value
  if (thinking) return `${thinking} 正在思考…`
  if (player.value.isAI) return `${player.value.name} 正在行动…`
  return `第 ${props.state.turnNumber} 回合 · ${player.value.name}`
})

const slideTargets = computed<MoveTarget[]>(() => {
  if (targetMode.value !== 'slide' || !selectedInstance.value) return []
  const inst = selectedInstance.value
  if (inst.toolId === 'move') return computeMoveTargets(props.state, player.value, inst.uid)
  if (inst.toolId === 'leap') return leapTargets(props.state, player.value, inst.points ?? 0)
  return []
})

const highlights = computed<Cell[]>(() => {
  const state = props.state
  if (!canInteract.value || !selectedInstance.value) return []
  switch (targetMode.value) {
    case 'slide':
      return slideTargets.value.flatMap((t) => t.cells)
    case 'cell': case 'anywhere': case 'adjacent': case 'storm':
      return cellToolTargets(state, props.myId, selectedInstance.value.uid)
    case 'player-pick':
      return towCandidates(state).map((p) => p.cell)
    default:
      return []
  }
})

const targetingHint = computed(() => {
  if (!canInteract.value) return ''
  const inst = selectedInstance.value
  if (!inst) return ''
  const name = TOOLS[inst.toolId].name
  switch (targetMode.value) {
    case 'slide':
      return inst.toolId === 'move'
        ? `移动 ${inst.points ?? 0} 格 · 点方向滑到底，或点高亮路径${player.value.characterId === 'russell' ? '（可中途停）' : ''}`
        : `飞跃 ${inst.points ?? 0} 格 · 选择方向或落点`
    case 'direction':
      return `${name} · 选择方向`
    case 'cell':
      return `${name} · 点击高亮地块`
    case 'anywhere':
      return `${name} · 点击任意可落脚地块`
    case 'adjacent':
      return `${name} · 点击相邻空地`
    case 'storm':
      return '风暴巨剑 · 点击 3 格内的落点'
    case 'player-pick':
      return '牵引 · 点击要拉动的选手'
    case 'player-dir': {
      const target = props.state.players.find((p) => p.id === towTargetId.value)
      return `牵引 ${target?.name ?? ''} · 选择方向`
    }
    default:
      return ''
  }
})

const showDirectionalChoices = computed(() => canInteract.value && (['direction', 'player-dir', 'player-pick'].includes(targetMode.value)
  || targetMode.value === 'slide' && selectedInstance.value?.toolId === 'leap'))
const showCellChoices = computed(() => canInteract.value && ['cell', 'anywhere', 'adjacent', 'storm'].includes(targetMode.value))

const rewardVisible = computed(() => props.state.pendingReward?.playerId === props.myId && !props.state.finished && !presenting.value)
const rewardPlayer = computed(() => props.state.players.find((p) => p.id === props.state.pendingReward?.playerId))

const ranking = computed(() => (props.state.finished ? settlementRanking(props.state) : []))

function clearSelection() {
  selectedUid.value = null
  targetMode.value = 'none'
  towTargetId.value = null
  pendingCell.value = null
  actionNotice.value = ''
}

function cancelTargeting() {
  clearSelection()
  if (isTutorial.value && tutorialStep.value === 3) tutorialStep.value = 2
}

function onTacticalApplied() {
  clearSelection()
  if (isTutorial.value && tutorialStep.value >= 2 && tutorialStep.value <= 3) {
    if (!player.value.hand.some(card => card.toolId === 'move')) tutorialStep.value = 4
  }
}

function beginTargeting(instance: ToolInstance, mode: TargetMode) {
  selectedUid.value = instance.uid
  targetMode.value = mode
  towTargetId.value = null
  pendingCell.value = null
  if (isTutorial.value && tutorialStep.value === 2 && instance.toolId === 'move') {
    tutorialStep.value = 3
  }
}

function remoteCard(uid: number, params: { dir?: Dir; target?: Cell; targetId?: string; stopAfter?: number } = {}): boolean {
  if (!props.remote) return false
  const command: RoomCommand = { type: 'card', uid, ...params }
  void props.remote.submit(command)
  return true
}

function onCardActivate(uid: number) {
  const state = props.state
  const instance = player.value.hand.find((t) => t.uid === uid)
  if (!instance || !canInteract.value) return
  if (isTutorial.value && instance.toolId !== tutorialFocusTool.value) return
  const availability = cardAvailability(state, props.myId, uid)
  if (!availability.usable) { actionNotice.value = availability.reason; return }
  actionNotice.value = ''

  if (state.phase === 'turnStart') {
    switch (instance.toolId) {
      case 'roll':
        if (remoteCard(uid)) return
        playRollCard(state)
        return
      case 'copy':
        if (remoteCard(uid)) return
        playCopyCard(state)
        return
      case 'prepareTow':
        if (remoteCard(uid)) return
        playPrepareTowCard(state)
        return
      case 'leap':
        if (remoteCard(uid)) return
        playLeapCard(state)
        return
      case 'storm':
        beginTargeting(instance, 'storm')
        return
      default:
        return
    }
  }

  if (state.phase === 'action' || state.phase === 'turnEnd') {
    switch (instance.toolId) {
      case 'move':
      case 'leap':
        beginTargeting(instance, 'slide')
        return
      case 'end':
        if (remoteCard(uid)) return
        playEndCard(state)
        return
      case 'blink':
        beginTargeting(instance, 'cell')
        return
      case 'teleport':
        beginTargeting(instance, 'anywhere')
        return
      case 'buildwall':
      case 'wallet':
        beginTargeting(instance, 'adjacent')
        return
      case 'tow':
        beginTargeting(instance, 'player-pick')
        return
      case 'punch':
      case 'basketball':
      case 'hook':
      case 'rocket':
        beginTargeting(instance, 'direction')
        return
      default:
        if (remoteCard(uid)) return
        playSimpleTool(state, uid)
        return
    }
  }

}

function onCellSelect(cell: Cell) {
  const state = props.state
  const inst = selectedInstance.value
  if (!canInteract.value || !inst) return
  switch (targetMode.value) {
    case 'slide': {
      const target = slideTargets.value.find((t) => t.cells.some((c) => sameCell(c, cell)))
      if (!target) { actionNotice.value = '请选择高亮路径，或从移动预览中选择方向。'; return }
      const stopIndex = target.cells.findIndex((c) => sameCell(c, cell))
      const canBrake = player.value.characterId === 'russell'
      clearSelection()
      if (remoteCard(inst.uid, { dir: target.dir, ...(canBrake && inst.toolId === 'move' ? { stopAfter: target.stops?.[stopIndex] ?? stopIndex + 1 } : {}) })) return
      if (inst.toolId === 'move') resolveMoveCard(state, target.dir, canBrake ? target.stops?.[stopIndex] ?? stopIndex + 1 : undefined, inst.uid)
      else playLeapTool(state, inst.uid, target.dir)
      if (isTutorial.value && tutorialStep.value === 3) tutorialStep.value = 4
      return
    }
    case 'cell': case 'anywhere': case 'adjacent': case 'storm':
      if (!cellToolTargets(state, props.myId, inst.uid).some(target => sameCell(target, cell))) {
        pendingCell.value = null; actionNotice.value = '该格不是当前道具的合法目标，请选择高亮地块。'; return
      }
      pendingCell.value = { ...cell }; actionNotice.value = ''
      return
    case 'player-pick': {
      const targets = towCandidates(state).filter(p => sameCell(p.cell, cell))
      resetTowTarget()
      if (!targets.length) actionNotice.value = '请选择3格内的高亮选手，或从目标列表选择。'
      else if (targets.length === 1) onTowTarget(targets[0]!.id)
      else pendingCell.value = { ...cell }
      return
    }
    default:
      return
  }
}

function confirmCell() {
  const inst = selectedInstance.value, target = pendingCell.value
  if (!canInteract.value || !showCellChoices.value || !inst || !target) return
  if (!inspectCellTool(props.state, props.myId, inst.uid, target)) {
    pendingCell.value = null; actionNotice.value = '局面已经变化，请重新选择落点。'; return
  }
  clearSelection()
  if (remoteCard(inst.uid, { target })) return
  switch (inst.toolId) {
    case 'blink': playBlinkTool(props.state, inst.uid, target); break
    case 'teleport': playTeleportTool(props.state, inst.uid, target); break
    case 'buildwall': case 'wallet': playAdjacentTool(props.state, inst.uid, target); break
    case 'storm': playStormCard(props.state, target); break
  }
}

function resetTowTarget() {
  towTargetId.value = null
  pendingCell.value = null
  targetMode.value = 'player-pick'
  actionNotice.value = ''
}

function onTowTarget(id: string) {
  if (!canInteract.value || !towCandidates(props.state).some(player => player.id === id)) return
  pendingCell.value = null
  towTargetId.value = id; targetMode.value = 'player-dir'; actionNotice.value = ''
}

function onDirPick(dir: Dir, stopAfter?: number) {
  const state = props.state
  const inst = selectedInstance.value
  if (!canInteract.value || !inst) return
  switch (targetMode.value) {
    case 'slide':
      if (!slideTargets.value.some(target => target.dir === dir)) { actionNotice.value = '这个方向被阻挡，请选择其他方向。'; return }
      if (stopAfter !== undefined && (inst.toolId !== 'move' || player.value.characterId !== 'russell' ||
          !slideTargets.value.some(target => target.dir === dir && target.stops?.includes(stopAfter)))) {
        actionNotice.value = '制动位置已失效，请重新选择。'
        return
      }
      clearSelection()
      if (remoteCard(inst.uid, { dir, stopAfter })) return
      if (inst.toolId === 'move') resolveMoveCard(state, dir, stopAfter, inst.uid)
      else playLeapTool(state, inst.uid, dir)
      if (isTutorial.value && tutorialStep.value === 3) tutorialStep.value = 4
      return
    case 'direction':
      clearSelection()
      if (remoteCard(inst.uid, { dir })) return
      playDirectionTool(state, inst.uid, dir)
      return
    case 'player-dir': {
      const targetId = towTargetId.value
      clearSelection()
      if (targetId && remoteCard(inst.uid, { targetId, dir })) return
      if (targetId) playTow(state, inst.uid, targetId, dir)
      return
    }
    default:
      return
  }
}

watch(
  () => [props.state.activeIndex, props.state.phase],
  () => clearSelection(),
)

watch(
  () => [props.state.activeIndex, props.state.phase, props.state.turnNumber, props.state.finished,
    props.state.players[0]?.hand.some(card => card.toolId === 'move')] as const,
  () => {
    if (!isTutorial.value) return
    tutorialStep.value = reconcileTutorialStep(tutorialStep.value, props.state)
  },
)

watch(
  () => selectedInstance.value,
  (inst) => {
    if (!inst) {
      targetMode.value = 'none'
      towTargetId.value = null
      pendingCell.value = null
    }
  },
)

// ====== AI 调度：每步一个动作，节奏化推进 ======
let aiTimer: number | undefined
let disposed = false

function scheduleAI() {
  window.clearTimeout(aiTimer)
  if (disposed || props.remote || props.state.finished || presenting.value || aiBusy.value) return
  const current = decisionPlayer(props.state)
  if (!current.isAI) return
  aiTimer = window.setTimeout(async () => {
    if (disposed || presenting.value || aiBusy.value || props.state.finished || !decisionPlayer(props.state).isAI) return
    const actingPlayer = decisionPlayer(props.state)
    const phaseBefore = props.state.phase
    const handBefore = actingPlayer.hand.map((card) => ({ ...card }))
    const attempted = props.state.aiTelemetry?.lastAttempt
    const shouldThink = props.state.aiMode === 'cloud' && phaseBefore === 'action' && !props.state.pendingReward
      && !(attempted?.turnNumber === props.state.turnNumber && attempted.playerId === actingPlayer.id)
      && listTacticalActions(props.state, actingPlayer.id).length >= 2
    aiBusy.value = true
    thinkingPlayerName.value = shouldThink ? actingPlayer.name : ''
    let acted = false
    try {
      acted = (await opponentController.step(props.state)).acted
    } catch {
      // 意外的本地调度错误也不能卡住对局；正常模型失败由控制器统计并降级。
      if (!disposed && !props.state.finished && decisionPlayer(props.state).id === actingPlayer.id) acted = aiStep(props.state)
    } finally {
      aiBusy.value = false
      thinkingPlayerName.value = ''
    }
    if (disposed) return
    if (!acted) { scheduleAI(); return }

    const removedCard = handBefore.find((before) => !actingPlayer.hand.some((after) => after.uid === before.uid))
    const addedCard = actingPlayer.hand.find((after) => !handBefore.some((before) => before.uid === after.uid))
    const fallback = phaseBefore === 'turnEnd' ? '结束回合' : phaseBefore === 'reward' ? '领取奖励' : '结束阶段'
    // 投骰交给双骰面板，避免两张演出面板同时遮住棋盘。
    if (phaseBefore !== 'turnStart') showAiCard(actingPlayer.name, phaseBefore === 'reward' ? undefined : removedCard ?? addedCard, fallback)
    scheduleAI()
  }, scaledDelay(1550))
}

watch(
  () => [props.state, props.state.activeIndex, props.state.turnNumber, props.state.phase, props.state.pendingReward?.options[0]?.uid, props.state.finished, presenting.value],
  () => scheduleAI(),
)

// ====== 回合计时：仅真人回合 ======
let tickTimer: number | undefined

function publishClock() {
  timeLeft.value = localClock.sync(props.state).seconds
  clockSnapshot.value = localClock.snapshot()
}

function armTimer() {
  window.clearInterval(tickTimer)
  if (props.remote) {
    const update = () => {
      const controls = props.remote!
      const remaining = remoteTurnRemainingMs(controls.deadlineAt, controls.timerHoldUntil, Date.now() + controls.serverOffsetMs)
      timeLeft.value = remaining === null ? TURN_SECONDS : Math.ceil(remaining / 1000)
    }
    update(); tickTimer = window.setInterval(update, 250)
    return
  }
  publishClock()
  if (!props.state.mechanisms.turnTimer || props.state.finished) return
  const current = decisionPlayer(props.state)
  if (current.isAI || current.id !== props.myId) return
  tickTimer = window.setInterval(() => {
    const clock = localClock.tick(props.state, presenting.value)
    publishClock()
    if (clock.expired && !presenting.value) {
      window.clearInterval(tickTimer)
      timeoutNow()
      armTimer()
    }
  }, 1000)
}

function timeoutNow() {
  if (props.remote || props.state.finished) return
  clearSelection()
  timeoutTurn(props.state)
}

watch(
  () => [props.state, props.state.activeIndex, props.state.turnNumber, props.state.pendingReward?.options[0]?.uid, props.state.finished],
  () => armTimer(),
)
watch(() => props.remote?.deadlineAt, () => armTimer())

onMounted(() => {
  scheduleAI()
  armTimer()
})

onBeforeUnmount(() => {
  disposed = true
  opponentController.dispose()
  remotePresentations.length = 0
  window.clearTimeout(aiTimer)
  window.clearInterval(tickTimer)
  window.clearTimeout(aiCardTimer)
  window.clearTimeout(diceRevealTimer)
  window.clearTimeout(diceHideTimer)
})

function onGameKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.key !== 'Escape' || (event.target instanceof Element && event.target.closest('input, textarea, select, dialog, [role="dialog"]'))) return
  cancelTargeting()
}
onMounted(() => window.addEventListener('keydown', onGameKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onGameKey))

function pickReward(index: number, uid: number) {
  if (!canChooseReward.value || props.state.pendingReward?.options[index]?.uid !== uid) return
  if (props.remote) { void props.remote.submit({ type: 'reward', index }); return }
  chooseReward(props.state, index, uid)
}

const timerPercent = computed(() => `${Math.min(100, Math.max(0, (timeLeft.value / (props.state.pendingReward ? LOCAL_REWARD_SECONDS : TURN_SECONDS)) * 100))}%`)
</script>

<template>
  <main class="game-shell" :class="{ 'cloud-match': state.aiMode === 'cloud' }">
    <p v-if="storageNotice" role="alert" class="app-notice">{{ storageNotice }} <button type="button" @click="storageNotice = ''">关闭提示</button></p>
    <div class="board-wrap" :class="{ 'tutorial-board': isTutorial }">
      <BoardView
        ref="boardView"
        :state="state"
        :highlights="highlights"
        :hover-cell="pendingCell"
        :suggested-landing="targetMode === 'none' ? suggestedLanding : null"
        :animation-speed="animationSpeed"
        @select="onCellSelect"
      />

      <div v-if="state.mechanisms.turnTimer && !state.finished" class="turn-timer" aria-hidden="true">
        <i :style="{ width: timerPercent }"></i>
      </div>

      <div class="phase-banner" role="status" aria-live="polite">
        <strong>{{ bannerText }}</strong>
        <template v-if="!state.finished"> · {{ phaseText }}<template v-if="state.mechanisms.turnTimer && !decisionOwner.isAI"> · {{ timeLeft }}s</template></template>
      </div>

      <div class="game-actions">
        <label class="speed-control">
          <span>动画速度</span>
          <select v-model.number="animationSpeed" aria-label="动画速度">
            <option v-for="option in speedOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <button type="button" class="camera-fit" @click="boardView?.fitToView()">最佳屏幕大小</button>
        <MatchRules ref="rulesPanel" :state="state" :my-id="myId" />
        <button type="button" class="game-exit" @click="emit('exit')">{{ remote ? '离开房间' : '返回首页' }}</button>
      </div>
      <RoomStatus v-if="remote" :controls="remote" :my-id="myId" :active-id="player.id" />
      <p v-else-if="saveStatus" class="save-status" role="status" :class="{ 'save-failed': saveStatus !== '本局已自动保存' }">{{ saveStatus }}</p>
      <p class="camera-help">拖动平移棋盘 · 滚轮缩放 · 视角固定</p>

      <TacticalAssistant v-if="!isTutorial" v-show="targetMode === 'none'" :state="state" :my-id="myId" :can-interact="canInteract"
        :local-turn-seconds="!remote && state.mechanisms.turnTimer ? timeLeft : undefined" :remote="remote"
        @landing-preview="suggestedLanding = $event" @applied="onTacticalApplied" />
      <OpponentInsight v-if="!isTutorial" :state="state" :thinking="remote?.thinkingPlayerName ?? thinkingPlayerName" />

      <aside v-if="isTutorial && tutorialStep >= 0" class="tutorial-panel" aria-live="polite">
        <span class="tutorial-progress">{{ Math.min(tutorialStep + 1, 8) }} / 8</span>
        <p class="eyebrow">教学关</p>
        <h2>{{ tutorialCopy.title }}</h2>
        <p>{{ tutorialCopy.body }}</p>
        <button
          v-if="tutorialCopy.action"
          type="button"
          class="pill-button primary"
          @click="tutorialStep === 0 ? tutorialStep = 1 : emit('exit')"
        >
          {{ tutorialCopy.action }}
        </button>
      </aside>

      <div class="order-chips" aria-label="行动顺序">
        <div
          v-for="(entry, index) in state.players"
          :key="entry.id"
          class="order-chip"
          :class="{ active: entry.id === player.id && !state.finished, done: !!entry.finishedTurn }"
        >
          <span class="dot" :style="{ background: entry.pieceColor }" :aria-label="`棋子${index + 1}`">{{ index + 1 }}</span>
          {{ entry.name }}
          <small>{{ characterById(entry.characterId).name }}</small>
          <small v-if="remote" class="presence-tag">{{ memberPresence(remote.members.find(member => member.gamePlayerId === entry.id), entry.id === myId, remote.connected) }}</small>
        </div>
      </div>

      <div class="log-panel" aria-label="行动记录">
        <button type="button" class="log-more" @click="rulesPanel?.showJournal()">行动记录 · 查看更多</button>
        <ul>
          <li v-for="entry in state.logs.slice(0, 14)" :key="entry.id">{{ entry.text }}</li>
        </ul>
      </div>

      <p v-if="actionNotice" class="action-notice" role="status">{{ actionNotice }}</p>
      <p v-else-if="targetingHint && selectedInstance?.toolId !== 'move' && !showDirectionalChoices && !showCellChoices" class="targeting-hint">{{ targetingHint }}</p>

      <MovementChoices v-if="canInteract && targetMode === 'slide' && selectedInstance?.toolId === 'move'"
        :key="selectedInstance.uid" :state="state" :player-id="myId" :uid="selectedInstance.uid" @choose="onDirPick" @cancel="cancelTargeting" />

      <CellChoices v-if="showCellChoices && selectedInstance" :key="selectedInstance.uid" :state="state" :player-id="myId" :uid="selectedInstance.uid" :target="pendingCell"
        @select="onCellSelect" @confirm="confirmCell" @cancel="cancelTargeting" />

      <DirectionalChoices v-if="showDirectionalChoices && selectedInstance" :state="state" :player-id="myId" :uid="selectedInstance.uid" :target-id="towTargetId"
        :target-cell="pendingCell" @choose="onDirPick" @target="onTowTarget" @back="resetTowTarget" @cancel="cancelTargeting" />

      <Transition name="card-play" mode="out-in">
        <section
          v-if="aiCardPresentation"
          :key="aiCardPresentation.nonce"
          class="ai-card-presentation"
          aria-live="polite"
        >
          <p>{{ aiCardPresentation.playerName }} 打出</p>
          <div class="played-card">
            <span>{{ aiCardPresentation.icon }}</span>
            <strong>{{ aiCardPresentation.title }}</strong>
            <small>{{ aiCardPresentation.description }}</small>
          </div>
        </section>
      </Transition>

      <Transition name="dice-show" mode="out-in">
        <section
          v-if="dicePresentation"
          :key="dicePresentation.nonce"
          class="dice-presentation"
          :class="{ revealed: dicePresentation.revealed }"
          aria-live="polite"
        >
          <p>{{ dicePresentation.playerName }} 投骰</p>
          <div class="dice-result move-die">
            <span class="die-face">{{ dicePresentation.revealed ? dicePresentation.move : '•' }}</span>
            <small>移动骰</small>
            <strong>{{ dicePresentation.revealed ? `${dicePresentation.move} 点` : '投掷中…' }}</strong>
          </div>
          <div class="dice-result tool-die">
            <span class="die-face">{{ dicePresentation.revealed ? '🧰' : '?' }}</span>
            <small>工具骰</small>
            <strong>{{ dicePresentation.revealed ? dicePresentation.toolName : '抽取中…' }}</strong>
          </div>
        </section>
      </Transition>
    </div>

    <ToolHand
      :state="state"
      :viewer-id="remote ? myId : undefined"
      :can-interact="canInteract"
      :interaction-reason="interactionReason"
      :allowed-tool-ids="isTutorial ? (tutorialFocusTool ? [tutorialFocusTool] : []) : undefined"
      :selected-uid="selectedUid"
      :tutorial-tool-id="tutorialFocusTool"
      @activate="onCardActivate"
      @history="rulesPanel?.showJournal()"
    />

    <div v-if="rewardVisible" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="选择奖励">
      <section class="modal-card reward-modal">
        <p class="eyebrow">{{ state.pendingReward!.reason }}</p>
        <h2>选一件工具</h2>
        <p class="sub">{{ rewardPlayer?.name }}，带走一件战利品吧。</p>
        <p v-if="state.mechanisms.turnTimer" class="sub">奖励选择剩余 {{ timeLeft }} 秒；原回合计时暂停，超时默认领取第一件。</p>
        <p v-if="remote && !canChooseReward" class="sub" role="status">{{ remote.pauseReason || (remote.connected ? '正在等待服务端确认，请稍候。' : '连接已断开，恢复后才能领取奖励。') }}</p>
        <div class="reward-grid">
          <button
            v-for="(option, index) in state.pendingReward!.options"
            :key="option.uid"
            type="button"
            class="tool-card"
            :disabled="!canChooseReward"
            @click="pickReward(index, option.uid)"
          >
            <span class="tool-card__head">
              <span class="tool-card__icon">{{ TOOLS[option.toolId].icon }}</span>
              <span class="tool-card__title">{{ TOOLS[option.toolId].name }}</span>
            </span>
            <span class="tool-card__desc">{{ TOOLS[option.toolId].desc({ points: option.points, length: option.length }) }}</span>
          </button>
        </div>
      </section>
    </div>

    <div v-if="state.finished && !presenting && !(isTutorial && tutorialStep === 7)" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="对局结算">
      <section class="modal-card settlement-card">
        <p class="crown">👑</p>
        <p class="eyebrow">对局完成</p>
        <h2 class="settlement-title"><span>{{ ranking[0]?.player.name }}</span> <span>抵达终点</span></h2>
        <p class="sub">第 {{ state.turnNumber }} 回合结束 · {{ state.mapLabel }}</p>
        <div class="settlement-rows">
          <div
            v-for="(row, index) in ranking"
            :key="row.player.id"
            class="settlement-row"
            :class="{ winner: index === 0 }"
          >
            <span class="rank">{{ index + 1 }}</span>
            <span class="dot" :style="{ background: row.player.pieceColor }"></span>
            <strong>{{ row.player.name }}</strong>
            <span>{{ characterById(row.player.characterId).name }}</span>
            <small>{{ row.note }}</small>
          </div>
        </div>
        <OpponentInsight :state="state" settlement />
        <details class="settlement-history"><summary>查看行动记录 · {{ state.logs.length }}条</summary><MatchHistory :logs="state.logs" finished /></details>
        <div class="settlement-actions">
          <button v-if="!remote || remote.isHost" type="button" class="pill-button primary" @click="emit('restart')">{{ remote ? '回大厅再来一局' : '再来一局' }}</button>
          <button type="button" class="pill-button" @click="emit('exit')">{{ remote ? '离开房间' : '返回首页' }}</button>
        </div>
      </section>
    </div>
  </main>
</template>
