import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGame, resolveMoveCard } from '../src/game/engine.ts'
import { aiStep } from '../src/game/ai.ts'
import { applyGameCommand } from '../server/rooms/commands.ts'
import {
  createTacticalAnalysis, createTacticalSnapshot, executeTacticalAction, inspectTacticalAction,
  listTacticalActions, tacticalSnapshotKey,
} from '../src/game/tactical.ts'
import { createTacticalConfirmation, resolveTacticalConfirmation } from '../src/game/tacticalConfirmation.ts'
import { runTacticalAgent } from '../server/agent/harness.ts'
import type { KnowledgeChunk } from '../server/rag/knowledge.ts'

function fixture(points = [0, 4], characterId = 'villager') {
  const state = createGame({ mapId: 'race1', mechanisms: { airdrop: false, turnTimer: false }, players: [
    { name: '多牌测试玩家', isAI: false, characterId, pieceColor: '#ffccaa', isHost: true },
    { name: '多牌测试对手', isAI: true, characterId: 'robot', pieceColor: '#ccddee', isHost: false },
  ] })
  // 保留地图尺寸与唯一出生/终点，移除随机与地形干扰，逐张核对实际落点。
  for (const tile of state.tiles.flat()) if (!['start', 'goal'].includes(tile.kind)) {
    tile.kind = 'floor'; delete tile.dir; delete tile.durability
  }
  state.phase = 'action'
  state.pigs = []; state.wallets = []
  state.players[0].cell = { x: 0, y: 9 }
  state.players[1].cell = { x: 5, y: 5 }
  state.players[0].hand = points.map((value, index) => ({ uid: 96001 + index, toolId: 'move', points: value }))
  return state
}

test('紧邻拳击球也能选方向，反弹预览和房间执行落点相同', () => {
  const state = fixture([4])
  state.players[0].cell = { x: 3, y: 5 }
  state.tiles[5][4].kind = 'punchball'
  const before = JSON.stringify(state)
  const preview = inspectTacticalAction(state, 'human', 'move:96001:right')
  assert.deepEqual(preview?.to, { x: 2, y: 5 })
  assert.ok(preview.warnings.some(text => text.includes('拳击球')))
  assert.equal(JSON.stringify(state), before)
  applyGameCommand(state, 'human', { type: 'card', uid: 96001, dir: 'right' })
  assert.deepEqual(state.players[0].cell, preview.to)
})

test('罗素可在撞球前最后一格制动，越过碰撞点的制动请求不耗牌', () => {
  const state = fixture([5], 'russell')
  state.tiles[9][3].kind = 'punchball'
  const before = JSON.stringify(state)
  assert.throws(() => applyGameCommand(state, 'human', { type: 'card', uid: 96001, dir: 'right', stopAfter: 4 }))
  assert.equal(JSON.stringify(state), before)
  const preview = inspectTacticalAction(state, 'human', 'move:96001:right:2')
  assert.deepEqual(preview?.to, { x: 2, y: 9 })
  assert.deepEqual(inspectTacticalAction(state, 'human', 'move:96001:right')?.to, { x: 1, y: 9 })
  const full = structuredClone(state)
  resolveMoveCard(full, 'right', 3, 96001)
  assert.doesNotMatch(full.logs[0].text, /制动/)
  applyGameCommand(state, 'human', { type: 'card', uid: 96001, dir: 'right', stopAfter: 2 })
  assert.deepEqual(state.players[0].cell, preview.to)
})

test('首张0点不遮住后续4点移动：默认候选、缓存推演与真实执行均使用第二张UID', () => {
  const state = fixture(), before = JSON.stringify(state), key = tacticalSnapshotKey(state)
  const actions = listTacticalActions(state, 'human').filter(action => action.kind === 'move')
  assert.ok(actions.length > 0)
  assert.ok(actions.every(action => action.uid === 96002))
  const preview = createTacticalAnalysis(state, 'human').inspect('move:96002:right')!
  assert.ok(preview)
  assert.deepEqual(preview.to, { x: 4, y: 9 })
  assert.equal(JSON.stringify(state), before, '候选与推演不改变局面或手牌')
  assert.equal(executeTacticalAction(state, 'human', preview.action.actionId, key).ok, true)
  assert.deepEqual(state.players[0].cell, preview.to)
  assert.deepEqual(state.players[0].hand.map(card => card.uid), [96001])
  const applied = JSON.stringify(state)
  assert.equal(executeTacticalAction(state, 'human', preview.action.actionId, key).ok, false)
  assert.equal(JSON.stringify(state), applied, '重复旧建议不额外消费剩余0点牌')
})

test('2点与4点移动各有独立候选和落点，执行选定UID不消费另一张', () => {
  for (const [uid, expectedX] of [[96001, 2], [96002, 4]]) {
    const state = fixture([2, 4]), actions = listTacticalActions(state, 'human')
    assert.ok(actions.some(action => action.actionId === 'move:96001:right'))
    assert.ok(actions.some(action => action.actionId === 'move:96002:right'))
    const preview = inspectTacticalAction(state, 'human', `move:${uid}:right`)!
    assert.deepEqual(preview.to, { x: expectedX, y: 9 })
    assert.match(preview.action.label, new RegExp(`${expectedX} 点移动牌`))
    assert.equal(executeTacticalAction(state, 'human', preview.action.actionId, tacticalSnapshotKey(state)).ok, true)
    assert.deepEqual(state.players[0].cell, preview.to)
    assert.deepEqual(state.players[0].hand.map(card => card.uid), [uid === 96001 ? 96002 : 96001])
  }
})

test('同点数默认不重复展开，但手动指定同点数第二张时尊重UID且可独立消费', () => {
  const state = fixture([2, 2])
  const defaults = listTacticalActions(state, 'human').filter(action => action.kind === 'move')
  assert.ok(defaults.length > 0)
  assert.ok(defaults.every(action => action.uid === 96001))
  const selected = listTacticalActions(state, 'human', 96002).filter(action => action.kind === 'move')
  assert.equal(selected.length, defaults.length)
  assert.ok(selected.every(action => action.uid === 96002))
  const preview = inspectTacticalAction(state, 'human', 'move:96002:right', 96002)!
  assert.deepEqual(preview.to, { x: 2, y: 9 })
  resolveMoveCard(state, 'right', undefined, 96002)
  assert.deepEqual(state.players[0].cell, preview.to)
  assert.deepEqual(state.players[0].hand.map(card => card.uid), [96001])
  assert.ok(listTacticalActions(state, 'human', 99999).every(action => action.kind !== 'move'))
})

test('罗素的制动候选按每张移动牌的点数提供，第二张制动只消费第二张', () => {
  const state = fixture([2, 4], 'russell'), actions = listTacticalActions(state, 'human')
  assert.ok(actions.some(action => action.actionId === 'move:96001:right:1'))
  assert.equal(actions.some(action => action.actionId === 'move:96001:right:2'), false)
  for (const stop of [1, 2, 3]) assert.ok(actions.some(action => action.actionId === `move:96002:right:${stop}`))
  const preview = inspectTacticalAction(state, 'human', 'move:96002:right:2')!
  assert.deepEqual(preview.to, { x: 2, y: 9 })
  assert.equal(executeTacticalAction(state, 'human', preview.action.actionId, tacticalSnapshotKey(state)).ok, true)
  assert.deepEqual(state.players[0].cell, preview.to)
  assert.deepEqual(state.players[0].hand.map(card => card.uid), [96001])
})

test('选择第二张移动牌的预览不改变冲刺目标：标签、推演与实际均增加第一张', () => {
  const state = fixture()
  state.players[0].hand.push({ uid: 96003, toolId: 'sprint' })
  const action = listTacticalActions(state, 'human', 96002).find(action => action.kind === 'sprint')!
  assert.match(action.label, /第一张移动牌从 0 点增加到 2 点/)
  const preview = inspectTacticalAction(state, 'human', action.actionId, 96002)!
  assert.match(preview.summary, /第一张移动牌.*0 点.*2 点/)
  assert.deepEqual(preview.to, state.players[0].cell)
  assert.deepEqual(state.players[0].hand.filter(card => card.toolId === 'move').map(card => card.points), [0, 4])
  assert.equal(executeTacticalAction(state, 'human', action.actionId, tacticalSnapshotKey(state)).ok, true)
  assert.deepEqual(state.players[0].hand.map(card => ({ uid: card.uid, points: card.points })), [
    { uid: 96001, points: 2 }, { uid: 96002, points: 4 },
  ])
})

test('注入模型通过默认工具/Harness找到第二张移动，明确确认后执行且不能重复确认', async () => {
  const state = fixture(), key = tacticalSnapshotKey(state), before = JSON.stringify(state)
  const actionId = 'move:96002:right'
  const chunks: KnowledgeChunk[] = [{ id: 'move.basic', title: '移动', text: '按所选移动牌点数向指定方向滑行。',
    keywords: ['移动牌'], source: 'knowledge/test-only.md', sourceLines: [1, 1], rulesVersion: 'injected-test' }]
  const decisions = [
    { type: 'tool', name: 'list_actions', args: {} },
    { type: 'tool', name: 'inspect_action', args: { actionId } },
    { type: 'tool', name: 'lookup_rules', args: { query: '移动牌' } },
    { type: 'final', actionId, reason: '使用第二张4点移动牌向右滑行。', sourceIds: ['move.basic'] },
  ]
  let calls = 0
  const result = await runTacticalAgent({ snapshot: createTacticalSnapshot(state, 'human'), playerId: 'human', goal: '用4点移动牌向右移动。' }, {
    chunks,
    model: async () => ({ content: JSON.stringify(decisions[calls++]), model: 'injected-multiple-move-test', usage: null }),
  })
  assert.equal(result.status, 'awaiting_confirmation')
  assert.equal(result.steps, 4)
  assert.equal(result.proposal?.actionId, actionId)
  const listed = result.events.find(event => event.toolName === 'list_actions' && event.status === 'ok')!.result as { actions: { actionId: string }[] }
  assert.ok(listed.actions.some(action => action.actionId === actionId), '第二张行动实际经过默认工具列表')
  assert.equal(JSON.stringify(state), before, 'Harness只给出建议，不自动出牌')
  const confirmation = createTacticalConfirmation(state, 'human', actionId, key, result.proposal!.expiresAt)!
  assert.ok(confirmation)
  assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).ok, true)
  assert.deepEqual(state.players[0].cell, { x: 4, y: 9 })
  assert.deepEqual(state.players[0].hand.map(card => card.uid), [96001])
  const applied = JSON.stringify(state)
  assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).ok, false)
  assert.equal(JSON.stringify(state), applied)
})

test('规则AI比较不同点数牌并消费真正最优的UID，推演不提前消耗真实钱包随机源', () => {
  for (const points of [[0, 4], [2, 4]]) {
    const state = fixture(points)
    state.players[0].isAI = true
    state.tiles[8][0].kind = 'wall' // 只能向右接近终点，4点落点优于2点。
    state.wallets = [{ id: 96010, cell: { x: 4, y: 9 } }]
    const originalRandom = Math.random
    let randomCalls = 0
    Math.random = () => { randomCalls++; return 0 }
    try { assert.equal(aiStep(state), true) }
    finally { Math.random = originalRandom }
    assert.deepEqual(state.players[0].cell, { x: 4, y: 9 })
    assert.ok(state.players[0].hand.some(card => card.uid === 96001), '第一张移动牌仍在')
    assert.equal(state.players[0].hand.some(card => card.uid === 96002), false, '实际消费第二张')
    assert.equal(state.wallets.length, 0)
    assert.equal(randomCalls, 1, '只有真实执行的一次钱包奖励消费随机数')
  }
})

test('规则AI罗素在坑前制动并对齐终点列，普通角色不能借用制动', () => {
  for (const character of ['russell', 'villager']) {
    const state = fixture([0, 4], character)
    const actor = state.players[0]!
    actor.isAI = true
    actor.cell = { x: 6, y: 4 }
    state.tiles[3]![6]!.kind = 'wall'
    state.tiles[4]![9]!.kind = 'pit'
    assert.equal(aiStep(state), true)
    if (character === 'russell') {
      assert.deepEqual(actor.cell, { x: 8, y: 4 })
      assert.deepEqual(actor.hand.map(card => card.uid), [96001])
    } else assert.notDeepEqual(actor.cell, { x: 8, y: 4 })
  }
})

test('法真可以直接冲线时不制衡，第二张移动可完赛时不先冲刺', () => {
  for (const toolId of ['balance', 'sprint'] as const) {
    const state = fixture(toolId === 'balance' ? [4] : [1, 4], 'fazhen')
    const actor = state.players[0]!
    actor.isAI = true
    actor.cell = { x: 4, y: 0 }
    actor.hand.push({ uid: 97001, toolId, points: 2 })
    assert.equal(aiStep(state), true)
    assert.equal(state.finished, true, toolId)
    assert.deepEqual(actor.cell, { x: 8, y: 0 })
    assert.equal(actor.savedMove, 0)
    assert.deepEqual(actor.hand.map(card => card.uid), toolId === 'balance' ? [97001] : [96001, 97001])
  }
})

test('飞跃可以直接完赛时不浪费冲刺', () => {
  const state = fixture([1])
  const actor = state.players[0]!
  actor.isAI = true
  actor.cell = { x: 4, y: 0 }
  actor.hand.push({ uid: 97001, toolId: 'sprint' }, { uid: 97002, toolId: 'leap', points: 4 })
  assert.equal(aiStep(state), true)
  assert.equal(state.finished, true)
  assert.deepEqual(actor.hand.map(card => card.uid), [96001, 97001])
})

test('规则AI能用冲刺激活零点移动，分两次行动完赛', () => {
  const state = fixture([0])
  const actor = state.players[0]!
  actor.isAI = true
  actor.cell = { x: 6, y: 0 }
  actor.hand.push({ uid: 97001, toolId: 'sprint' })
  assert.equal(aiStep(state), true)
  assert.deepEqual(actor.hand, [{ uid: 96001, toolId: 'move', points: 2 }])
  assert.deepEqual(actor.cell, { x: 6, y: 0 })
  assert.equal(state.phase, 'action')
  assert.equal(aiStep(state), true)
  assert.equal(state.finished, true)
})

test('冲刺会滑入坑时保留原有安全移动，推演不能消耗手牌或写入日志', () => {
  const state = fixture([2])
  const actor = state.players[0]!
  actor.isAI = true
  actor.cell = { x: 6, y: 4 }
  state.tiles[3]![6]!.kind = 'wall'
  state.tiles[4]![9]!.kind = 'pit'
  actor.hand.push({ uid: 97001, toolId: 'sprint' })
  assert.equal(aiStep(state), true)
  assert.deepEqual(actor.cell, { x: 8, y: 4 })
  assert.deepEqual(actor.hand, [{ uid: 97001, toolId: 'sprint' }])
  assert.equal(state.logs.some(log => log.text.includes('使用冲刺')), false)
})

test('冲刺提示区分下一张牌的终点、坑洞与当前不移动的结算', () => {
  const state = fixture([2, 1])
  const actor = state.players[0]!
  actor.cell = { x: 4, y: 0 }
  actor.hand.push({ uid: 97001, toolId: 'sprint' })
  state.tiles[0]![1]!.kind = 'pit'
  const before = JSON.stringify(state)
  const preview = inspectTacticalAction(state, actor.id, 'sprint:97001')!
  assert.match(preview.summary, /向右到\(8,0\)，抵达终点/)
  assert.match(preview.summary, /向左到\(0,9\)，回到出生点/)
  assert.doesNotMatch(preview.summary, /向上/)
  assert.deepEqual(preview.to, actor.cell)
  assert.equal(preview.finished, false)
  assert.deepEqual(preview.warnings, [])
  assert.equal(JSON.stringify(state), before)
})

test('罗素冲刺预览按传送带支付次数提示坑前制动，免费推进直入坑时不给虚假停点', () => {
  for (const pitX of [2, 3]) {
    const state = fixture([1], 'russell')
    state.tiles[9]![1] = { x: 1, y: 9, kind: 'conveyor', dir: 'right' }
    state.tiles[9]![pitX]!.kind = 'pit'
    state.players[0]!.hand.push({ uid: 97001, toolId: 'sprint' })
    const before = JSON.stringify(state)
    const preview = inspectTacticalAction(state, 'human', 'sprint:97001')!
    assert.equal(JSON.stringify(state), before)
    if (pitX === 2) {
      assert.doesNotMatch(preview.summary, /制动/)
      continue
    }
    assert.match(preview.summary, /第1步制动可停在\(2,9\)/)
    assert.equal(executeTacticalAction(state, 'human', 'sprint:97001', tacticalSnapshotKey(state)).ok, true)
    resolveMoveCard(state, 'right', 1, 96001)
    assert.deepEqual(state.players[0]!.cell, { x: 2, y: 9 })
  }
})
