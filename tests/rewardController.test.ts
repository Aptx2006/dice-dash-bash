import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGame } from '../src/game/engine.ts'
import { createOpponentController } from '../src/agent/opponentController.ts'

function fixture() {
  const state = createGame({ mapId: 'race1', aiMode: 'cloud', players: [
    { name: '玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '机器人', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: false } })
  state.phase = 'reward'
  return state
}

test('真人回合中机器人领奖由规则推进，不请求云模型，不更改回合归属', async () => {
  const state = fixture()
  state.pendingReward = { playerId: 'ai-1', options: [{ uid: 99901, toolId: 'blink' }], reason: '被击退到奖励格', resumePhase: 'turnEnd' }
  let requests = 0
  const controller = createOpponentController({ request: async () => { requests++; throw new Error('奖励不需要云调用') } })
  const outcome = await controller.step(state)
  assert.equal(outcome.acted, true); assert.equal(requests, 0)
  assert.equal(state.activeIndex, 0); assert.equal(state.turnNumber, 1); assert.equal(state.phase, 'turnEnd')
  assert.ok(state.players[1]!.hand.some(card => card.uid === 99901))
  assert.equal(state.pendingReward, undefined)
  assert.equal(state.logs.some(log => /选择.*瞬步|领取.*瞬步/.test(log.text)), false)
  controller.dispose()
})

test('机器人回合中的真人奖励等待真人，不让AI控制器替领或继续出牌', async () => {
  const state = fixture(); state.activeIndex = 1
  state.pendingReward = { playerId: 'human', options: [{ uid: 99901, toolId: 'blink' }], reason: '被击退到奖励格', resumePhase: 'action' }
  const before = JSON.stringify(state)
  const controller = createOpponentController({ request: async () => { throw new Error('不能调用') } })
  assert.deepEqual(await controller.step(state), { acted: false })
  assert.equal(JSON.stringify(state), before)
  controller.dispose()
})

test('非行动席位的机器人领奖不受真人私有移动牌影响', async () => {
  for (const points of [0, 6]) {
    const state = fixture()
    state.players[0]!.hand = points ? [{ uid: 91000, toolId: 'move', points }] : []
    state.pendingReward = { playerId: 'ai-1', options: [
      { uid: 99901, toolId: 'sprint' }, { uid: 99902, toolId: 'blink' },
    ], reason: '被击退到奖励格', resumePhase: 'action' }
    const controller = createOpponentController({ request: async () => { throw new Error('不应请求模型') } })
    try {
      assert.equal((await controller.step(state)).acted, true)
      assert.equal(state.players[1]!.hand.at(-1)?.uid, 99902)
      assert.equal(state.activeIndex, 0)
      assert.equal(state.phase, 'action')
    } finally { controller.dispose() }
  }
})
