import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { RoomManager } from '../server/rooms/manager.ts'
import { readRoomCheckpoint, type RoomCheckpoint } from '../server/rooms/checkpoint.ts'
import { type RoomStore, SqliteRoomStore } from '../server/rooms/store.ts'
import { createRoomHandler } from '../server/rooms/http.ts'
import { RoomError } from '../server/rooms/commands.ts'
import type { RoomCommand, RoomSession, RoomView } from '../src/network/types.ts'
import { createRoomApi, readRoomView } from '../src/network/client.ts'

// 隔离的合成权威房间，经完整存档校验后恢复；不接触玩家数据库或模型服务。
class MemoryStore implements RoomStore {
  records = new Map<string, RoomCheckpoint>()
  readAll() { return structuredClone([...this.records.values()]) }
  put(value: RoomCheckpoint) { this.records.set(value.id, structuredClone(value)) }
  remove(id: string) { this.records.delete(id) }
  close() {}
}
let serial = 0
function command(manager: RoomManager, who: RoomSession, action: RoomCommand, requestId = `reward-command-${++serial}`, revision?: number) {
  return manager.command(who.roomId, who.token, { requestId, expectedRevision: revision ?? manager.snapshot(who.roomId, who.token).revision, command: action })!
}
function fixture(options: { wallet?: boolean; brake?: boolean; aiGuest?: boolean; timer?: boolean; pending?: boolean; queued?: boolean; disconnectGraceMs?: number } = {}) {
  const time = { now: 1000 }, store = new MemoryStore()
  let manager = new RoomManager({ store, now: () => time.now })
  const host = manager.create({ name: '出牌方', mapId: 'race1' }).session
  let guest: RoomSession | undefined
  manager.subscribe(host.roomId, host.token, () => {})
  if (options.brake) command(manager, host, { type: 'character', characterId: 'russell' })
  command(manager, host, { type: 'configure', turnTimer: options.timer ?? true, airdrop: false })
  if (options.aiGuest) command(manager, host, { type: 'add_ai' })
  else {
    guest = manager.join(host.roomId, { name: '领奖方' }).session
    manager.subscribe(guest.roomId, guest.token, () => {})
    command(manager, guest, { type: 'ready', ready: true })
  }
  command(manager, host, { type: 'start' })
  manager.close()
  const checkpoint = store.records.get(host.roomId)!, game = checkpoint.game!
  game.phase = 'action'
  game.players[0].cell = { x: 0, y: 4 }
  game.players[0].hand = [{ uid: 991001, toolId: 'hook', length: 4 }, { uid: 991002, toolId: 'move', points: 3 }, { uid: 991003, toolId: 'end', system: true }]
  game.players[1].cell = { x: 2, y: 4 }
  game.players[1].hand = []
  game.dice = { move: 3, toolName: '钩锁' }
  game.logs = []; game.effects = []
  if (options.wallet) {
    game.tiles[4][1] = { x: 1, y: 4, kind: 'floor' }
    game.wallets = [{ id: 995001, cell: { x: 1, y: 4 } }]
  }
  if (options.brake) {
    game.players[0].cell = { x: 2, y: 5 }
    for (const x of [2, 3, 4, 5]) game.tiles[5][x] = { x, y: 5, kind: x === 5 ? 'punchball' : 'floor' }
  }
  checkpoint.remainingMs = options.timer === false ? null : 800
  checkpoint.holdMs = null
  if (options.pending) {
    game.phase = 'reward'
    game.players[1].cell = { x: 1, y: 4 }
    game.pendingReward = { playerId: game.players[1].id, options: [{ uid: 992001, toolId: 'blink' }, { uid: 992002, toolId: 'teleport' }], reason: '合成奖励', resumePhase: 'turnEnd' }
    checkpoint.rewardTimer = { ownerId: game.players[1].id, offerUid: 992001, turnRemainingMs: options.timer === false ? null : 800, turnHoldRemainingMs: null }
    checkpoint.remainingMs = options.timer === false ? null : 150
    if (options.queued) game.rewardQueue = [{ playerId: game.players[0].id, options: [{ uid: 993001, toolId: 'punch' }], reason: '下一份合成奖励' }]
  }
  store.records.set(checkpoint.id, readRoomCheckpoint(JSON.stringify(checkpoint)))
  manager = new RoomManager({ store, now: () => time.now, turnMs: 1000, rewardMs: 200, disconnectGraceMs: options.disconnectGraceMs ?? 0, diceHoldMs: 0, aiDelayMs: 0,
    opponentRequest: async () => { throw new Error('奖励选择不应调用模型') } })
  const offHost = manager.subscribe(host.roomId, host.token, () => {})
  const offGuest = guest ? manager.subscribe(guest.roomId, guest.token, () => {}) : () => {}
  return { manager, store, host, guest, time, offHost, offGuest }
}
function hook(p: ReturnType<typeof fixture>) { return command(p.manager, p.host, { type: 'card', uid: 991001, dir: 'right' }) }

test('S26 钱包拾取者看到工具名称，另一席位只看到拾取事件', () => {
  const p = fixture({ wallet: true })
  try {
    const own = command(p.manager, p.host, { type: 'card', uid: 991002, dir: 'right' })
    const guest = p.manager.snapshot(p.guest!.roomId, p.guest!.token)
    assert.ok(own.game!.logs.some(e => e.text.includes('捡到钱包，获得【')))
    assert.ok(guest.game!.logs.some(e => e.text.includes('捡到钱包，获得一张工具牌')))
    assert.ok(!JSON.stringify(guest).includes('捡到钱包，获得【'))
    assert.deepEqual(guest.game!.players[0].hand, [])
    assert.deepEqual(p.manager.snapshot(p.host.roomId, p.host.token).game, own.game)
  } finally { p.manager.close() }
})

test('双客户端制动：越界不扣牌，重复提交只执行一次，旁观方看到停步记录但看不到余牌', async () => {
  const p = fixture({ brake: true, timer: false })
  const handler = createRoomHandler(p.manager, () => true, () => {})
  const server = createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    const client = () => createRoomApi((path, init) => fetch('http://127.0.0.1:' + addr.port + path, init))
    const host = client(), guest = client()
    const before = await host.snapshot(p.host)
    const card = { type: 'card', uid: 991002, dir: 'right', stopAfter: 2 } as const
    await assert.rejects(host.command(p.host, before.revision, { ...card, stopAfter: 4 }), { code: 'INVALID_COMMAND' })
    const unchanged = await host.snapshot(p.host)
    assert.equal(unchanged.revision, before.revision)
    assert.deepEqual(unchanged.game!.players[0].hand, before.game!.players[0].hand)
    const send = () => host.command(p.host, before.revision, card, 'brake-once-0001')
    const [first, retry] = await Promise.all([send(), send()])
    const other = await guest.snapshot(p.guest!)
    for (const view of [first!, retry!, other]) {
      assert.equal(view.revision, before.revision + 1)
      assert.deepEqual(view.game!.players[0].cell, { x: 4, y: 5 })
      assert.equal(view.game!.logs.filter(entry => entry.text.includes('第2步制动')).length, 1)
    }
    assert.deepEqual(retry!.game!.players[0].hand.map(c => c.uid), [991001, 991003])
    assert.deepEqual(other.game!.players[0].hand, [])
  } finally {
    server.closeAllConnections()
    server.close()
    p.manager.close()
  }
})
function errorCode(action: () => unknown, code: string) {
  assert.throws(action, (e: unknown) => e instanceof RoomError && e.code === code)
}

test('非当前玩家被钩到幸运格：仅实际奖励归属可选，回合不变且重复请求不重复领牌', () => {
  const p = fixture()
  try {
    const before = p.manager.snapshot(p.host.roomId, p.host.token), waiting = hook(p)
    assert.equal(waiting.game!.pendingReward!.playerId, waiting.game!.players[1].id)
    assert.equal(waiting.game!.activeIndex, 0)
    assert.equal(waiting.game!.pendingReward!.options.length, 0, '出牌方看不到他人奖项')
    const recipient = p.manager.snapshot(p.guest!.roomId, p.guest!.token), chosen = recipient.game!.pendingReward!.options[1]
    assert.ok(chosen)
    const frozen = structuredClone(recipient)
    errorCode(() => command(p.manager, p.host, { type: 'reward', index: 0 }), 'NOT_YOUR_TURN')
    assert.deepEqual(p.manager.snapshot(p.guest!.roomId, p.guest!.token), frozen)
    const received = command(p.manager, p.guest!, { type: 'reward', index: 1 }, 'one-reward-choice', recipient.revision)
    assert.equal(received.game!.phase, 'action')
    assert.equal(received.game!.activeIndex, before.game!.activeIndex)
    assert.equal(received.game!.turnNumber, before.game!.turnNumber)
    assert.equal(received.game!.players[1].hand.filter(card => card.uid === chosen.uid).length, 1)
    assert.deepEqual(command(p.manager, p.guest!, { type: 'reward', index: 1 }, 'one-reward-choice', recipient.revision), received)
    errorCode(() => command(p.manager, p.guest!, { type: 'reward', index: 0 }, 'different-old-choice', recipient.revision), 'STALE_STATE')
    const observer = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(observer.presentation!.actorId, received.game!.players[1].id)
    assert.equal(observer.presentation!.card, undefined, '新增私有奖励不进入公共演出')
    assert.equal(received.presentation!.card?.uid, chosen.uid, '本人仍可见自己的领奖结果')
    assert.ok(received.game!.logs[0].text.includes('奖励'))
    assert.equal(received.game!.logs[0].text.includes('【'), false)
    readRoomView(received); readRoomView(observer)
    const leakedPresentation = structuredClone(observer)
    leakedPresentation.presentation!.card = chosen
    assert.throws(() => readRoomView(leakedPresentation))
    errorCode(() => command(p.manager, p.guest!, { type: 'card', uid: chosen.uid }), 'NOT_YOUR_TURN')
  } finally { p.manager.close() }
})

test('奖励独立倒计时到期只处理奖励，恢复原玩家准确剩余时间而不跳回合', async () => {
  const p = fixture()
  try {
    p.time.now += 100
    const waiting = hook(p)
    assert.equal(waiting.deadlineAt, p.time.now + 200)
    p.time.now += 201
    await p.manager.tick()
    const after = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(after.game!.phase, 'action')
    assert.equal(after.game!.activeIndex, 0)
    assert.equal(after.game!.turnNumber, waiting.game!.turnNumber)
    assert.equal(after.deadlineAt, p.time.now + 700)
    const owned = p.manager.snapshot(p.guest!.roomId, p.guest!.token)
    assert.equal(owned.game!.players[1].hand.length, 1)
    p.time.now += 699; await p.manager.tick()
    assert.equal(p.manager.snapshot(p.host.roomId, p.host.token).game!.activeIndex, 0)
    p.time.now += 2; await p.manager.tick()
    assert.equal(p.manager.snapshot(p.host.roomId, p.host.token).game!.activeIndex, 1)
  } finally { p.manager.close() }
})

test('真人出牌触发AI奖励：服务端无模型领奖，之后继续原真人行动', async () => {
  const p = fixture({ aiGuest: true })
  try {
    const waiting = hook(p)
    assert.equal(waiting.deadlineAt, null)
    await p.manager.tick()
    const after = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(after.game!.pendingReward, undefined)
    assert.equal(after.game!.phase, 'action')
    assert.equal(after.game!.activeIndex, 0)
    assert.equal(after.game!.players[0].hand.some(card => card.uid === 991002), true)
    assert.equal(after.deadlineAt, p.time.now + 800)
    assert.equal(after.presentation!.actorId, after.game!.players[1].id)
    assert.equal(after.presentation!.card, undefined)
  } finally { p.manager.close() }
})

test('领奖人断线接管仅领自己的奖励，重连不会覆盖原玩家回合或倒计时', async () => {
  const p = fixture()
  try {
    hook(p); p.offGuest(); await p.manager.tick()
    const after = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(after.game!.pendingReward, undefined)
    assert.equal(after.game!.activeIndex, 0)
    assert.equal(after.members[1].takeover, true)
    assert.equal(after.deadlineAt, p.time.now + 800)
    p.time.now += 100
    p.manager.subscribe(p.guest!.roomId, p.guest!.token, () => {})
    const resumed = p.manager.snapshot(p.guest!.roomId, p.guest!.token)
    assert.equal(resumed.members[1].takeover, false)
    assert.equal(resumed.deadlineAt, after.deadlineAt)
    assert.equal(resumed.game!.players[1].hand.length, 1)
  } finally { p.manager.close() }
})

test('同次检查发现领奖超时和断线接管都已到期时，按两个期限的先后顺序结算', async () => {
  for (const [grace, expected] of [[250, 'blink'], [150, 'blink'], [100, 'teleport']] as const) {
    const p = fixture({ pending: true, disconnectGraceMs: grace })
    const guest = p.guest!
    try {
      const before = p.manager.snapshot(guest.roomId, guest.token)
      assert.equal(before.deadlineAt, p.time.now + 150)
      p.offGuest()
      // 模拟服务端一次定时检查延后，两个事件在同一次tick中到期。
      p.time.now += 251
      await p.manager.tick()
      const received = p.manager.snapshot(guest.roomId, guest.token)
      assert.deepEqual(received.game!.players[1].hand.map(card => card.toolId), [expected], `断线宽限${grace}ms`)
      assert.equal(received.game!.phase, 'turnEnd')
      assert.equal(received.game!.activeIndex, 0)
      assert.equal(received.game!.turnNumber, before.game!.turnNumber)
      assert.equal(received.deadlineAt, p.time.now + 800)
      const observer = p.manager.snapshot(p.host.roomId, p.host.token)
      assert.equal(observer.presentation?.card, undefined)

      await p.manager.tick()
      p.manager.subscribe(guest.roomId, guest.token, () => {})
      const reconnected = p.manager.snapshot(guest.roomId, guest.token)
      assert.equal(reconnected.members[1].takeover, false)
      assert.equal(reconnected.deadlineAt, received.deadlineAt)
      assert.deepEqual(reconnected.game!.players[1].hand, received.game!.players[1].hand)
    } finally { p.manager.close() }
  }
})

test('回合期限早于断线宽限时，延后检查仍应先交接回合', async () => {
  const p = fixture({ disconnectGraceMs: 1000 })
  try {
    const before = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(before.deadlineAt, p.time.now + 800)
    p.offHost()
    p.time.now += 1001
    await p.manager.tick()
    const after = p.manager.snapshot(p.guest!.roomId, p.guest!.token)
    assert.equal(after.game!.turnNumber, before.game!.turnNumber + 1)
    assert.equal(after.game!.activeIndex, 1)
    assert.equal(after.game!.phase, 'turnStart')
    assert.equal(after.deadlineAt, p.time.now + 1000)
  } finally { p.manager.close() }
})

test('排队奖励只公开归属：后续牌面始终隐藏，选下一份不重置原玩家时限', () => {
  const p = fixture({ pending: true, queued: true })
  try {
    const recipient = p.manager.snapshot(p.guest!.roomId, p.guest!.token), observer = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(recipient.game!.pendingReward!.options.length, 2)
    assert.equal(observer.game!.pendingReward!.options.length, 0)
    assert.equal(recipient.game!.rewardQueue![0].options.length, 0)
    assert.equal(observer.game!.rewardQueue![0].options.length, 0, '本人未来奖项也不提前公开')
    readRoomView(recipient); readRoomView(observer)
    const leaked = structuredClone(observer); leaked.game!.rewardQueue![0].options = [{ uid: 993001, toolId: 'punch' }]
    assert.throws(() => readRoomView(leaked))
    p.time.now += 50
    command(p.manager, p.guest!, { type: 'reward', index: 0 })
    const next = p.manager.snapshot(p.host.roomId, p.host.token)
    assert.equal(next.game!.pendingReward!.playerId, next.game!.players[0].id)
    assert.equal(next.game!.pendingReward!.options[0].uid, 993001)
    assert.equal(next.deadlineAt, p.time.now + 200)
    p.time.now += 50
    const after = command(p.manager, p.host, { type: 'reward', index: 0 })
    assert.equal(after.game!.phase, 'turnEnd')
    assert.equal(after.game!.activeIndex, 0)
    assert.equal(after.deadlineAt, p.time.now + 800)
  } finally { p.manager.close() }
})

test('AI回合触发真人奖励：等待真人选择期间不自动替选，之后恢复AI原阶段', async () => {
  const p = fixture({ aiGuest: true, pending: true })
  p.manager.close()
  const checkpoint = p.store.readAll()[0]
  checkpoint.game!.activeIndex = 1
  checkpoint.game!.pendingReward!.playerId = checkpoint.game!.players[0].id
  checkpoint.rewardTimer!.ownerId = checkpoint.game!.players[0].id
  checkpoint.rewardTimer!.turnRemainingMs = null
  p.store.records.set(checkpoint.id, readRoomCheckpoint(JSON.stringify(checkpoint)))
  const manager = new RoomManager({ store: p.store, now: () => p.time.now, disconnectGraceMs: 0, turnMs: 1000, rewardMs: 200, aiDelayMs: 0,
    opponentRequest: async () => { throw new Error('领奖期间不能开始模型决策') } })
  try {
    manager.subscribe(p.host.roomId, p.host.token, () => {})
    const waiting = manager.snapshot(p.host.roomId, p.host.token)
    await manager.tick()
    assert.deepEqual(manager.snapshot(p.host.roomId, p.host.token).game, waiting.game)
    const after = command(manager, p.host, { type: 'reward', index: 0 })
    assert.equal(after.game!.activeIndex, 1)
    assert.equal(after.game!.phase, 'turnEnd')
    assert.equal(after.deadlineAt, null)
    await manager.tick()
    assert.equal(manager.snapshot(p.host.roomId, p.host.token).game!.activeIndex, 0)
  } finally { manager.close() }
})

test('奖励等待期间战术入口在构造局面前拒绝，不把他人奖项交给模型依赖', async () => {
  const p = fixture({ pending: true })
  p.manager.close()
  let calls = 0
  const manager = new RoomManager({ store: p.store, now: () => p.time.now, disconnectGraceMs: 0,
    tacticalRequest: async () => { calls++; throw new Error('不应调用') } })
  try {
    manager.subscribe(p.host.roomId, p.host.token, () => {}); manager.subscribe(p.guest!.roomId, p.guest!.token, () => {})
    await assert.rejects(manager.suggest(p.host.roomId, p.host.token, '尽快接近终点', new AbortController().signal),
      (e: unknown) => e instanceof RoomError && e.code === 'WRONG_PHASE')
    assert.equal(calls, 0)
  } finally { manager.close() }
})

test('SQLite真实重启保存待领奖身份、奖励余量与原回合冻结时间', () => {
  const p = fixture(), root = realpathSync(tmpdir()), dir = mkdtempSync(join(root, 'dice-reward-')), path = join(dir, 'rooms.sqlite')
  let reopened: RoomManager | undefined
  try {
    p.time.now += 100; hook(p)
    p.time.now += 50; p.manager.close()
    const stored = p.store.readAll()[0]
    assert.equal(stored.rewardTimer!.turnRemainingMs, 700)
    assert.equal(stored.remainingMs, 150)
    readRoomCheckpoint(JSON.stringify(stored))
    const sqlite = new SqliteRoomStore(path); sqlite.put(stored); sqlite.close()
    p.time.now += 5000
    reopened = new RoomManager({ store: new SqliteRoomStore(path), now: () => p.time.now, disconnectGraceMs: 0, turnMs: 1000, rewardMs: 200 })
    reopened.subscribe(p.host.roomId, p.host.token, () => {}); reopened.subscribe(p.guest!.roomId, p.guest!.token, () => {})
    const waiting = reopened.snapshot(p.guest!.roomId, p.guest!.token)
    assert.equal(waiting.deadlineAt, p.time.now + 150)
    assert.equal(waiting.game!.pendingReward!.options.length, 3)
    p.time.now += 100
    const after = command(reopened, p.guest!, { type: 'reward', index: 0 })
    assert.equal(after.game!.activeIndex, 0)
    assert.equal(after.game!.phase, 'action')
    assert.equal(after.deadlineAt, p.time.now + 700)
    const bad = structuredClone(stored); bad.rewardTimer!.ownerId = 'unknown-player'
    assert.throws(() => readRoomCheckpoint(JSON.stringify(bad)))
  } finally {
    p.manager.close(); reopened?.close()
    const rel = relative(root, realpathSync(dir))
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite旧奖励日志只在对外投影隐藏牌名，快照与订阅均保护隐私且不改写存档', () => {
  const p = fixture(), root = realpathSync(tmpdir()), dir = mkdtempSync(join(root, 'dice-legacy-reward-')), path = join(dir, 'rooms.sqlite')
  let reopened: RoomManager | undefined
  try {
    p.manager.close()
    const stored = p.store.readAll()[0], owner = stored.game!.players[1]!
    owner.hand = [{ uid: 994001, toolId: 'teleport' }]
    const originalLogs = [
      { id: 994002, text: `${owner.name} 选择了【瞬移】。` },
      { id: 994003, text: `${stored.game!.players[0]!.name} 使用【钩锁】向右出牌。` },
      { id: 994004, text: `${owner.name} 领取了一件奖励。` },
    ]
    stored.game!.logs = structuredClone(originalLogs)
    const sqlite = new SqliteRoomStore(path)
    sqlite.put(readRoomCheckpoint(JSON.stringify(stored))); sqlite.close()
    p.time.now += 5000
    reopened = new RoomManager({ store: new SqliteRoomStore(path), now: () => p.time.now, disconnectGraceMs: 0 })
    const assertProjected = (view: RoomView) => {
      readRoomView(view)
      assert.deepEqual(view.game!.logs, [{ ...originalLogs[0]!, text: `${owner.name} 领取了一件奖励。` }, ...originalLogs.slice(1)])
      if (view.selfId === view.members[0]!.id) assert.equal(view.game!.players[1]!.hand.length, 0)
      else assert.equal(view.game!.players[1]!.hand[0]!.toolId, 'teleport')
    }
    assertProjected(reopened.snapshot(p.host.roomId, p.host.token))
    assertProjected(reopened.snapshot(p.guest!.roomId, p.guest!.token))
    const published: RoomView[] = []
    reopened.subscribe(p.host.roomId, p.host.token, view => { if (view) published.push(view) })
    reopened.subscribe(p.guest!.roomId, p.guest!.token, view => { if (view) published.push(view) })
    assert.ok(published.some(view => view.selfId === view.members[0]!.id))
    assert.ok(published.some(view => view.selfId === view.members[1]!.id))
    published.forEach(assertProjected)
    reopened.close(); reopened = undefined
    const persisted = new SqliteRoomStore(path)
    try { assert.deepEqual(persisted.readAll()[0]!.game!.logs, originalLogs, '对外投影不能改写内部日志或再次落盘的原文') }
    finally { persisted.close() }
  } finally {
    p.manager.close(); reopened?.close()
    const rel = relative(root, realpathSync(dir))
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('无计时房间不会擅自替真人领奖，旧存档奖励仍可由实际归属领取', async () => {
  const p = fixture({ pending: true, timer: false })
  try {
    const checkpoint = p.store.readAll()[0]
    p.manager.close(); delete checkpoint.rewardTimer
    p.store.records.set(checkpoint.id, readRoomCheckpoint(JSON.stringify(checkpoint)))
    const manager = new RoomManager({ store: p.store, now: () => p.time.now, disconnectGraceMs: 0 })
    try {
      manager.subscribe(p.host.roomId, p.host.token, () => {}); manager.subscribe(p.guest!.roomId, p.guest!.token, () => {})
      p.time.now += 10000; await manager.tick()
      assert.equal(manager.snapshot(p.guest!.roomId, p.guest!.token).game!.phase, 'reward')
      const after = command(manager, p.guest!, { type: 'reward', index: 0 })
      assert.equal(after.game!.phase, 'turnEnd')
      assert.equal(after.deadlineAt, null)
    } finally { manager.close() }
  } finally { p.manager.close() }
})

test('真实HTTP与双客户端SSE：奖励只发给owner，非当前玩家可领取，旧版本不能复用', { timeout: 10000 }, async () => {
  const p = fixture(), handler = createRoomHandler(p.manager, () => true, () => {})
  const server = createServer((req, res) => { void handler(req, res).then(found => { if (!found) { res.statusCode = 404; res.end() } }) })
  const controllers: AbortController[] = []
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const post = async (who: RoomSession, action: RoomCommand, revision = p.manager.snapshot(who.roomId, who.token).revision) => {
    const response = await fetch(`${base}/api/rooms/${who.roomId}/commands`, { method: 'POST', headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: `http-reward-${++serial}`, expectedRevision: revision, command: action }) })
    return { response, data: await response.json() }
  }
  async function subscribe(who: RoomSession) {
    const controller = new AbortController(); controllers.push(controller)
    const response = await fetch(`${base}/api/rooms/${who.roomId}/events`, { headers: { Authorization: `Bearer ${who.token}` }, signal: controller.signal })
    assert.equal(response.status, 200)
    const reader = response.body!.getReader(), decoder = new TextDecoder(); let buffer = ''
    return async (revision: number): Promise<RoomView> => {
      for (;;) {
        let end: number
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2)
          if (frame.startsWith('data: ')) { const view = readRoomView(JSON.parse(frame.slice(6))); if (view.revision >= revision) return view }
        }
        const chunk = await reader.read(); assert.equal(chunk.done, false)
        buffer += decoder.decode(chunk.value, { stream: true })
      }
    }
  }
  try {
    const hostEvents = await subscribe(p.host), recipientEvents = await subscribe(p.guest!)
    const rolled = await post(p.host, { type: 'card', uid: 991001, dir: 'right' })
    assert.equal(rolled.response.status, 200)
    const revision = rolled.data.snapshot.revision
    const publicView = await hostEvents(revision), privateView = await recipientEvents(revision)
    assert.equal(publicView.game!.pendingReward!.options.length, 0)
    assert.equal(privateView.game!.pendingReward!.options.length, 3)
    const denied = await post(p.host, { type: 'reward', index: 0 })
    assert.equal(denied.data.code, 'NOT_YOUR_TURN')
    const selected = await post(p.guest!, { type: 'reward', index: 1 })
    assert.equal(selected.response.status, 200)
    const owner = await recipientEvents(selected.data.snapshot.revision), observer = await hostEvents(selected.data.snapshot.revision)
    assert.equal(owner.game!.activeIndex, 0)
    assert.equal(owner.presentation!.actorId, owner.game!.players[1].id)
    assert.ok(owner.presentation!.card)
    assert.equal(observer.presentation!.card, undefined)
    const stale = await post(p.guest!, { type: 'reward', index: 0 }, revision)
    assert.equal(stale.data.code, 'STALE_STATE')
  } finally {
    for (const controller of controllers) controller.abort()
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); p.manager.close()
  }
})
