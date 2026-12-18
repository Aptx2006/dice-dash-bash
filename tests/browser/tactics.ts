import { createApp, h, reactive } from 'vue'
import GameScreen from '../../src/components/GameScreen.vue'
import { createGame } from '../../src/game/engine.ts'
import '../../src/style.css'

// 实验原型演示：固定合成局面，实际调用同一战术API，不读取/保存玩家对局。
const seconds = Number(new URLSearchParams(location.search).get('turnSeconds'))
const timed = Number.isInteger(seconds) && seconds >= 1 && seconds <= 75
const state = reactive(createGame({
  mapId: 'race1', aiMode: 'rules', mechanisms: { airdrop: false, turnTimer: timed },
  players: [
    { name: '原型测试玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '规则对手', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ],
}))
state.phase = 'action'
state.dice = { move: 3, toolName: '瞬移' }
state.players[0]!.hand = [
  { uid: 97001, toolId: 'move', points: 3 },
  { uid: 97002, toolId: 'teleport' },
  { uid: 97003, toolId: 'end', system: true },
]
state.players[1]!.cell = { x: 3, y: 9 }
if (new URLSearchParams(location.search).has('brake')) {
  state.players[0]!.characterId = 'russell'
  state.players[0]!.cell = { x: 2, y: 5 }
  for (const x of [2, 3, 4]) state.tiles[5]![x] = { x, y: 5, kind: 'floor' }
  state.tiles[5]![5] = { x: 5, y: 5, kind: 'punchball' }
}
if (new URLSearchParams(location.search).has('punchball')) {
  state.players[0]!.cell = { x: 4, y: 5 }
  state.tiles[5]![3] = { x: 3, y: 5, kind: 'floor' }
  state.tiles[5]![4] = { x: 4, y: 5, kind: 'floor' }
  state.tiles[5]![5] = { x: 5, y: 5, kind: 'punchball' }
}
createApp({
  render: () => h('div', { style: 'height:100vh;display:flex;flex-direction:column' }, [
    h('p', { style: 'margin:0;padding:8px 14px;font:12px sans-serif;background:#f8edd6;color:#69583f;flex:none' },
      `固定合成棋局 · 真实战术模型与规则工具 · 不读写玩家存档${timed ? ` · 起始剩余 ${seconds} 秒` : ''}`),
    h(GameScreen, {
      state, myId: 'human', saveStatus: '独立原型演示 · 不保存',
      ...(timed && { initialProgress: { tutorialStep: -1, timeLeft: seconds } }),
      onExit: () => location.href = '/', onRestart: () => location.reload(),
    }),
  ]),
}).mount('#app')
