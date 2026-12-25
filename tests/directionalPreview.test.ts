import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGame, log, playDirectionTool } from '../src/game/engine.ts'
import { cardAvailability } from '../src/game/actionAvailability.ts'
import { inspectDirectionalTool } from '../src/game/directionalPreview.ts'
import { applyGameCommand, RoomError } from '../server/rooms/commands.ts'

function fixture() {
  const state = createGame({ mapId: 'tutorial', players: [
    { name: '玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '对手', isAI: false, characterId: 'villager', pieceColor: '#5f8d95', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: false } })
  state.phase = 'action'; state.players[0]!.cell = { x: 1, y: 3 }; state.players[1]!.cell = { x: 2, y: 3 }
  state.players[0]!.hand = [{ uid: 90001, toolId: 'punch' }, { uid: 90002, toolId: 'tow' }, { uid: 90003, toolId: 'sprint' }]
  return state
}

test('同格同名时牵引按玩家 ID 预览并结算，重复提交不再移动', () => {
  const state = fixture()
  state.players.push({ ...structuredClone(state.players[1]!), id: 'ai-2' })
  const before = JSON.stringify(state)
  const preview = inspectDirectionalTool(state, 'human', 90002, 'right', 'ai-2')
  assert.deepEqual(preview?.changes.map(change => change.playerId), ['ai-2'])
  assert.equal(JSON.stringify(state), before)
  const command = { type: 'card', uid: 90002, dir: 'right', targetId: 'ai-2' } as const
  applyGameCommand(state, 'human', command)
  assert.throws(() => applyGameCommand(state, 'human', command), RoomError)
  assert.deepEqual(state.players.slice(1).map(p => p.cell), [{ x: 2, y: 3 }, { x: 4, y: 3 }])
})

test('拳击预览准确展示击退结果，预览不耗牌，实际执行结果一致', () => {
  const state = fixture(), before = JSON.stringify(state)
  const preview = inspectDirectionalTool(state, 'human', 90001, 'right')!
  assert.deepEqual(preview.changes, [{ playerId: 'ai-1', from: { x: 2, y: 3 }, to: { x: 4, y: 3 }, finished: false }])
  assert.deepEqual(preview.warnings, [])
  assert.equal(JSON.stringify(state), before)
  playDirectionTool(state, 90001, 'right')
  assert.deepEqual(state.players[1]!.cell, preview.changes[0]!.to)
  assert.ok(!state.players[0]!.hand.some(card => card.uid === 90001))
})

test('墙面反推与对手完赛有明确风险，不把未命中当作非法方向', () => {
  const state = fixture()
  state.tiles[3]![0]!.kind = 'wall'; state.tiles[3]![2]!.kind = 'pit'
  state.players[1]!.cell = { x: 5, y: 5 }
  const backfire = inspectDirectionalTool(state, 'human', 90001, 'left')!
  assert.deepEqual(backfire.changes[0]!.to, state.players[0]!.spawn)
  assert.ok(backfire.warnings.some(text => text.includes('出生点')))
  state.players[0]!.cell = { x: 6, y: 3 }; state.players[1]!.cell = { x: 6, y: 2 }
  const finish = inspectDirectionalTool(state, 'human', 90001, 'up')!
  assert.ok(finish.changes.some(change => change.playerId === 'ai-1' && change.finished))
  assert.ok(finish.warnings.includes('会使对手抵达终点'))
  const miss = inspectDirectionalTool(state, 'human', 90001, 'right')!
  assert.ok(miss, '向边界出拳仍是规则允许、会消费牌的行动')
})

test('牵引必须先选合法玩家，飞跃仅开放合法方向', () => {
  const state = fixture()
  assert.equal(inspectDirectionalTool(state, 'human', 90002, 'right'), null)
  assert.equal(inspectDirectionalTool(state, 'human', 90002, 'right', 'human'), null)
  assert.deepEqual(inspectDirectionalTool(state, 'human', 90002, 'right', 'ai-1')?.changes[0]?.to, { x: 4, y: 3 })
  state.players[0]!.hand = [{ uid: 90004, toolId: 'leap', points: 2 }]
  state.players[0]!.cell = { x: 0, y: 6 }
  assert.equal(inspectDirectionalTool(state, 'human', 90004, 'left'), null)
  assert.deepEqual(inspectDirectionalTool(state, 'human', 90004, 'up')?.changes[0]?.to, { x: 0, y: 4 })
})

test('篮球反弹和火箭中心/周围目标分别按真实规则预览', () => {
  const basketball = fixture()
  basketball.players[0]!.hand = [{ uid: 90101, toolId: 'basketball' }]
  assert.deepEqual(inspectDirectionalTool(basketball, 'human', 90101, 'left')?.changes[0]?.to, { x: 4, y: 3 }, '先碰左边界反弹，再命中右边对手')
  const rocket = fixture()
  rocket.players[0]!.hand = [{ uid: 90102, toolId: 'rocket' }]
  rocket.players.push({ ...rocket.players[1]!, id: 'ai-2', name: '旁边玩家', hand: [], cell: { x: 2, y: 4 } })
  const preview = inspectDirectionalTool(rocket, 'human', 90102, 'right')!
  assert.deepEqual(preview.changes.map(change => [change.playerId, change.to]), [
    ['ai-1', { x: 4, y: 3 }], ['ai-2', { x: 2, y: 5 }],
  ])
  playDirectionTool(rocket, 90102, 'right')
  assert.deepEqual(rocket.players[2]!.cell, { x: 2, y: 5 })
})

test('奖励推演不消费真实随机源、日志编号或修改私有手牌，也不返回这些字段', () => {
  const state = fixture()
  state.players[0]!.hand.push({ uid: 90006, toolId: 'hook', length: 3 })
  state.tiles[1]![1]!.kind = 'wall'; state.tiles[2]![1]!.kind = 'lucky'
  state.players[1]!.hand = [{ uid: 90005, toolId: 'teleport' }]
  log(state, '编号起点'); const lastId = state.logs[0]!.id, before = JSON.stringify(state), random = Math.random
  let calls = 0
  Math.random = () => { calls++; throw new Error('不能读取真实随机源') }
  try {
    const preview = inspectDirectionalTool(state, 'human', 90006, 'up')!
    assert.deepEqual(inspectDirectionalTool(state, 'human', 90006, 'up'), preview)
    assert.ok(preview.warnings.some(text => text.includes('奖励')))
    assert.equal(calls, 0)
    assert.equal(JSON.stringify(state), before)
    assert.equal(JSON.stringify(preview).includes('teleport'), false)
  } finally { Math.random = random }
  log(state, '编号终点'); assert.equal(state.logs[0]!.id, lastId + 1)
})

test('不可用原因与权威拒绝一致：冲刺前提、牵引距离和无相邻空地', () => {
  const state = fixture()
  assert.match(cardAvailability(state, 'human', 90003).reason, /移动牌/)
  const before = JSON.stringify(state)
  assert.throws(() => applyGameCommand(state, 'human', { type: 'card', uid: 90003 }), error => error instanceof RoomError && /移动牌/.test(error.message))
  assert.equal(JSON.stringify(state), before)
  state.players[1]!.cell = { x: 6, y: 0 }
  assert.match(cardAvailability(state, 'human', 90002).reason, /3格内/)
  state.players[0]!.hand.push({ uid: 90006, toolId: 'buildwall' })
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (dx || dy) state.tiles[3 + dy]![1 + dx]!.kind = 'wall'
  }
  assert.match(cardAvailability(state, 'human', 90006).reason, /空白地块/)
  assert.match(cardAvailability(state, 'ai-1', 90001).reason, /等待/)
})

test('篮球命中或落空时每次出牌只生成一条投射轨迹', () => {
  for (const direction of ['left', 'up'] as const) {
    const state = fixture()
    state.players[0]!.hand = [{ uid: 90101, toolId: 'basketball' }]
    playDirectionTool(state, 90101, direction)
    assert.equal(state.players[0]!.hand.length, 0)
    const shots = state.effects.filter(effect => effect.kind === 'projectile')
    assert.equal(shots.length, 1)
    if (direction === 'left') {
      assert.deepEqual(shots[0]!.to, { x: 2, y: 3 })
      assert.deepEqual(state.players[1]!.cell, { x: 4, y: 3 })
    }
  }
})
