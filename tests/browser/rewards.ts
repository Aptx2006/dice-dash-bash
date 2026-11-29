import { createApp, h, reactive, shallowRef } from 'vue'
import GameScreen from '../../src/components/GameScreen.vue'
import { activePlayer, createGame, playDirectionTool, restoreGame } from '../../src/game/engine.ts'
import { createLocalTurnClock, type LocalClockSnapshot } from '../../src/game/turnClock.ts'
import { loadMatch, saveMatch } from '../../src/storage/savedMatch.ts'
import '../../src/style.css'

const params = new URLSearchParams(location.search)
const scenario = params.get('owner') === 'ai' ? 'ai' : 'human'
const config = { mapId: 'race1', aiMode: 'rules' as const, players: [
  { name: '领奖测试玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
  { name: '奖励测试机器人', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
], mechanisms: { airdrop: false, turnTimer: params.has('timer') } }
const testStore = () => ({ getItem: () => localStorage.getItem('dice-reward-regression-only'),
  setItem: (_key: string, value: string) => localStorage.setItem('dice-reward-regression-only', value) })
const original = createGame(config)
original.phase = 'action'
original.activeIndex = scenario === 'ai' ? 0 : 1
original.turnNumber = scenario === 'ai' ? 1 : 2
const actor = activePlayer(original), recipient = original.players.find(player => player.id !== actor.id)!
actor.cell = { x: 0, y: 4 }; recipient.cell = { x: 2, y: 4 }
actor.hand = [{ uid: 98001, toolId: 'hook', length: 4 }, { uid: 98002, toolId: 'end', system: true }]
recipient.hand = []
playDirectionTool(original, 98001, 'right') // 内置图(1,4)是幸运格，实际钩锁触发非当前玩家奖励。
if (params.has('queued')) original.rewardQueue = [
  { playerId: 'human', reason: '合成队列第二份奖励', options: [{ uid: 98003, toolId: 'blink' }] },
  { playerId: 'ai-1', reason: '合成队列机器人奖励', options: [{ uid: 98004, toolId: 'punch' }] },
]
const saved = params.has('resume') ? loadMatch(testStore).match : null
const state = shallowRef(reactive(saved ? restoreGame(saved.state) : original))
type Progress = { tutorialStep: number; timeLeft: number; clock?: LocalClockSnapshot }
let progress: Progress = saved ? { tutorialStep: -1, timeLeft: saved.timeLeft, clock: saved.clock } : { tutorialStep: -1, timeLeft: 42 }
const initialProgress = { ...progress }
const notice = shallowRef(saved ? '已从测试专用存档恢复' : '固定钩锁局面：实际规则已触发幸运格奖励')
function saveAndReload() {
  const clock = createLocalTurnClock(state.value, progress.timeLeft, progress.clock)
  const result = saveMatch({ config, state: state.value, roomCode: 'TEST', ...progress, clock: clock.snapshot() }, testStore)
  if (result.warning) { notice.value = result.warning; return }
  const next = new URL(location.href); next.searchParams.set('resume', '1'); location.href = next.href
}
createApp({ render: () => h('div', { style: 'height:100vh;display:flex;flex-direction:column' }, [
  h('div', { style: 'padding:8px 12px;background:#f8edd6;font:12px/1.5 sans-serif;flex:none;position:relative;z-index:50' }, [
    h('strong', '独立奖励回归 · 默认规则AI · 仅使用测试专用存档'),
    h('span', { style: 'margin-left:12px' }, notice.value),
    h('button', { style: 'margin-left:12px', onClick: saveAndReload }, '保存并重新加载'),
    h('a', { href: '/tests/browser/rewards.html?owner=human&timer=1', style: 'margin-left:12px' }, '真人领奖'),
    h('a', { href: '/tests/browser/rewards.html?owner=ai', style: 'margin-left:12px' }, '机器人领奖'),
    h('p', { style: 'margin:3px 0 0', role: 'status' }, `原回合：${activePlayer(state.value).name}；第${state.value.turnNumber}回合；阶段：${state.value.phase}；待领奖：${state.value.pendingReward?.playerId ?? '无'}；后续奖励：${state.value.rewardQueue?.length ?? 0}`),
  ]),
  h(GameScreen, { state: state.value, myId: 'human', initialProgress, saveStatus: '奖励回归 · 玩家存档保持不变',
    onCheckpoint: (next: Progress) => { progress = next }, onExit: () => location.reload(), onRestart: () => location.reload() }),
]) }).mount('#app')
