import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cellToolTargets, inspectCellTool, parseCellCoordinates } from '../src/game/cellPreview.ts'
import { createGame, log, playAdjacentTool, playBlinkTool, playStormCard, playTeleportTool } from '../src/game/engine.ts'
import type { ToolId } from '../src/game/types.ts'

function fixture(toolId: ToolId = 'teleport') {
  const state = createGame({ mapId: 'tutorial', mechanisms: { airdrop: false, turnTimer: false }, players: [
    { name: '玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '对手', isAI: false, characterId: 'villager', pieceColor: '#5f8d95', isHost: false },
  ] })
  state.phase = 'action'; state.players[0]!.cell = { x: 1, y: 3 }; state.players[1]!.cell = { x: 5, y: 5 }
  state.players[0]!.hand = [{ uid: 93001, toolId }, { uid: 93002, toolId: 'end', system: true }]
  return state
}

test('坐标解析接受数字输入框的数值与文本，拒绝空白、负数、小数和非有限值', () => {
  assert.deepEqual(parseCellCoordinates(0, 10), { x: 0, y: 10 })
  assert.deepEqual(parseCellCoordinates(' 1 ', '3'), { x: 1, y: 3 })
  for (const value of ['', ' ', -1, 1.5, 'x', Infinity, NaN]) {
    assert.equal(parseCellCoordinates(value, 1), null)
    assert.equal(parseCellCoordinates(1, value), null)
  }
})

test('瞬移预览毒气会返回出生点，预览不耗牌，确认后的实际结果一致', () => {
  const state = fixture(), target = { x: 2, y: 3 }
  state.tiles[3]![2]!.kind = 'poison'
  const before = JSON.stringify(state), preview = inspectCellTool(state, 'human', 93001, target)!
  assert.equal(preview.terrain, '毒气'); assert.deepEqual(preview.actorDestination, state.players[0]!.spawn)
  assert.ok(preview.warnings.some(text => text.includes('危险地形')))
  assert.equal(JSON.stringify(state), before)
  playTeleportTool(state, 93001, target)
  assert.deepEqual(state.players[0]!.cell, preview.actorDestination)
  assert.equal(state.players[0]!.hand.some(card => card.uid === 93001), false)
})

test('瞬移终点明确显示完赛，非法、占用、坑洞和非整数目标拒绝', () => {
  const state = fixture()
  assert.equal(inspectCellTool(state, 'human', 93001, { x: 6, y: 0 })?.finished, true)
  state.tiles[3]![2]!.kind = 'pit'
  for (const target of [{ x: 2, y: 3 }, { x: 5, y: 5 }, { x: 1, y: 3 }, { x: -1, y: 0 }, { x: 1.5, y: 2 }, { x: 7, y: 0 }, { x: NaN, y: 3 }]) {
    assert.equal(inspectCellTool(state, 'human', 93001, target), null)
  }
})

test('瞬步只开放附近目标，坑洞与毒气会显示结算风险，回合结束也可预览', () => {
  const state = fixture('blink'); state.phase = 'turnEnd'
  state.tiles[3]![2]!.kind = 'pit'
  assert.equal(inspectCellTool(state, 'human', 93001, { x: 6, y: 0 }), null)
  const preview = inspectCellTool(state, 'human', 93001, { x: 2, y: 3 })!
  assert.deepEqual(preview.actorDestination, state.players[0]!.spawn)
  assert.ok(preview.warnings.length)
  playBlinkTool(state, 93001, { x: 2, y: 3 })
  assert.deepEqual(state.players[0]!.cell, preview.actorDestination)
})

test('砌墙与钱包只预览相邻空白格，显示实体变化且不移动玩家', () => {
  for (const toolId of ['buildwall', 'wallet'] as const) {
    const state = fixture(toolId), target = { x: 2, y: 3 }, before = JSON.stringify(state)
    const preview = inspectCellTool(state, 'human', 93001, target)!
    assert.equal(preview.boardChanged, true); assert.deepEqual(preview.actorDestination, { x: 1, y: 3 })
    assert.equal(JSON.stringify(state), before)
    state.tiles[2]![2]!.kind = 'lucky'
    assert.equal(inspectCellTool(state, 'human', 93001, { x: 2, y: 2 }), null)
    playAdjacentTool(state, 93001, target)
    if (toolId === 'buildwall') assert.equal(state.tiles[3]![2]!.kind, 'earthwall')
    else assert.deepEqual(state.wallets[0]!.cell, target)
  }
})

test('风暴预览显示真实吸附和持久巨剑，并明确使用后交出回合', () => {
  const state = fixture('storm'); state.phase = 'turnStart'; state.players[0]!.characterId = 'storm'
  const before = JSON.stringify(state), target = { x: 2, y: 3 }
  const preview = inspectCellTool(state, 'human', 93001, target)!
  assert.equal(preview.endsTurn, true)
  assert.equal(preview.boardChanged, true)
  assert.deepEqual(preview.actorDestination, target)
  assert.equal(JSON.stringify(state), before)
  playStormCard(state, target)
  assert.equal(state.activeIndex, 1); assert.equal(state.turnNumber, 2)
  assert.deepEqual(state.players[0]!.cell, preview.actorDestination)
  assert.deepEqual(state.storm?.cell, target); assert.equal(state.storm?.remainingTurns, 1)
})

test('奖励推演隔离随机流与编号，不返回对手手牌和随机奖励牌面', () => {
  const state = fixture(), target = { x: 2, y: 3 }
  state.tiles[3]![2]!.kind = 'lucky'; state.players[1]!.hand = [{ uid: 999999, toolId: 'tow' }]
  log(state, '预览前编号'); const lastId = state.logs[0]!.id, before = JSON.stringify(state), random = Math.random
  Math.random = () => { throw new Error('不能读取真实随机源') }
  try {
    const preview = inspectCellTool(state, 'human', 93001, target)!
    assert.equal(preview.requiresReward, true)
    assert.deepEqual(inspectCellTool(state, 'human', 93001, target), preview)
    assert.equal(JSON.stringify(state), before)
    for (const privateField of ['options', 'hand', 'tow', '999999']) assert.equal(JSON.stringify(preview).includes(privateField), false)
  } finally { Math.random = random }
  log(state, '预览后编号'); assert.equal(state.logs[0]!.id, lastId + 1)
})

test('手牌移除、奖励阶段、非本人和不支持道具均不产生可确认预览', () => {
  const state = fixture(), target = { x: 2, y: 3 }
  assert.equal(inspectCellTool(state, 'ai-1', 93001, target), null)
  state.pendingReward = { playerId: 'human', options: [], reason: '测试等待领奖' }
  assert.equal(inspectCellTool(state, 'human', 93001, target), null)
  delete state.pendingReward; state.players[0]!.hand = []
  assert.deepEqual(cellToolTargets(state, 'human', 93001), [])
  const punch = fixture('punch')
  assert.equal(inspectCellTool(punch, 'human', 93001, target), null)
})
