import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGame, playDirectionTool, resolveMoveCard, chooseReward, timeoutTurn, restoreGame,
  activePlayer, decisionPlayer, beginTurn, nextTurn, playEndCard, withGameRandom } from '../src/game/engine.ts'
import { aiStep } from '../src/game/ai.ts'
import { saveMatch, loadMatch, validateGameSnapshot } from '../src/storage/savedMatch.ts'
import type { GameConfig } from '../src/game/types.ts'

const config: GameConfig = {
  mapId: 'race1', mechanisms: { airdrop: false, turnTimer: true },
  players: [
    { name: '奖励测试玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '奖励测试机器人', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ],
}
function hookReward(aiActor = false) {
  const state = createGame(config)
  state.activeIndex = aiActor ? 1 : 0
  const actor = state.players[state.activeIndex]!, target = state.players[1 - state.activeIndex]!
  actor.cell = { x: 0, y: 4 }
  actor.hand = [{ uid: 99001, toolId: 'hook', length: 4 }]
  target.cell = { x: 2, y: 4 }
  target.hand = []
  state.phase = aiActor ? 'turnEnd' : 'action'
  playDirectionTool(state, 99001, 'right')
  assert.equal(state.pendingReward?.playerId, target.id)
  assert.deepEqual(target.cell, { x: 1, y: 4 })
  return state
}

test('钩锁把非当前AI拉上幸运格后，由奖励AI选牌并恢复原玩家行动', () => {
  const state = hookReward(), turn = state.turnNumber, actorHand = JSON.stringify(state.players[0].hand)
  const options = state.pendingReward!.options.map(card => card.uid)
  assert.equal(aiStep(state), true, '当前玩家是真人时，奖励AI仍须能够领取自己的奖励')
  assert.equal(state.pendingReward, undefined)
  assert.equal(state.phase, 'action')
  assert.equal(state.activeIndex, 0)
  assert.equal(state.turnNumber, turn)
  assert.equal(JSON.stringify(state.players[0].hand), actorHand)
  assert.equal(state.players[1].hand.filter(card => options.includes(card.uid)).length, 1)
})

test('AI结束阶段触发真人奖励时等待本人，领取后仍回原AI结束阶段', () => {
  const state = hookReward(true), before = JSON.stringify(state)
  assert.equal(aiStep(state), false, 'AI不能替非活动真人挑奖励')
  assert.equal(JSON.stringify(state), before)
  const selected = state.pendingReward!.options[2]!
  chooseReward(state, 2)
  assert.equal(state.phase, 'turnEnd')
  assert.equal(state.activeIndex, 1)
  assert.equal(state.players[0].hand.some(card => card.uid === selected.uid), true)
  assert.equal(state.players[1].hand.some(card => card.uid === selected.uid), false)
})

test('一次移动经过两只骰子猪并停幸运格时，三份奖励依次领取不覆盖', () => {
  const state = createGame(config)
  state.phase = 'action'
  state.players[0].hand = [{ uid: 99002, toolId: 'move', points: 3 }]
  state.players[1].cell = { x: 5, y: 5 }
  // 同一路线上依次经过(0,3)、(0,2)，最终停在(0,1)幸运格。
  state.players[0].cell = { x: 0, y: 4 }
  state.pigs = [{ id: 88001, cell: { x: 0, y: 3 } }, { id: 88002, cell: { x: 0, y: 2 } }]
  state.tiles[1]![0]!.kind = 'lucky'
  resolveMoveCard(state, 'up')
  const selected: number[] = []
  while (state.pendingReward && selected.length < 5) {
    selected.push(state.pendingReward.options[0]!.uid)
    chooseReward(state, 0)
  }
  assert.equal(selected.length, 3, '同一动作的后续奖励不能覆盖先前选择')
  assert.equal(new Set(selected).size, 3)
  assert.equal(state.players[0].hand.filter(card => selected.includes(card.uid)).length, 3)
  assert.equal(state.phase, 'action')
})

test('奖励超时只领取一份，不替原回合玩家投骰或结束回合', () => {
  const state = hookReward(true), turn = state.turnNumber
  timeoutTurn(state)
  assert.equal(state.pendingReward, undefined)
  assert.equal(state.phase, 'turnEnd')
  assert.equal(state.activeIndex, 1)
  assert.equal(state.turnNumber, turn)
})

test('经过骰子猪后到终点时清除未领取奖励，结算后不能再领牌', () => {
  const state = createGame(config)
  state.phase = 'action'
  state.players[0].cell = { x: 8, y: 1 }
  state.players[1].cell = { x: 0, y: 9 }
  state.players[0].hand = [{ uid: 99003, toolId: 'move', points: 1 }]
  state.pigs = [{ id: 88003, cell: { x: 8, y: 0 } }]
  resolveMoveCard(state, 'up')
  assert.equal(state.finished, true)
  assert.equal(state.pendingReward, undefined)
  const before = JSON.stringify(state)
  chooseReward(state, 0)
  assert.equal(JSON.stringify(state), before)
})

test('非当前玩家奖励可以保存恢复，并验证主人和恢复阶段', () => {
  const state = hookReward(), values = new Map<string, string>()
  const getStore = () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } })
  const saved = saveMatch({ state, config, roomCode: 'REWARD', tutorialStep: -1, timeLeft: 37 }, getStore)
  assert.equal(saved.warning, '')
  const restored = restoreGame(loadMatch(getStore).match!.state)
  assert.equal(restored.pendingReward?.playerId, 'ai-1')
  assert.equal(aiStep(restored), true)
  assert.equal(restored.phase, 'action')
  for (const value of ['unknown-owner', 'human']) {
    const broken = JSON.parse(JSON.stringify(state))
    if (value === 'unknown-owner') broken.pendingReward.playerId = value
    else broken.pendingReward.resumePhase = 'finished'
    assert.throws(() => validateGameSnapshot(config, broken))
  }
})

test('队列从AI奖励交接给真人再交回AI，最后恢复原阶段和回合主人', () => {
  const state = hookReward(), beforeActor = activePlayer(state)
  state.pendingReward!.resumePhase = 'turnEnd'
  state.rewardQueue = [
    { playerId: 'human', options: [{ uid: 99004, toolId: 'blink' }], reason: '连续奖励第二份' },
    { playerId: 'ai-1', options: [{ uid: 99005, toolId: 'teleport' }], reason: '连续奖励第三份' },
  ]
  assert.equal(decisionPlayer(state).id, 'ai-1')
  assert.equal(aiStep(state), true)
  assert.equal(decisionPlayer(state).id, 'human')
  assert.equal(state.pendingReward?.resumePhase, 'turnEnd')
  const waiting = JSON.stringify(state)
  assert.equal(aiStep(state), false)
  assert.equal(JSON.stringify(state), waiting)
  chooseReward(state, 0, 99004)
  assert.equal(decisionPlayer(state).id, 'ai-1')
  assert.equal(aiStep(state), true)
  assert.equal(state.pendingReward, undefined)
  assert.equal(state.rewardQueue, undefined)
  assert.equal(state.phase, 'turnEnd')
  assert.equal(activePlayer(state), beforeActor)
  assert.equal(decisionPlayer(state), beforeActor)
  assert.equal(state.players[0].hand.some(card => card.uid === 99004), true)
  assert.equal(state.players[1].hand.some(card => card.uid === 99005), true)
})

test('旧奖励按钮的UID不能误领下一份，待领奖时不能直接推进回合', () => {
  const state = hookReward(), firstUid = state.pendingReward!.options[0]!.uid
  state.rewardQueue = [{ playerId: 'ai-1', options: [{ uid: 99006, toolId: 'sprint' }], reason: '下一份' }]
  const waiting = JSON.stringify(state)
  beginTurn(state); nextTurn(state); playEndCard(state)
  assert.equal(JSON.stringify(state), waiting)
  chooseReward(state, 0, firstUid)
  const next = JSON.stringify(state)
  chooseReward(state, 0, firstUid)
  assert.equal(JSON.stringify(state), next)
  chooseReward(state, 0, 99006)
  assert.equal(state.pendingReward, undefined)
})

test('奖励队列完整保存恢复、逐项校验，并为未来奖励牌预留编号', () => {
  const state = hookReward(), values = new Map<string, string>()
  state.pendingReward!.resumePhase = 'turnStart'
  state.rewardQueue = [{ playerId: 'human', options: [{ uid: 2000000, toolId: 'blink' }], reason: '队列奖励' }]
  const getStore = () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } })
  assert.equal(saveMatch({ state, config, roomCode: 'REWARD', tutorialStep: -1, timeLeft: 37 }, getStore).warning, '')
  const restored = restoreGame(loadMatch(getStore).match!.state)
  assert.deepEqual(restored.rewardQueue, state.rewardQueue)
  aiStep(restored)
  chooseReward(restored, 0, 2000000)
  assert.equal(restored.phase, 'turnStart')
  beginTurn(restored)
  assert.ok(restored.players[0].hand.filter(card => card.system).every(card => card.uid > 2000000))
  assert.equal(state.rewardQueue.length, 1, '恢复与操作不修改输入存档')
  const invalid = [
    (s: any) => { s.rewardQueue[0].playerId = 'nobody' },
    (s: any) => { s.rewardQueue[0].options = [] },
    (s: any) => { s.rewardQueue[0].options[0].uid = s.pendingReward.options[0].uid },
    (s: any) => { s.rewardQueue[0].options[0].toolId = 'nonexistent-tool' },
    (s: any) => { delete s.pendingReward; s.phase = 'action' },
  ]
  for (const alter of invalid) {
    const broken = JSON.parse(JSON.stringify(state)); alter(broken)
    assert.throws(() => validateGameSnapshot(config, broken))
  }
})

test('旧存档无resumePhase仍恢复行动阶段，旧finished残留奖励不能再领', () => {
  const state = hookReward()
  delete state.pendingReward!.resumePhase
  chooseReward(state, 0)
  assert.equal(state.phase, 'action')
  const finished = hookReward()
  finished.phase = 'finished'; finished.finished = true; finished.players[0].finishedTurn = finished.turnNumber
  const restored = restoreGame(finished)
  assert.equal(restored.pendingReward, undefined)
  assert.equal(restored.rewardQueue, undefined)
  const before = JSON.stringify(restored)
  chooseReward(restored, 0)
  assert.equal(JSON.stringify(restored), before)
})

test('公开领奖日志不泄露新私有牌名，只有奖励主人获得选中的牌', () => {
  const state = hookReward(), selected = { ...state.pendingReward!.options[0]! }
  chooseReward(state, 0, selected.uid)
  assert.equal(state.logs[0]!.text, '奖励测试机器人 领取了一件奖励。')
  assert.equal(state.players[0].hand.some(card => card.uid === selected.uid), false)
  assert.deepEqual(state.players[1].hand.find(card => card.uid === selected.uid), selected)
})

test('原卡死种子69的四AI真实对局经过非当前奖励后仍可完赛', () => {
  // 旧实现race3在第39步卡于active=ai-3、rewardOwner=ai-1；固定随机流复现该路径。
  let randomValue = 69
  const random = () => ((randomValue = (Math.imul(randomValue, 1664525) + 1013904223) >>> 0) / 4294967296)
  withGameRandom(random, () => {
    const state = createGame({ mapId: 'race3', mechanisms: { airdrop: true, turnTimer: false },
      players: ['russell', 'goose', 'lanpen', 'blaze'].map((characterId, index) => ({
        name: `机器人${index}`, isAI: true, characterId, pieceColor: '#f2a75c', isHost: index === 0,
      })),
    })
    let interruptedOtherPlayer = false
    for (let step = 0; step < 500 && !state.finished; step++) {
      if (state.pendingReward && state.pendingReward.playerId !== activePlayer(state).id) interruptedOtherPlayer = true
      assert.equal(aiStep(state, random), true, `第${step}步不应卡住，当前阶段${state.phase}`)
    }
    assert.equal(interruptedOtherPlayer, true, '固定样例必须实际覆盖非当前玩家奖励')
    assert.equal(state.finished, true)
  })
})
