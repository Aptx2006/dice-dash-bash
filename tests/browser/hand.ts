import { createApp, h, reactive } from 'vue'
import GameScreen from '../../src/components/GameScreen.vue'
import { beginTurn, createGame, findGoal, playTeleportTool } from '../../src/game/engine.ts'
import type { ToolId } from '../../src/game/types.ts'
import { MAPS } from '../../src/game/maps.ts'
import '../../src/style.css'

// 合成UI场景：不读取/保存玩家存档，不请求模型，也不进入真实房间。
const params = new URLSearchParams(location.search)
const mapId = MAPS.find(map => map.id === params.get('map'))?.id ?? 'race1'
const requestedCount = Number(params.get('stack'))
const stackCount = Number.isInteger(requestedCount) && requestedCount >= 2 && requestedCount <= 8 ? requestedCount : 0
const shared = stackCount > 0 && params.has('shared')
const sharedTow = shared && params.has('tow')
const stormCase = !stackCount && params.get('cells') === 'storm'
const colors = ['#f2a75c', '#5f8d95', '#8fdfba', '#c9a0e8', '#7fb8e8', '#efc66d', '#d9714f', '#a8c86a']
const players = stackCount ? colors.slice(0, stackCount).map((pieceColor, index) => ({
  name: index ? `测试机器人${index + 1}` : '测试玩家', isAI: index > 0, characterId: 'villager', pieceColor, isHost: index === 0,
})) : [
  { name: '长昵称测试十二字以内', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
  { name: '测试机器人', isAI: true, characterId: 'russell', pieceColor: '#5f8d95', isHost: false },
]
const state = reactive(createGame({ mapId, aiMode: 'rules', mechanisms: { airdrop: false, turnTimer: false }, players }))
const cards: ToolId[] = ['hook', 'blink', 'bomb', 'basketball', 'sprint', 'wallet', 'teleport', 'punch']
if (!stackCount) {
  state.phase = 'action'; state.dice = { move: 3, toolName: '钩锁' }
  state.players[0].hand = [{ uid: 99990, toolId: 'move', points: 3 }, ...Array.from({ length: 24 }, (_, i) => ({ uid: 100000 + i, toolId: cards[i % cards.length] })), { uid: 99991, toolId: 'end', system: true }]
} else if (shared) {
  // 中盘两组同格玩家，以及单独的棋子。保持双方原有出生点。
  state.players.forEach((player, index) => {
    player.cell = index === 0 ? { x: 2, y: 8 } : index < 5 ? { x: 3, y: 8 } : { x: 4, y: 8 }
  })
  state.activeIndex = 1
  state.turnNumber = 10
  state.players[1]!.isAI = false
  state.players[0]!.hand = []
  beginTurn(state)
  if (sharedTow) {
    state.phase = 'action'
    state.dice = { move: 2, toolName: '牵引' }
    state.players[1]!.hand = [{ uid: 92901, toolId: 'tow' }, { uid: 92902, toolId: 'end', system: true }]
  }
}

if (!stackCount && params.has('tools')) {
  state.players[1]!.cell = { x: 1, y: 9 }
  state.players[0]!.hand = params.get('tools') === 'moves'
    ? [{ uid: 91003, toolId: 'move', points: 0 }, { uid: 91004, toolId: 'move', points: 4 }, { uid: 91005, toolId: 'end', system: true }]
    : [{ uid: 91000, toolId: 'punch' }, { uid: 91001, toolId: 'tow' }, { uid: 91002, toolId: 'sprint' }, { uid: 91005, toolId: 'end', system: true }]
}
if (!stackCount && params.has('finish')) {
  const teleport = state.players[0]!.hand.find(card => card.toolId === 'teleport')!
  playTeleportTool(state, teleport.uid, findGoal(state))
}
if (stormCase) {
  state.phase = 'turnStart'; state.players[0]!.characterId = 'storm'
  state.players[0]!.hand = [{ uid: 92001, toolId: 'storm', system: true }, { uid: 92002, toolId: 'roll', system: true }]
  state.players[1]!.isAI = false; state.players[1]!.name = '热座测试玩家'
  state.players[1]!.cell = { x: 5, y: 5 }
  state.pigs = [{ id: 93001, cell: { x: 2, y: 8 } }]
  state.bombs = [{ id: 93002, cell: { x: 3, y: 8 }, ownerId: 'human', plantedTurn: 1 }]
  state.wallets = [{ id: 93003, cell: { x: 4, y: 8 } }]
  state.ghost = { cell: { x: 5, y: 8 } }
}
if (params.has('frame')) {
  const myId = stormCase || shared ? state.players[state.activeIndex]!.id : 'human'
  createApp({ render: () => h(GameScreen, { state, myId, saveStatus: '合成UI测试 · 不保存', onExit: () => location.reload(), onRestart: () => location.reload() }) }).mount('#app')
} else {
  const sizes = { desktop: [1280, 720], mobile: [375, 812], landscape: [812, 375] }
  const selected = params.get('size') as keyof typeof sizes
  const [width, height] = sizes[selected] ?? sizes.desktop
  const root = document.querySelector('#app')!
  const stackQuery = stackCount ? `&stack=${stackCount}${shared ? '&shared=1' : ''}${sharedTow ? '&tow=1' : ''}` : ''
  root.innerHTML = `<p style="padding:12px;margin:0">合成UI回归场景 · 不保存、不调用模型　<a href="?size=desktop${stackQuery}">桌面</a>　<a href="?size=mobile${stackQuery}">375竖屏</a>　<a href="?size=landscape${stackQuery}">812横屏</a></p>`
  const frame = document.createElement('iframe')
  const metrics = document.createElement('p')
  metrics.style.cssText = 'margin:0;padding:4px 12px;font-size:12px;'
  metrics.setAttribute('role', 'status'); root.append(metrics)
  frame.title = '游戏测试视口'; frame.src = `/tests/browser/hand.html?frame=1&map=${mapId}${stormCase ? '&cells=storm' : ''}${params.has('finish') ? '&finish=1' : ''}${params.has('tools') ? `&tools=${params.get('tools') === 'moves' ? 'moves' : '1'}` : ''}${stackQuery}`
  frame.style.cssText = `display:block;width:${width}px;height:${height}px;max-width:none;border:1px solid #888;margin:0 auto;`
  frame.addEventListener('load', () => {
    const document = frame.contentDocument!, view = frame.contentWindow!
    const board = document.querySelector<HTMLElement>('.board-wrap')!, hand = document.querySelector<HTMLElement>('.tool-hand')!
    const height = (selector: string) => Math.round(document.querySelector(selector)!.getBoundingClientRect().height)
    const report = () => { metrics.textContent = `视口 ${view.innerWidth}×${view.innerHeight} · 棋盘 ${height('.board-wrap')}px · 手牌 ${height('.tool-hand')}px · 页面宽度 ${document.documentElement.scrollWidth}px` }
    const observer = new ResizeObserver(report); observer.observe(board); observer.observe(hand); report()
  })
  root.append(frame)
}
