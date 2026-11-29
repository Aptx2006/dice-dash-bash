import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGame, chooseReward, timeoutTurn } from '../src/game/engine.ts'
import { createLocalTurnClock, isLocalClockSnapshot } from '../src/game/turnClock.ts'
import { loadMatch, saveMatch } from '../src/storage/savedMatch.ts'

function fixture() {
  const config = { mapId: 'race1', players: [
    { name: '本地玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '对手', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: true } }
  const state = createGame(config); state.phase = 'action'
  return { state, config }
}

test('奖励独立30秒且冻结原回合时间，领奖后继续原剩余而非重置75秒', () => {
  const { state } = fixture(), clock = createLocalTurnClock(state, 42)
  assert.equal(clock.tick(state).seconds, 41)
  state.pendingReward = { playerId: 'human', options: [{ uid: 99001, toolId: 'punch' }], reason: '测试', resumePhase: 'turnEnd' }
  state.phase = 'reward'
  assert.equal(clock.sync(state).seconds, 30)
  assert.equal(clock.tick(state).seconds, 29)
  assert.equal(clock.snapshot().turnSeconds, 41)
  chooseReward(state, 0)
  assert.equal(state.phase, 'turnEnd')
  assert.equal(clock.sync(state).seconds, 41)
  assert.equal(clock.tick(state).seconds, 40)
})

test('机器人回合中的真人奖励也计时，到期只领奖不跳过原机器人回合', () => {
  const { state } = fixture(); state.activeIndex = 1; state.turnNumber = 2
  state.pendingReward = { playerId: 'human', options: [{ uid: 99001, toolId: 'punch' }], reason: '被推到奖励格', resumePhase: 'action' }; state.phase = 'reward'
  const clock = createLocalTurnClock(state, 75)
  for (let i = 0; i < 30; i++) clock.tick(state)
  assert.equal(clock.sync(state).expired, true)
  timeoutTurn(state)
  assert.equal(state.activeIndex, 1); assert.equal(state.turnNumber, 2); assert.equal(state.phase, 'action')
  assert.equal(clock.sync(state).seconds, 75)
})

test('同主人连续奖励分别有预算，原回合始终不被奖励消耗或重置', () => {
  const { state } = fixture(), clock = createLocalTurnClock(state, 28)
  state.pendingReward = { playerId: 'human', options: [{ uid: 99001, toolId: 'punch' }], reason: '第一份', resumePhase: 'action' }
  state.rewardQueue = [{ playerId: 'human', options: [{ uid: 99002, toolId: 'blink' }], reason: '第二份' }]; state.phase = 'reward'
  clock.tick(state); assert.equal(clock.sync(state).seconds, 29)
  chooseReward(state, 0, 99001)
  assert.equal(clock.sync(state).seconds, 30)
  chooseReward(state, 0, 99002)
  assert.equal(clock.sync(state).seconds, 28)
})

test('奖励暂停信息可保存并恢复，离线不扣时，旧回合或异常字段不可冒充当前计时', () => {
  const { state, config } = fixture(), clock = createLocalTurnClock(state, 47)
  state.pendingReward = { playerId: 'human', options: [{ uid: 99001, toolId: 'punch' }], reason: '测试', resumePhase: 'action' }; state.phase = 'reward'
  clock.tick(state); clock.tick(state)
  const snapshot = clock.snapshot()
  assert.equal(snapshot.turnSeconds, 47); assert.equal(snapshot.rewardSeconds, 28)
  assert.equal(isLocalClockSnapshot(snapshot, state), true)
  let raw: string | null = null
  const store = () => ({ getItem: () => raw, setItem: (_: string, value: string) => { raw = value } })
  const result = saveMatch({ config, state, clock: snapshot, roomCode: 'LOCAL', tutorialStep: -1, timeLeft: 28 }, store)
  assert.equal(result.warning, '')
  const restored = loadMatch(store).match!
  const again = createLocalTurnClock(restored.state, restored.timeLeft, restored.clock)
  assert.deepEqual(again.snapshot(), snapshot)
  chooseReward(restored.state, 0)
  assert.equal(again.sync(restored.state).seconds, 47)
  assert.equal(isLocalClockSnapshot({ ...snapshot, turnNumber: 999 }, state), false)
  assert.equal(isLocalClockSnapshot({ ...snapshot, rewardSeconds: 31 }, state), false)
  assert.equal(isLocalClockSnapshot({ ...snapshot, rewardUid: 99999 }, state), false)
})

test('动画、机器人选择和关闭计时的对局不扣秒，换回合才取得75秒预算', () => {
  const { state } = fixture(), clock = createLocalTurnClock(state, 42)
  assert.equal(clock.tick(state, true).seconds, 42)
  state.pendingReward = { playerId: 'ai-1', options: [{ uid: 99001, toolId: 'punch' }], reason: 'AI奖励' }; state.phase = 'reward'
  assert.equal(clock.tick(state).seconds, 30)
  delete state.pendingReward; state.phase = 'action'; state.mechanisms.turnTimer = false
  assert.equal(clock.tick(state).seconds, 42)
  state.activeIndex = 1; state.turnNumber++
  assert.equal(clock.sync(state).seconds, 75)
})

test('联机观察者的隐藏奖励选项不会使界面初始化崩溃，也不能伪装成本地有效存档', () => {
  const { state } = fixture()
  state.pendingReward = { playerId: 'ai-1', options: [], reason: '他人的奖励' }; state.phase = 'reward'
  const clock = createLocalTurnClock(state)
  assert.equal(clock.sync(state).kind, 'reward')
  assert.equal(isLocalClockSnapshot(clock.snapshot(), state), false)
})
