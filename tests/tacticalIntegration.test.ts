import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createCoachServer } from '../server/index.ts'
import { RoomManager } from '../server/rooms/manager.ts'
import { runTacticalAgent, type TacticalAgentInput } from '../server/agent/harness.ts'
import { ModelError } from '../server/providers/chat.ts'
import { createGame, resolveMoveCard } from '../src/game/engine.ts'
import { createTacticalSnapshot, inspectTacticalAction, listTacticalActions, tacticalSnapshotKey } from '../src/game/tactical.ts'
import { createTacticalConfirmation, resolveTacticalConfirmation } from '../src/game/tacticalConfirmation.ts'
import { createTacticalSession, type TacticalRequestSession } from '../src/agent/tacticalSession.ts'
import type { GameState } from '../src/game/types.ts'
import type { TacticalRunResult } from '../src/agent/types.ts'
import type { RoomSession, RoomView } from '../src/network/types.ts'

// 隔离端口、内存房间与明确注入的模型；HTTP、工具、RAG和规则引擎真实执行，不请求云端或玩家数据库。
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

function localState(): GameState {
  const state = createGame({ mapId: 'tutorial', mechanisms: { airdrop: false, turnTimer: false }, players: [
    { name: '集成测试玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '集成测试对手', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ] })
  state.phase = 'action'
  state.players[0]!.hand = [{ uid: 97001, toolId: 'move', points: 3 }]
  state.players[1]!.cell = { x: 3, y: 4 }
  state.players[1]!.hand = [{ uid: 97002, toolId: 'teleport' }]
  return state
}
const input = (state = localState(), goal = '向右移动以接近终点'): TacticalAgentInput => ({
  snapshot: createTacticalSnapshot(state, 'human'), playerId: 'human', goal,
})

function scriptedAgent(dir: 'right' | 'up' = 'right'): typeof runTacticalAgent {
  return (task, options = {}) => {
    const action = listTacticalActions(task.snapshot as GameState, task.playerId).find(item => item.kind === 'move' && item.dir === dir)
    assert.ok(action, '测试前置局面必须存在指定的合法移动')
    let first = true
    return runTacticalAgent(task, { ...options, model: async messages => {
      let decision: unknown
      if (first) {
        first = false
        decision = { type: 'tool', name: 'list_actions', args: { offset: 0, limit: 20 } }
      } else {
        const previous = JSON.parse(messages.at(-1)!.content).tool_result
        assert.equal(previous.ok, true, '注入模型必须按真实工具结果继续，而非重复非法调用')
        if (previous.name === 'list_actions') {
          if (previous.result.actions.some((candidate: { actionId: string }) => candidate.actionId === action.actionId)) {
            decision = { type: 'tool', name: 'inspect_action', args: { actionId: action.actionId } }
          } else {
            // 房间可能真实掷出瞬移，完整候选会翻页，不能假设移动一定在第一页。
            assert.equal(previous.result.hasMore, true)
            decision = { type: 'tool', name: 'list_actions', args: { offset: previous.result.offset + 20, limit: 20 } }
          }
        } else if (previous.name === 'inspect_action') {
          decision = { type: 'tool', name: 'lookup_rules', args: { query: '移动牌' } }
        } else {
          assert.equal(previous.name, 'lookup_rules')
          decision = { type: 'final', actionId: action.actionId, reason: '按指定方向使用移动牌，仍需玩家确认。', sourceIds: ['move.basic'] }
        }
      }
      return { content: JSON.stringify(decision), model: 'injected-integration-model', usage: null }
    } })
  }
}

async function fixture(agent: typeof runTacticalAgent = scriptedAgent(), clock?: () => number) {
  const manager = new RoomManager({ tacticalRequest: agent, diceHoldMs: 0, now: clock })
  const server = createCoachServer({ tacticalAgent: agent, rooms: manager })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const unsubscribes: (() => void)[] = []
  async function post(path: string, value: unknown, session?: RoomSession, signal?: AbortSignal) {
    const response = await fetch(base + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    }, body: JSON.stringify(value), signal })
    return { status: response.status, data: await response.json() }
  }
  async function snapshot(session: RoomSession): Promise<RoomView> {
    const response = await fetch(`${base}/api/rooms/${session.roomId}`, { headers: { Authorization: `Bearer ${session.token}` } })
    assert.equal(response.status, 200)
    return response.json()
  }
  let serial = 0
  const command = (session: RoomSession, expectedRevision: number, command: unknown, requestId = `integration-${++serial}-command`) =>
    post(`/api/rooms/${session.roomId}/commands`, { expectedRevision, command, requestId }, session)
  async function room(turnTimer = false) {
    const created = await post('/api/rooms', { name: '测试房主', mapId: 'race1' })
    const host = created.data.session as RoomSession
    const joined = await post(`/api/rooms/${host.roomId}/join`, { name: '测试朋友' })
    const guest = joined.data.session as RoomSession
    const disconnectHost = manager.subscribe(host.roomId, host.token, () => {})
    unsubscribes.push(disconnectHost, manager.subscribe(guest.roomId, guest.token, () => {}))
    const config = await command(host, (await snapshot(host)).revision, { type: 'configure', airdrop: false, turnTimer })
    assert.equal(config.status, 200)
    const ready = await command(guest, config.data.snapshot.revision, { type: 'ready', ready: true })
    assert.equal(ready.status, 200)
    const start = await command(host, ready.data.snapshot.revision, { type: 'start' })
    assert.equal(start.status, 200)
    const roll = start.data.snapshot.game.players[0].hand.find((card: { toolId: string }) => card.toolId === 'roll')
    const rolled = await command(host, start.data.snapshot.revision, { type: 'card', uid: roll.uid })
    assert.equal(rolled.status, 200)
    assert.equal(rolled.data.snapshot.game.phase, 'action')
    return { host, guest, disconnectHost, view: rolled.data.snapshot as RoomView }
  }
  return { manager, post, snapshot, command, room,
    close: async () => {
      unsubscribes.forEach(unsubscribe => unsubscribe())
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

test('AI集成 I01：真实HTTP与工具闭环只产生建议，明确确认后执行且不能重复消费', async () => {
  const f = await fixture()
  try {
    const state = localState(), before = JSON.stringify(state)
    const response = await f.post('/api/agent/tactical', input(state))
    assert.equal(response.status, 200)
    const result = response.data as TacticalRunResult
    assert.equal(result.status, 'awaiting_confirmation')
    assert.equal(result.model, 'injected-integration-model')
    assert.ok(result.events.some(event => event.toolName === 'lookup_rules'))
    assert.deepEqual(result.proposal?.sourceIds, ['move.basic'])
    assert.equal(JSON.stringify(state), before)
    const confirmation = createTacticalConfirmation(state, 'human', result.proposal!.actionId, tacticalSnapshotKey(state), result.proposal!.expiresAt)!
    assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).ok, true)
    assert.deepEqual(state.players[0]!.cell, { x: 3, y: 6 })
    const applied = JSON.stringify(state)
    assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).ok, false)
    assert.equal(JSON.stringify(state), applied)
  } finally { await f.close() }
})

test('AI集成 I02：HTTP建议被拒绝后手牌和局面保留，拒绝不能再变为同意', async () => {
  const f = await fixture()
  try {
    const state = localState(), before = JSON.stringify(state)
    const result = (await f.post('/api/agent/tactical', input(state))).data as TacticalRunResult
    const confirmation = createTacticalConfirmation(state, 'human', result.proposal!.actionId, tacticalSnapshotKey(state), result.proposal!.expiresAt)!
    assert.equal(resolveTacticalConfirmation(confirmation, 'reject', state, 'human', true).status, 'rejected')
    assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).ok, false)
    assert.equal(JSON.stringify(state), before)
  } finally { await f.close() }
})

test('AI集成 I03：空目标、伪造局面、越权玩家和额外预算在HTTP层拒绝，模型零调用', async () => {
  let calls = 0
  const f = await fixture(async (task, options) => { calls++; return scriptedAgent()(task, options) })
  try {
    const valid = input()
    for (const invalid of [{ ...valid, goal: '' }, { ...valid, snapshot: {} }, { ...valid, playerId: 'ai-1' }, { ...valid, maxSteps: 1000 }]) {
      assert.equal((await f.post('/api/agent/tactical', invalid)).status, 400)
    }
    assert.equal(calls, 0)
    assert.equal((await f.post('/api/agent/tactical', valid)).status, 200)
    assert.equal(calls, 1)
  } finally { await f.close() }
})

test('AI集成 I04：模型不可用返回明确状态，仍可用真实规则手动移动', async () => {
  const f = await fixture((task, options) => runTacticalAgent(task, { ...options, model: async () => { throw new ModelError('NOT_CONFIGURED', 'private-config') } }))
  try {
    const state = localState(), before = JSON.stringify(state)
    const { status, data } = await f.post('/api/agent/tactical', input(state))
    assert.equal(status, 200)
    assert.equal(data.status, 'unavailable')
    assert.equal(data.proposal, undefined)
    assert.equal(JSON.stringify(data).includes('private-config'), false)
    assert.equal(JSON.stringify(state), before)
    const move = listTacticalActions(state, 'human').find(action => action.kind === 'move' && action.dir === 'right')!
    resolveMoveCard(state, 'right', undefined, move.uid)
    assert.deepEqual(state.players[0]!.cell, { x: 3, y: 6 })
    assert.equal(state.players[0]!.hand.some(card => card.uid === move.uid), false)
  } finally { await f.close() }
})

test('AI集成 I05：取消真实HTTP等待会向服务传递abort，即使注入工作迟到也不再交付', { timeout: 5000 }, async () => {
  const entered = deferred<AbortSignal>(), release = deferred<void>()
  const f = await fixture(async (task, options) => {
    entered.resolve(options!.signal!)
    await release.promise // 故意忽略signal以检查HTTP关闭和迟到结果的边界。
    return scriptedAgent()(task, options)
  })
  try {
    const controller = new AbortController()
    const pending = f.post('/api/agent/tactical', input(), undefined, controller.signal)
    const signal = await entered.promise
    const aborted = signal.aborted ? Promise.resolve() : once(signal, 'abort', { signal: AbortSignal.timeout(2000) })
    controller.abort()
    await assert.rejects(pending)
    await aborted
    assert.equal(signal.aborted, true)
  } finally { release.resolve(); await f.close() }
})

test('AI集成 I06：两个HTTP任务倒序返回时按会话隔离，A迟到不覆盖B', { timeout: 5000 }, async () => {
  const enteredA = deferred<void>(), enteredB = deferred<void>(), releaseA = deferred<void>(), releaseB = deferred<void>()
  const f = await fixture(async (task, options) => {
    const isA = task.goal.includes('向右')
    ;(isA ? enteredA : enteredB).resolve()
    await (isA ? releaseA : releaseB).promise
    return scriptedAgent(isA ? 'right' : 'up')(task, options)
  })
  const session = createTacticalSession()
  try {
    const state = localState(), key = tacticalSnapshotKey(state)
    const displayed: { goal: string; actionId: string; runId: string }[] = []
    const load = async (request: TacticalRequestSession) => {
      try {
        // 故意不传signal，模拟传输忽略取消，仍必须靠会话身份丢弃旧返回。
        const { data } = await f.post('/api/agent/tactical', input(state, request.goal))
        if (session.owns(request)) displayed.push({ goal: request.goal, actionId: data.proposal.actionId, runId: data.runId })
      } finally { session.finish(request) }
    }
    const a = session.begin('A：向右移动', key), pendingA = load(a)
    await enteredA.promise
    session.cancel()
    const b = session.begin('B：向上移动', key), pendingB = load(b)
    await enteredB.promise
    releaseB.resolve(); await pendingB
    releaseA.resolve(); await pendingA
    assert.equal(a.signal.aborted, true)
    assert.equal(displayed.length, 1)
    assert.equal(displayed[0]!.goal, 'B：向上移动')
    assert.match(displayed[0]!.actionId, /:up$/)
    assert.ok(displayed[0]!.runId)
  } finally { releaseA.resolve(); releaseB.resolve(); session.cancel(); await f.close() }
})

test('AI集成 I07：HTTP分析后手动改变局面，旧建议确认被拒且没有额外修改', async () => {
  const f = await fixture()
  try {
    const state = localState()
    const { data } = await f.post('/api/agent/tactical', input(state))
    const confirmation = createTacticalConfirmation(state, 'human', data.proposal.actionId, tacticalSnapshotKey(state), data.proposal.expiresAt)!
    resolveMoveCard(state, 'right', undefined, state.players[0]!.hand[0]!.uid)
    const changed = JSON.stringify(state)
    assert.equal(resolveTacticalConfirmation(confirmation, 'accept', state, 'human', true).status, 'stale')
    assert.equal(JSON.stringify(state), changed)
  } finally { await f.close() }
})

test('AI集成 I08：真实房间建议到权威命令闭环，重复请求ID只消费一次并保护私有手牌', async () => {
  let visibleOnly = false
  const f = await fixture((task, options) => {
    const state = task.snapshot as GameState
    visibleOnly = state.players.every(player => player.id === task.playerId || player.hand.length === 0)
    return scriptedAgent()(task, options)
  })
  try {
    const { host, guest, view } = await f.room()
    const result = await f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动' }, host)
    assert.equal(result.status, 200)
    assert.equal(result.data.status, 'awaiting_confirmation')
    assert.equal(visibleOnly, true)
    assert.equal((await f.snapshot(host)).revision, view.revision, '分析不产生房间状态修改')
    const preview = inspectTacticalAction(view.game!, view.game!.players[0]!.id, result.data.proposal.actionId)!
    const command = { type: 'tactical', actionId: result.data.proposal.actionId, runId: result.data.runId }
    const first = await f.command(host, view.revision, command, 'confirmed-tactic-only-once')
    assert.equal(first.status, 200)
    assert.deepEqual(first.data.snapshot.game.players[0].cell, preview.to)
    const repeated = await f.command(host, view.revision, command, 'confirmed-tactic-only-once')
    assert.equal(repeated.status, 200)
    assert.equal(repeated.data.snapshot.revision, first.data.snapshot.revision)
    assert.deepEqual(repeated.data.snapshot.game, first.data.snapshot.game)
    const guestView = await f.snapshot(guest)
    assert.deepEqual(guestView.game!.players[0]!.cell, preview.to)
    assert.deepEqual(guestView.game!.players[0]!.hand, [])
  } finally { await f.close() }
})

test('AI集成 I09：房间局面更新后提交旧版本建议，HTTP返回409且不再次出牌', async () => {
  const f = await fixture()
  try {
    const { host, view } = await f.room()
    const suggestion = await f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动' }, host)
    assert.equal(suggestion.status, 200)
    assert.equal(suggestion.data.status, 'awaiting_confirmation', suggestion.data.reason)
    const move = view.game!.players[0]!.hand.find(card => card.toolId === 'move')!
    const changed = await f.command(host, view.revision, { type: 'card', uid: move.uid, dir: 'right' })
    assert.equal(changed.status, 200)
    const stale = await f.command(host, view.revision, { type: 'tactical', actionId: suggestion.data.proposal.actionId, runId: suggestion.data.runId })
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, 'STALE_STATE')
    assert.deepEqual((await f.snapshot(host)).game, changed.data.snapshot.game)
  } finally { await f.close() }
})

test('AI集成 I10：房间等待分析期间手动出牌，迟到分析按版本拒绝且不自动执行', { timeout: 5000 }, async () => {
  const entered = deferred<AbortSignal>(), release = deferred<void>()
  let calls = 0
  const f = await fixture((task, options) => {
    if (++calls > 1) return scriptedAgent()(task, options)
    return runTacticalAgent(task, { ...options, model: async (_messages, _config, signal) => {
      entered.resolve(signal)
      await release.promise // 故意等到旧HTTP请求结束后才返回。
      return { content: '{"type":"tool","name":"observe_board","args":{}}', model: 'late-test', usage: null }
    } })
  })
  let pending: ReturnType<typeof f.post> | undefined
  try {
    const { host, guest, view } = await f.room()
    pending = f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动' }, host)
    const signal = await entered.promise
    const off = f.manager.subscribe(guest.roomId, guest.token, () => {})
    off()
    assert.equal(signal.aborted, false, '同版本的成员在线广播不应取消分析')
    const move = view.game!.players[0]!.hand.find(card => card.toolId === 'move')!
    const changed = await f.command(host, view.revision, { type: 'card', uid: move.uid, dir: 'right' })
    assert.equal(changed.status, 200)
    assert.equal(signal.aborted, true, '房间版本变化应立即取消模型调用')
    const late = await pending
    assert.equal(late.status, 409)
    assert.equal(late.data.code, 'STALE_STATE')
    assert.equal(late.data.proposal, undefined)
    release.resolve()
    const observed = await f.snapshot(guest)
    assert.deepEqual(observed.game!.players[0].cell, changed.data.snapshot.game.players[0].cell)
    assert.deepEqual(observed.game!.players[0].hand, [])
    assert.deepEqual((await f.snapshot(host)).game, changed.data.snapshot.game)
    const fresh = await f.room()
    assert.equal((await f.post(`/api/rooms/${fresh.host.roomId}/suggest`, { goal: '向右移动' }, fresh.host)).status, 200)
  } finally { release.resolve(); await pending?.catch(() => {}); await f.close() }
})

test('AI集成 I11：联机越权分析和客户端注入棋盘被拒，合法身份仍能分析', async () => {
  let calls = 0
  const f = await fixture((task, options) => { calls++; return scriptedAgent()(task, options) })
  try {
    const { host, guest } = await f.room()
    assert.equal((await f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动' }, guest)).status, 400)
    assert.equal((await f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动', snapshot: input().snapshot }, host)).status, 400)
    assert.equal(calls, 0)
    assert.equal((await f.post(`/api/rooms/${host.roomId}/suggest`, { goal: '向右移动' }, host)).status, 200)
    assert.equal(calls, 1)
  } finally { await f.close() }
})

test('AI集成 I12：超时和离开立即取消旧分析，另一房间独立且迟到回应无建议', { timeout: 6000 }, async () => {
  let now = 1000
  const firstEntered = deferred<AbortSignal>(), secondEntered = deferred<AbortSignal>(), release = deferred<void>()
  let calls = 0
  const f = await fixture((task, options) => runTacticalAgent(task, { ...options, model: async (_messages, _config, signal) => {
    if (task.goal === '按新回合指定方向移动') {
      return { content: '{"type":"stop","status":"needs_input","missing":"move_direction"}', model: 'new-turn-test', usage: null }
    }
    (++calls === 1 ? firstEntered : secondEntered).resolve(signal)
    await release.promise
    return { content: '{"type":"stop","status":"unsupported","reason":"测试迟到回应。"}', model: 'late-test', usage: null }
  } }), () => now)
  const pending: Array<ReturnType<typeof f.post>> = []
  try {
    const first = await f.room(true)
    const second = await f.room()
    pending.push(f.post(`/api/rooms/${first.host.roomId}/suggest`, { goal: '第一房间向右移动' }, first.host))
    const firstSignal = await firstEntered.promise
    pending.push(f.post(`/api/rooms/${second.host.roomId}/suggest`, { goal: '第二房间向右移动' }, second.host))
    const secondSignal = await secondEntered.promise

    now = first.view.deadlineAt!
    await assert.rejects(f.manager.suggest(first.host.roomId, first.host.token, '过期时发起分析', new AbortController().signal), { code: 'TURN_EXPIRED' })
    assert.equal(calls, 2, '已到截止时刻的任务不再启动模型')
    await f.manager.tick()
    assert.equal(firstSignal.aborted, true)
    assert.equal(secondSignal.aborted, false)
    const expired = await pending[0]
    assert.equal(expired.status, 409)
    assert.equal(expired.data.code, 'STALE_STATE')
    assert.equal(expired.data.proposal, undefined)
    const next = await f.snapshot(first.guest)
    assert.equal(next.game!.turnNumber, first.view.game!.turnNumber + 1)
    assert.equal(next.game!.activeIndex, 1)
    assert.deepEqual(next.game!.players[0].hand, [])
    const roll = next.game!.players[1].hand.find(card => card.toolId === 'roll')!
    const rolled = await f.command(first.guest, next.revision, { type: 'card', uid: roll.uid })
    assert.equal(rolled.status, 200)
    const newRun = await f.post(`/api/rooms/${first.guest.roomId}/suggest`, { goal: '按新回合指定方向移动' }, first.guest)
    assert.equal(newRun.status, 200, '过期分析已释放名额，第二个房间等待时仍能开始新分析')
    assert.equal(newRun.data.status, 'needs_input')
    assert.equal(secondSignal.aborted, false)

    const left = await f.command(second.host, second.view.revision, { type: 'leave' })
    assert.equal(left.status, 200)
    assert.equal(secondSignal.aborted, true)
    const departed = await pending[1]
    assert.equal(departed.status, 409)
    assert.equal(departed.data.code, 'STALE_STATE')
    assert.equal(departed.data.proposal, undefined)
    const observer = await f.snapshot(second.guest)
    assert.equal(observer.hostId, observer.selfId)
  } finally {
    release.resolve()
    await Promise.allSettled(pending)
    await f.close()
  }
})

test('S21 非当前席位不占配额，单房间15次后其他房间仍能分析，全服30次停止', async () => {
  let calls = 0
  const f = await fixture(async () => {
    calls++
    return { runId: 'quota-' + calls, status: 'no_actions', reason: '合成分析', model: 'mock',
      sources: [], events: [], steps: 1, elapsedMs: 0, usage: null }
  })
  try {
    const { host, guest, view } = await f.room()
    const second = await f.room()
    const third = await f.room()
    const suggest = (who: RoomSession) => f.post('/api/rooms/' + who.roomId + '/suggest', { goal: '接近终点' }, who)
    assert.equal((await suggest(guest)).status, 400)
    assert.equal(calls, 0)
    for (let i = 1; i <= 15; i++) assert.equal((await suggest(host)).status, 200, '合法请求 ' + i)
    const stopped = await suggest(host)
    assert.equal(stopped.status, 429)
    assert.equal(stopped.data.code, 'RATE_LIMIT')
    assert.match(stopped.data.error, /稍后重试/)
    assert.equal(calls, 15)
    for (let i = 1; i <= 15; i++) assert.equal((await suggest(second.host)).status, 200)
    assert.equal((await suggest(third.host)).status, 429)
    assert.equal(calls, 30)
    assert.deepEqual((await f.snapshot(host)).game, view.game)
  } finally { await f.close() }
})

test('S20 本地确认时限损坏后拒绝执行，手牌和棋盘不变', () => {
  const state = localState(), before = JSON.stringify(state)
  const create = (expiry: number) => createTacticalConfirmation(state, 'human', 'move:97001:right', tacticalSnapshotKey(state), expiry, 1000)
  for (const expiry of [NaN, Infinity, 1000.5]) assert.equal(create(expiry), null)
  const proposal = create(4000)!
  proposal.expiresAt = NaN
  const result = resolveTacticalConfirmation(proposal, 'accept', state, 'human', true, 2000)
  assert.equal(result.status, 'expired')
  assert.match(result.message, /过期/)
  assert.equal(JSON.stringify(state), before)
})

test('S19 建议有效期异常不登记，超长有效期按服务端和回合剩余时间截断', async () => {
  let now = Date.now(), expiry = NaN
  let rejected: unknown
  const f = await fixture(async (task, options) => {
    const result = await scriptedAgent()(task, options)
    assert.ok(result.proposal)
    result.proposal.expiresAt = expiry
    rejected = { type: 'tactical', runId: result.runId, actionId: result.proposal.actionId }
    return result
  }, () => now)
  try {
    const { host, view } = await f.room(true)
    const suggest = () => f.post('/api/rooms/' + host.roomId + '/suggest', { goal: '靠近终点' }, host)
    for (expiry of [NaN, Infinity, now, now + 0.5]) {
      const invalid = await suggest()
      assert.equal(invalid.status, 409)
      assert.equal(invalid.data.code, 'STALE_STATE')
      assert.equal((await f.command(host, view.revision, rejected)).status, 409)
      assert.deepEqual((await f.snapshot(host)).game, view.game)
    }
    expiry = now + 600_000
    const first = await suggest()
    assert.equal(first.data.proposal.expiresAt, Math.min(now + 60_000, view.deadlineAt!))
    now = view.deadlineAt! - 10_000
    const last = await suggest()
    assert.equal(last.data.proposal.expiresAt, view.deadlineAt)
    assert.equal((await f.command(host, view.revision, rejected)).status, 200)
  } finally { await f.close() }
})

test('联机战术确认绑定任务、席位、行动和有效期，过期后重新分析可执行', async () => {
  let now = Date.now()
  const f = await fixture(async (task, options) => {
    const result = await scriptedAgent()(task, options)
    if (result.proposal) result.proposal.expiresAt = now + 60_000
    return result
  }, () => now)
  try {
    const { host, guest, view } = await f.room()
    const suggest = async () => {
      const reply = await f.post('/api/rooms/' + host.roomId + '/suggest', { goal: '向右移动' }, host)
      assert.equal(reply.data.status, 'awaiting_confirmation')
      return reply.data
    }
    const result = await suggest()
    const actionId = result.proposal.actionId
    const command = { type: 'tactical', actionId, runId: result.runId }
    assert.equal((await f.command(host, view.revision, { type: 'tactical', actionId })).status, 400)
    assert.equal((await f.command(host, view.revision, { ...command, runId: 'unknown-run' })).status, 409)
    assert.equal((await f.command(guest, view.revision, command)).status, 409)
    assert.equal((await f.command(host, view.revision, { ...command, actionId: 'other' })).status, 409)
    now = result.proposal.expiresAt
    assert.equal((await f.command(host, view.revision, command)).status, 409)
    assert.deepEqual((await f.snapshot(host)).game, view.game)
    const fresh = await suggest()
    assert.notEqual(fresh.runId, result.runId)
    assert.equal((await f.command(host, view.revision, command)).status, 409)
    assert.equal((await f.command(host, view.revision, { ...command, runId: fresh.runId })).status, 200)
  } finally { await f.close() }
})

test('最后一个连接断开才撤销该席位的建议，同版本重连也不能复用', async () => {
  const f = await fixture()
  try {
    for (const reconnect of [false, true]) {
      const { host, view, disconnectHost } = await f.room()
      let closeTab = f.manager.subscribe(host.roomId, host.token, () => {})
      try {
        const { data } = await f.post('/api/rooms/' + host.roomId + '/suggest', { goal: '向右移动' }, host)
        assert.equal(data.status, 'awaiting_confirmation')
        disconnectHost()
        if (reconnect) {
          closeTab()
          closeTab = f.manager.subscribe(host.roomId, host.token, () => {})
        }
        assert.equal((await f.snapshot(host)).revision, view.revision)
        const reply = await f.command(host, view.revision, { type: 'tactical', runId: data.runId, actionId: data.proposal.actionId })
        assert.equal(reply.status, reconnect ? 409 : 200)
        if (reconnect) assert.deepEqual((await f.snapshot(host)).game, view.game)
      } finally { closeTab() }
    }
  } finally { await f.close() }
})

test('同席位两份相同行动建议独立撤销，跨席位和重复撤销不改变局面', async () => {
  const f = await fixture()
  try {
    const { host, guest, view } = await f.room()
    const path = '/api/rooms/' + host.roomId
    const suggest = async () => {
      const { data } = await f.post(path + '/suggest', { goal: '向右移动' }, host)
      assert.equal(data.status, 'awaiting_confirmation')
      return { type: 'tactical', actionId: data.proposal.actionId, runId: data.runId }
    }
    const first = await suggest(), second = await suggest()
    assert.equal(first.actionId, second.actionId)
    assert.notEqual(first.runId, second.runId)
    const discard = (runId: string, who = host) => f.post(path + '/discard-suggestion', { runId }, who)
    assert.equal((await discard('')).status, 400)
    assert.equal((await discard(second.runId, guest)).status, 200)
    assert.equal((await discard(first.runId)).status, 200)
    assert.equal((await discard(first.runId)).status, 200)
    assert.equal((await f.command(host, view.revision, first)).status, 409)
    const unchanged = await f.snapshot(host)
    assert.equal(unchanged.revision, view.revision)
    assert.deepEqual(unchanged.game, view.game)
    const done = await f.command(host, view.revision, second, 'discard-race-confirm')
    assert.equal(done.status, 200)
    assert.equal((await discard(second.runId)).status, 200)
    const retry = await f.command(host, view.revision, second, 'discard-race-confirm')
    assert.equal(retry.status, 200)
    assert.deepEqual(retry.data.snapshot.game, done.data.snapshot.game)
  } finally { await f.close() }
})
