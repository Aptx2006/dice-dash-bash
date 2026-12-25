import { createApp, h, reactive, ref, watch } from 'vue'
import GameScreen from '../../src/components/GameScreen.vue'
import { createGame } from '../../src/game/engine.ts'
import { loadMatch, saveMatch } from '../../src/storage/savedMatch.ts'
import '../../src/style.css'

// 仅使用当前标签页的测试键，避免读写正式存档。
const basketball = new URLSearchParams(location.search).has('basketball')
const prefix = basketball ? 'ball-test-' : 'edge-test-'
const store = () => ({
  getItem: (key: string) => sessionStorage.getItem(prefix + key),
  setItem: (key: string, value: string) => sessionStorage.setItem(prefix + key, value),
})
const config = { mapId: 'race1', mechanisms: { airdrop: false, turnTimer: false }, players: [
  { name: '测试玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
  { name: '测试机器人', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
] }
const restored = loadMatch(store)
if (restored.warning) throw new Error(restored.warning)
const state = reactive(restored.match?.state ?? createGame(config))
if (!restored.match) {
  state.phase = 'action'
  state.players[0]!.cell = { x: 0, y: 6 }
  state.players[0]!.hand = [{ uid: 90001, toolId: 'punch' }, { uid: 90002, toolId: 'end', system: true }]
  state.tiles[6]![1] = { x: 1, y: 6, kind: 'floor' }
  if (basketball) {
    state.players[0]!.hand[0]!.toolId = 'basketball'
    state.players[1]!.cell = { x: 1, y: 6 }
    for (const x of [2, 3]) state.tiles[6]![x] = { x, y: 6, kind: 'floor' }
  }
}
const status = ref('')
watch(state, () => {
  const result = saveMatch({ config, state, roomCode: 'EDGE', tutorialStep: -1, timeLeft: 75 }, store)
  const { x, y } = state.players[basketball ? 1 : 0]!.cell
  status.value = result.warning || (restored.match ? '已恢复' : '已保存') + (basketball ? ' · 对手坐标 (' : ' · 当前坐标 (') + x + ',' + y + ')'
}, { immediate: true, flush: 'post' })
createApp({ render: () => h(GameScreen, { state, myId: 'human', saveStatus: status.value }) }).mount('#app')
