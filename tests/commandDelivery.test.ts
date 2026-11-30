import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createCoachServer } from '../server/index.ts'
import { RoomManager } from '../server/rooms/manager.ts'
import { createRoomApi, RoomRequestError } from '../src/network/client.ts'
import { createCommandDelivery, type CommandEnvelope, type DeliveryPhase } from '../src/network/commandDelivery.ts'
import type { RoomView } from '../src/network/types.ts'

async function fixture(t: TestContext) {
  const manager = new RoomManager({ diceHoldMs: 0 })
  const server = createCoachServer({ rooms: manager })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const plain = createRoomApi((path, init) => fetch(base + path, init))
  const { session: host } = await plain.create('传输房主', 'race1')
  const { session: guest } = await plain.join(host.roomId, '传输朋友')
  const off = [manager.subscribe(host.roomId, host.token, () => {}), manager.subscribe(guest.roomId, guest.token, () => {})]
  t.after(async () => { off.forEach(fn => fn()); await new Promise<void>(resolve => server.close(() => resolve())) })
  let view = await plain.snapshot(host)
  view = (await plain.command(host, view.revision, { type: 'configure', airdrop: false, turnTimer: false }))!
  view = (await plain.command(guest, view.revision, { type: 'ready', ready: true }))!
  view = (await plain.command(host, view.revision, { type: 'start' }))!
  const roll = view.game!.players[0]!.hand.find(card => card.toolId === 'roll')!
  const envelope: CommandEnvelope = { requestId: 'delivery-original-request', expectedRevision: view.revision, command: { type: 'card', uid: roll.uid } }
  let transport = (path: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(base + path, init)
  const api = createRoomApi((path, init) => transport(path, init))
  const phases: DeliveryPhase[] = [], views: RoomView[] = []
  const task = (request = envelope) => createCommandDelivery(request, {
    send: (request, signal) => api.command(host, request.expectedRevision, request.command, request.requestId, signal),
    receipt: (id, signal) => api.receipt(host, id, signal),
    apply: latest => views.push(latest), onPhase: phase => phases.push(phase),
  })
  return { manager, host, guest, plain, view, envelope, phases, views, task,
    transport: (fn: typeof transport) => { transport = fn },
    real: (path: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(base + path, init),
  }
}
const failed = () => new TypeError('受控网络丢包，不是云端失败')
const commandPath = (path: unknown) => String(path).endsWith('/commands')

test('确认丢失：真实HTTP投骰已提交，回执确认成功，不再发送第二次出牌', async t => {
  const f = await fixture(t); let posts = 0
  f.transport(async (path, init) => {
    const response = await f.real(path, init)
    if (commandPath(path)) { posts++; await response.arrayBuffer(); throw failed() }
    return response
  })
  assert.equal(await f.task().run(), true)
  assert.equal(posts, 1)
  assert.deepEqual(f.phases, ['sending', 'checking', 'confirmed'])
  const latest = await f.plain.snapshot(f.host)
  assert.equal(latest.revision, f.view.revision + 1); assert.equal(latest.game!.phase, 'action')
  assert.equal(latest.game!.logs.filter(log => log.text.includes('投出移动骰')).length, 1)
  assert.equal((await f.plain.snapshot(f.guest)).game!.players[0]!.hand.length, 0)
})

test('请求未到达：先查询unknown，再以相同编号、版本和参数重试一次', async t => {
  const f = await fixture(t), bodies: string[] = []
  f.transport(async (path, init) => {
    if (commandPath(path)) { bodies.push(String(init?.body)); if (bodies.length === 1) throw failed() }
    return f.real(path, init)
  })
  assert.equal(await f.task().run(), true)
  assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1])
  assert.deepEqual(f.phases, ['sending', 'checking', 'retrying', 'confirmed'])
  assert.equal((await f.plain.snapshot(f.host)).revision, f.view.revision + 1)
})

test('连续网络失败：保留未确认操作，用户恢复后只核对回执，不额外出牌', async t => {
  const f = await fixture(t); let restored = false, posts = 0
  f.transport(async (path, init) => {
    if (!commandPath(path) && !restored) throw failed()
    const response = await f.real(path, init)
    if (commandPath(path)) { posts++; await response.arrayBuffer(); throw failed() }
    return response
  })
  const task = f.task()
  assert.equal(await task.run(), false); assert.equal(task.phase, 'uncertain')
  restored = true
  assert.equal(await task.run(), true); assert.equal(posts, 1)
  assert.equal(await task.run(), true); assert.equal(posts, 1)
})

test('重试的确认也丢失：二次核对已提交，只执行一次投骰', async t => {
  const f = await fixture(t); let posts = 0
  f.transport(async (path, init) => {
    if (commandPath(path)) {
      if (++posts === 1) throw failed()
      const response = await f.real(path, init); await response.arrayBuffer(); throw failed()
    }
    return f.real(path, init)
  })
  assert.equal(await f.task().run(), true)
  assert.equal(posts, 2); assert.equal(f.phases.filter(phase => phase === 'checking').length, 2)
  assert.equal((await f.plain.snapshot(f.host)).revision, f.view.revision + 1)
})

test('结束牌确认丢失：只进入回合结束，不因核对提前交出回合', async t => {
  const f = await fixture(t)
  const rolled = (await f.plain.command(f.host, f.view.revision, f.envelope.command))!
  const end = rolled.game!.players[0].hand.find(card => card.toolId === 'end')!
  let posts = 0
  f.transport(async (path, init) => {
    const response = await f.real(path, init)
    if (commandPath(path)) { posts++; await response.arrayBuffer(); throw failed() }
    return response
  })
  assert.equal(await f.task({ requestId: 'end-with-lost-confirmation', expectedRevision: rolled.revision, command: { type: 'card', uid: end.uid } }).run(), true)
  const after = await f.plain.snapshot(f.host)
  assert.equal(posts, 1); assert.equal(after.game!.phase, 'turnEnd'); assert.equal(after.game!.activeIndex, 0)
  assert.equal(after.revision, rolled.revision + 1)
})

test('两次发送均未到达：自动重试有上限，用户恢复仍沿用原始请求', async t => {
  const f = await fixture(t), bodies: string[] = []
  let restored = false
  f.transport((path, init) => {
    if (commandPath(path)) { bodies.push(String(init?.body)); if (!restored) return Promise.reject(failed()) }
    return f.real(path, init)
  })
  const task = f.task()
  assert.equal(await task.run(), false); assert.equal(task.phase, 'uncertain'); assert.equal(bodies.length, 2)
  assert.equal((await f.plain.snapshot(f.host)).revision, f.view.revision)
  restored = true
  assert.equal(await task.run(), true); assert.equal(bodies.length, 3)
  assert.ok(bodies.every(body => body === bodies[0]))
  assert.equal((await f.plain.snapshot(f.host)).revision, f.view.revision + 1)
})

test('核对时局面已变：不把原操作套用到新阶段', async t => {
  const f = await fixture(t); let posts = 0
  f.transport(async (path, init) => {
    if (commandPath(path)) {
      posts++
      await f.plain.command(f.host, f.view.revision, f.envelope.command, 'another-tab-command')
      throw failed()
    }
    return f.real(path, init)
  })
  await assert.rejects(f.task().run(), (error: unknown) => error instanceof RoomRequestError && error.code === 'STALE_STATE')
  assert.equal(posts, 1); assert.equal(f.views.at(-1)!.game!.phase, 'action')
})

test('明确规则拒绝：不查询回执，不自动重试，不改变局面', async t => {
  const f = await fixture(t); let calls = 0
  f.transport((path, init) => { calls++; return f.real(path, init) })
  const task = f.task({ ...f.envelope, command: { type: 'card', uid: 999999999 } })
  await assert.rejects(task.run(), (error: unknown) => error instanceof RoomRequestError && error.code === 'CARD_NOT_OWNED')
  assert.equal(task.phase, 'rejected'); assert.equal(calls, 1)
  assert.equal((await f.plain.snapshot(f.host)).revision, f.view.revision)
})

test('核对期间取消：忽略Abort的迟到回执不能展示或重试', async t => {
  const f = await fixture(t)
  await f.plain.command(f.host, f.envelope.expectedRevision, f.envelope.command, f.envelope.requestId)
  const receipt = await f.plain.receipt(f.host, f.envelope.requestId)
  let release!: () => void, entered!: () => void, sends = 0, applied = 0
  const waiting = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  const task = createCommandDelivery(f.envelope, {
    send: async () => { sends++; throw new RoomRequestError('CONNECTION_FAILED', '受控丢包') },
    receipt: async () => { entered(); await waiting; return receipt },
    apply: () => { applied++ }, onPhase: () => {},
  })
  const pending = task.run(); await ready; task.cancel(); release()
  assert.equal(await pending, false); assert.equal(applied, 0); assert.equal(sends, 1); assert.equal(task.phase, 'cancelled')
})

test('重复点击与调用方修改参数：只保留原始操作，不新增或偷换重试', async t => {
  const f = await fixture(t), bodies: string[] = []
  let release!: () => void, entered!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  f.transport(async (path, init) => {
    if (commandPath(path)) {
      bodies.push(String(init?.body))
      if (bodies.length === 1) { entered(); await waiting; throw failed() }
    }
    return f.real(path, init)
  })
  const input = structuredClone(f.envelope), task = f.task(input)
  const pending = task.run(); await ready
  assert.equal(await task.run(), false)
  input.requestId = 'tampered-another-request'; input.expectedRevision++
  input.command = { type: 'start' }; release()
  assert.equal(await pending, true); assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1])
})

test('回执权限：只查询自己的成功请求，陌生身份拒绝，读取不改变版本', async t => {
  const f = await fixture(t)
  await f.plain.command(f.host, f.view.revision, f.envelope.command, f.envelope.requestId)
  const own = await f.plain.receipt(f.host, f.envelope.requestId)
  const other = await f.plain.receipt(f.guest, f.envelope.requestId)
  assert.equal(own.status, 'applied'); assert.equal(other.status, 'unknown')
  assert.equal(other.snapshot.game!.players[0]!.hand.length, 0)
  await assert.rejects(f.plain.receipt({ ...f.host, token: 'a'.repeat(43) }, f.envelope.requestId),
    (error: unknown) => error instanceof RoomRequestError && error.status === 401)
  assert.equal((await f.plain.snapshot(f.host)).revision, own.snapshot.revision)
})

test('回执超出128条保留范围时返回unknown，不能把它解释成尚未执行', () => {
  const manager = new RoomManager(), { session: host } = manager.create({ name: '回执上限', mapId: 'race1' })
  try {
    for (let i = 0; i < 130; i++) manager.command(host.roomId, host.token, {
      requestId: `bounded-receipt-${i}`, expectedRevision: manager.snapshot(host.roomId, host.token).revision,
      command: { type: 'configure', airdrop: i % 2 === 0 },
    })
    assert.equal(manager.commandReceipt(host.roomId, host.token, 'bounded-receipt-0').status, 'unknown')
    assert.equal(manager.commandReceipt(host.roomId, host.token, 'bounded-receipt-129').status, 'applied')
  } finally { manager.close() }
})
