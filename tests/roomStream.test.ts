import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { createCoachServer } from '../server/index.ts'
import { createRoomApi, watchRoom } from '../src/network/client.ts'
import type { RoomSession, RoomView } from '../src/network/types.ts'

async function until(condition: () => boolean, description: string) {
  const deadline = performance.now() + 4000
  while (!condition()) {
    assert.ok(performance.now() < deadline, description)
    await delay(10)
  }
}

test('断网立即停用旧状态流，恢复网络后两席位同步最新局面并可继续出牌', { timeout: 12000 }, async () => {
  const server = createCoachServer()
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const transport: typeof fetch = (path, init) => fetch(new URL(String(path), base), init)
  const api = createRoomApi(transport)
  const events = new EventTarget()
  const stops: Array<() => void> = []
  const attempts: AbortSignal[] = []
  let hostView: RoomView | undefined, guestView: RoomView | undefined
  let hostConnected = false, guestConnected = false, reachable = true
  const statuses: boolean[] = []
  const onFatal = (message: string) => assert.fail(message)
  try {
    const host = (await api.create('断线回归房主', 'race1')).session
    const guest = (await api.join(host.roomId, '断线回归访客')).session
    stops.push(watchRoom(host, view => { hostView = view }, status => { hostConnected = status }, onFatal, { transport }))
    stops.push(watchRoom(guest, view => { guestView = view }, status => {
      guestConnected = status; statuses.push(status)
    }, onFatal, { networkEvents: events, transport: (path, init) => {
      attempts.push(init!.signal!)
      return reachable ? transport(path, init) : Promise.reject(new TypeError('simulated network loss'))
    } }))
    await until(() => hostConnected && guestConnected && hostView?.members.every(member => member.connected) === true,
      '两条独立状态流均应连接')
    const ready = await api.command(guest, guestView!.revision, { type: 'ready', ready: true })
    const started = await api.command(host, ready!.revision, { type: 'start' })
    await until(() => guestView?.gameId === started?.gameId, '访客应收到开局')

    reachable = false
    events.dispatchEvent(new Event('offline'))
    assert.equal(guestConnected, false)
    assert.equal(attempts[0].aborted, true)
    await until(() => hostView?.members.find(member => member.id === guestView?.selfId)?.connected === false,
      '房主应看到访客断线')
    await until(() => attempts.length >= 2, '断线后应重新探测一次房间服务')
    const roll = started!.game!.players[0].hand.find(card => card.toolId === 'roll')!
    const rolled = await api.command(host, started!.revision, { type: 'card', uid: roll.uid })
    assert.equal(guestView!.game!.phase, 'turnStart', '旧连接关闭后不可收到房主投骰的新局面')

    reachable = true
    const beforeOnline = attempts.length
    events.dispatchEvent(new Event('online'))
    await nextTurn()
    assert.ok(attempts.length > beforeOnline, 'online事件应唤醒等待中的重试')
    await until(() => guestConnected && guestView?.revision === rolled?.revision, '访客应从新流恢复到最新版本')
    assert.deepEqual(statuses, [false, true, false, true])
    assert.deepEqual(guestView!.game!.dice, rolled!.game!.dice)
    assert.equal(guestView!.game!.players[0].hand.length, 0)
    assert.ok(rolled!.game!.players[0].hand.some(card => card.toolId === 'move'))

    const endAction = rolled!.game!.players[0].hand.find(card => card.toolId === 'end')!
    const ending = await api.command(host, rolled!.revision, { type: 'card', uid: endAction.uid })
    const endTurn = ending!.game!.players[0].hand.find(card => card.toolId === 'end')!
    const handedOff = await api.command(host, ending!.revision, { type: 'card', uid: endTurn.uid })
    await until(() => guestView?.revision === handedOff?.revision, '访客应收到回合交接和自己的投骰牌')
    const guestRoll = guestView!.game!.players[1].hand.find(card => card.toolId === 'roll')!
    const resumed = await api.command(guest, guestView!.revision, { type: 'card', uid: guestRoll.uid })
    await until(() => hostView?.revision === resumed?.revision, '房主应收到重连后的出牌')
    assert.equal(resumed!.game!.phase, 'action')
    assert.deepEqual(resumed!.game!.dice, hostView!.game!.dice)
    assert.equal(hostView!.game!.players[1].hand.length, 0)
  } finally {
    stops.forEach(stop => stop())
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

test('断线后迟到的旧快照不会恢复连接，服务可达后更新一次', async () => {
  const session: RoomSession = { roomId: '123456', token: 'a'.repeat(43) }
  const events = new EventTarget()
  const template: RoomView = {
    id: session.roomId, revision: 1, syncId: 1, hostId: 'self', selfId: 'self', status: 'lobby',
    config: { mapId: 'race1', aiMode: 'rules', mechanisms: { airdrop: false, turnTimer: true } },
    members: [{ id: 'self', name: '样例玩家', characterId: 'villager', pieceColor: '#f2a75c', isAI: false, ready: true, connected: true, takeover: false }],
    deadlineAt: null, timerHoldUntil: null, serverNow: 1000, thinkingPlayerName: '', pauseReason: '',
  }
  const revisions: number[] = [], statuses: boolean[] = []
  const frame = (revision: number) => new TextEncoder().encode(`data: ${JSON.stringify({ ...template, revision })}\n\n`)
  let oldStream!: ReadableStreamDefaultController<Uint8Array>
  let attempts = 0
  const stop = watchRoom(session, view => revisions.push(view.revision), status => statuses.push(status),
    message => assert.fail(message), { networkEvents: events, transport: async (_path, init) => {
      if (++attempts === 1) return new Response(new ReadableStream({ start(stream) {
        // 模拟断线后仍从旧流读到缓冲帧的情况，故意忽略取消信号。
        oldStream = stream; stream.enqueue(frame(1))
      } }))
      return new Response(new ReadableStream({ start(stream) {
        stream.enqueue(frame(3))
        init?.signal?.addEventListener('abort', () => stream.close(), { once: true })
      } }))
    } })
  try {
    await until(() => statuses.at(-1) === true, '应收到第一份快照')
    events.dispatchEvent(new Event('offline'))
    oldStream.enqueue(frame(2))
    await until(() => revisions.includes(3), '即使系统仍处于离线标记，只要本机房间可达就应重连')
    assert.deepEqual(revisions, [1, 3])
    assert.deepEqual(statuses, [false, true, false, true])
  } finally { stop() }
})
