import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blocksMove, blocksShot, createGame, knockback, nextTurn, playStormCard, restoreGame } from '../src/game/engine.ts'
import { stormTargets } from '../src/game/actionAvailability.ts'
import { validateGameSnapshot } from '../src/storage/savedMatch.ts'
import type { GameConfig } from '../src/game/types.ts'

function fixture(count = 2) {
  const config: GameConfig = { mapId: 'tutorial', mechanisms: { airdrop: false, turnTimer: false }, players:
    Array.from({ length: count }, (_, i) => ({ name: `玩家${i}`, isAI: i > 0, isHost: i === 0,
      characterId: i === 0 ? 'storm' : 'villager', pieceColor: ['#f2a75c', '#5f8d95', '#81a56c'][i]! })) }
  const state = createGame(config)
  state.players.forEach((player, i) => { player.cell = { x: i ? 5 : 1, y: i ? 5 : 3 } })
  state.tiles[3]![2]!.kind = 'floor'
  return { state, config, center: { x: 2, y: 3 } }
}

test('巨剑吸附相邻玩家并存在于下一玩家整个回合，之后消失', () => {
  const { state, center } = fixture(3)
  playStormCard(state, center)
  assert.deepEqual(state.players[0]!.cell, center)
  assert.equal(state.activeIndex, 1); assert.equal(state.turnNumber, 2)
  assert.equal(state.storm?.remainingTurns, 1)
  assert.equal(blocksMove(state, center), true); assert.equal(blocksShot(state, center), true)
  assert.equal(state.players[0]!.hand.some(card => ['storm', 'roll'].includes(card.toolId)), false)
  nextTurn(state)
  assert.equal(state.activeIndex, 2); assert.equal(state.storm, undefined)
  assert.equal(blocksMove(state, center), false); assert.equal(blocksShot(state, center), false)
})

test('中心被多个玩家竞争时按席位顺序吸附一人，不堆叠；不吸附斜角或两格外玩家', () => {
  const { state, center } = fixture(3)
  state.players[1]!.cell = { x: 3, y: 3 }; state.players[2]!.cell = { x: 2, y: 4 }
  playStormCard(state, center)
  assert.deepEqual(state.players.map(player => player.cell), [center, { x: 3, y: 3 }, { x: 2, y: 4 }])
  const other = fixture(3)
  other.state.players[0]!.cell = { x: 0, y: 3 }
  other.state.players[1]!.cell = { x: 3, y: 4 }; other.state.players[2]!.cell = { x: 4, y: 3 }
  const before = other.state.players.map(player => ({ ...player.cell }))
  playStormCard(other.state, other.center)
  assert.deepEqual(other.state.players.map(player => player.cell), before)
})

test('普通击退仍被巨剑拦住，中心玩家可离开；到期不会再次吸附', () => {
  const { state, center } = fixture()
  playStormCard(state, center)
  knockback(state, state.players[0]!, 'left', 1, '')
  assert.deepEqual(state.players[0]!.cell, { x: 1, y: 3 })
  knockback(state, state.players[0]!, 'right', 1, '')
  assert.deepEqual(state.players[0]!.cell, { x: 1, y: 3 })
  nextTurn(state)
  assert.equal(state.storm, undefined); assert.deepEqual(state.players[0]!.cell, { x: 1, y: 3 })
})

test('吸附进坑洞会回出生点，家园更新出生点，终点立即结束且不再移动其他人', () => {
  for (const kind of ['pit', 'home', 'goal'] as const) {
    const { state, center } = fixture(3)
    state.tiles[3]![2]!.kind = kind; state.players[1]!.cell = { x: 3, y: 3 }
    playStormCard(state, center)
    if (kind === 'pit') assert.deepEqual(state.players[0]!.cell, state.players[0]!.spawn)
    if (kind === 'home') assert.deepEqual(state.players[0]!.spawn, center)
    if (kind === 'goal') {
      assert.equal(state.finished, true); assert.equal(state.phase, 'finished')
      assert.deepEqual(state.players[1]!.cell, { x: 3, y: 3 })
      assert.equal(state.players[1]!.finishedTurn, undefined)
    }
  }
})

test('非法目标、错误阶段、等待奖励和结束局面不耗牌也不召唤', () => {
  const targets = [{ x: -1, y: 0 }, { x: 1.5, y: 3 }, { x: NaN, y: 3 }, { x: 6, y: 6 }, { x: 1, y: 3 }, { x: 5, y: 5 }]
  for (const target of targets) {
    const { state } = fixture(), before = JSON.stringify(state)
    playStormCard(state, target); assert.equal(JSON.stringify(state), before)
  }
  for (const condition of ['wall', 'reward', 'action', 'finished'] as const) {
    const { state, center } = fixture()
    if (condition === 'wall') state.tiles[3]![2]!.kind = 'wall'
    if (condition === 'reward') state.pendingReward = { playerId: 'human', options: [], reason: '测试等待' }
    if (condition === 'action') state.phase = 'action'
    if (condition === 'finished') { state.finished = true; state.phase = 'finished' }
    const before = JSON.stringify(state); playStormCard(state, center); assert.equal(JSON.stringify(state), before)
  }
})

test('现有巨剑中心不能重复选中，其他合法位置可用新巨剑替换', () => {
  const { state, center } = fixture()
  state.storm = { id: 9001, cell: center, remainingTurns: 1 }
  assert.equal(stormTargets(state, state.players[0]!).some(cell => cell.x === center.x && cell.y === center.y), false)
  const before = JSON.stringify(state); playStormCard(state, center); assert.equal(JSON.stringify(state), before)
  playStormCard(state, { x: 2, y: 4 })
  assert.deepEqual(state.storm?.cell, { x: 2, y: 4 })
})

test('持续中的巨剑通过完整快照验证，恢复不重吸附、不延长，下一交接正常到期', () => {
  const { state, center, config } = fixture()
  playStormCard(state, center); validateGameSnapshot(config, state)
  const restored = restoreGame(state)
  assert.deepEqual(restored, JSON.parse(JSON.stringify(state)))
  nextTurn(restored); nextTurn(state)
  assert.equal(restored.storm, undefined); assert.equal(state.storm, undefined)
  assert.deepEqual(restored.players.map(player => player.cell), state.players.map(player => player.cell))
})
