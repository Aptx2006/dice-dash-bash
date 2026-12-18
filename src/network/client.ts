import { readAiJson } from '../agent/readAiResponse.ts'
import type { RoomCommand, RoomCommandReceipt, RoomSession, RoomView } from './types.ts'
import type { TacticalRunResult } from '../agent/types.ts'
import { TOOLS } from '../game/tools.ts'
import { TERRAINS } from '../game/terrains.ts'

const SESSION_KEY = 'dice-online-session-v1'
export class RoomRequestError extends Error {
  code: string; status: number
  constructor(code: string, message: string, status = 0) { super(message); this.code = code; this.status = status }
}
const record = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value)
const integer = (value: unknown, min = 0, max = 1_000_000_000): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
function ensure(value: unknown): asserts value { if (!value) throw new RoomRequestError('INVALID_RESPONSE', '房间数据无法识别，请重新连接。') }
export function readRoomView(value: unknown): RoomView {
  ensure(record(value) && /^\d{6}$/.test(value.id) && integer(value.revision, 1) && integer(value.syncId) && typeof value.hostId === 'string' && typeof value.selfId === 'string')
  ensure(['lobby', 'playing', 'finished'].includes(value.status) && record(value.config) && record(value.config.mechanisms))
  ensure(typeof value.config.mapId === 'string' && typeof value.config.mechanisms.airdrop === 'boolean' && typeof value.config.mechanisms.turnTimer === 'boolean')
  ensure(['rules', 'cloud'].includes(value.config.aiMode) && typeof value.serverNow === 'number' && Number.isFinite(value.serverNow))
  ensure(value.deadlineAt === null || (typeof value.deadlineAt === 'number' && Number.isFinite(value.deadlineAt)))
  ensure(value.timerHoldUntil === null || (typeof value.timerHoldUntil === 'number' && Number.isFinite(value.timerHoldUntil)))
  ensure(typeof value.thinkingPlayerName === 'string' && value.thinkingPlayerName.length <= 30)
  ensure(typeof value.pauseReason === 'string' && value.pauseReason.length <= 160)
  ensure(Array.isArray(value.members) && value.members.length >= 1 && value.members.length <= 8)
  const ids = new Set<string>()
  for (const member of value.members) {
    ensure(record(member) && typeof member.id === 'string' && !ids.has(member.id) && member.id.length <= 80); ids.add(member.id)
    ensure(typeof member.name === 'string' && member.name.length <= 30 && typeof member.characterId === 'string' && /^#[0-9a-f]{6}$/i.test(member.pieceColor))
    for (const key of ['isAI', 'ready', 'connected', 'takeover']) ensure(typeof member[key] === 'boolean')
  }
  ensure(ids.has(value.selfId) && ids.has(value.hostId))
  if (value.presentation !== undefined) {
    const event = value.presentation
    ensure(record(event) && integer(event.id, 1) && typeof event.actorId === 'string' && typeof event.actorName === 'string')
    ensure(['turnStart', 'action', 'turnEnd', 'reward', 'finished'].includes(event.phaseBefore))
    if (event.card !== undefined) ensure(record(event.card) && integer(event.card.uid, 1) && Object.hasOwn(TOOLS, event.card.toolId))
    if (event.dice !== undefined) ensure(record(event.dice) && integer(event.dice.move) && typeof event.dice.toolName === 'string' && event.dice.toolName.length <= 80)
  }
  if (value.status !== 'lobby') {
    const game = value.game
    ensure(record(game) && integer(game.width, 1, 32) && integer(game.height, 1, 32) && Array.isArray(game.tiles) && game.tiles.length === game.height)
    ensure(Array.isArray(game.players) && game.players.length === value.members.length && integer(game.activeIndex, 0, game.players.length - 1))
    ensure(['turnStart', 'action', 'turnEnd', 'reward', 'finished'].includes(game.phase) && typeof game.finished === 'boolean')
    const self = value.members.find((member: any) => member.id === value.selfId)
    ensure(typeof self.gamePlayerId === 'string' && game.players.some((player: any) => player.id === self.gamePlayerId))
    const cell = (value: any) => record(value) && integer(value.x, 0, game.width - 1) && integer(value.y, 0, game.height - 1)
    for (const row of game.tiles) { ensure(Array.isArray(row) && row.length === game.width); for (const tile of row) ensure(cell(tile) && Object.hasOwn(TERRAINS, tile.kind)) }
    for (const player of game.players) {
      ensure(record(player) && typeof player.id === 'string' && typeof player.name === 'string' && cell(player.cell) && cell(player.spawn) && typeof player.isAI === 'boolean')
      ensure(Array.isArray(player.hand) && player.hand.length <= 10000)
      // 服务端投影若意外包含别人的隐藏手牌，拒绝渲染，而非静默接收。
      if (player.id !== self.gamePlayerId) ensure(player.hand.length === 0)
      for (const card of player.hand) ensure(record(card) && integer(card.uid, 1) && Object.hasOwn(TOOLS, card.toolId))
    }
    for (const key of ['bombs', 'pigs', 'wallets', 'effects', 'logs']) ensure(Array.isArray(game[key]))
    if (game.pendingReward) {
      const reward = game.pendingReward
      ensure(record(reward) && game.players.some((player: any) => player.id === reward.playerId)
        && Array.isArray(reward.options) && reward.options.length <= 3
        && (reward.playerId === self.gamePlayerId || reward.options.length === 0))
      if (reward.resumePhase !== undefined) ensure(['turnStart', 'action', 'turnEnd'].includes(reward.resumePhase))
      for (const card of reward.options) ensure(record(card) && integer(card.uid, 1) && Object.hasOwn(TOOLS, card.toolId))
    }
    if (game.rewardQueue !== undefined) {
      ensure(Array.isArray(game.rewardQueue) && game.rewardQueue.length <= game.width * game.height * 2 + game.players.length)
      for (const reward of game.rewardQueue) ensure(record(reward)
        && game.players.some((player: any) => player.id === reward.playerId)
        && Array.isArray(reward.options) && reward.options.length === 0
        && typeof reward.reason === 'string' && reward.reason.length <= 300)
    }
    if (value.presentation?.phaseBefore === 'reward' && value.presentation.actorId !== self.gamePlayerId) ensure(value.presentation.card === undefined)
    ensure(typeof value.gameId === 'string')
  }
  return value as RoomView
}
function session(value: unknown): RoomSession {
  ensure(record(value) && /^\d{6}$/.test(value.roomId) && /^[A-Za-z0-9_-]{40,64}$/.test(value.token))
  return { roomId: value.roomId, token: value.token }
}
export function loadRoomSession(): RoomSession | null {
  try { const raw = sessionStorage.getItem(SESSION_KEY); return raw ? session(JSON.parse(raw)) : null } catch { return null }
}
export function saveRoomSession(value: RoomSession | null): string {
  try { if (value) sessionStorage.setItem(SESSION_KEY, JSON.stringify(value)); else sessionStorage.removeItem(SESSION_KEY); return '' }
  catch { return '浏览器无法保存房间身份，刷新后将不能自动重连。' }
}
export const ROOM_API = Symbol('room-api')
/** 仅可信构造依赖可替换传输，便于隔离回归；普通页面使用浏览器fetch。 */
export function createRoomApi(transport: typeof fetch = (...args) => fetch(...args)) {
  async function request(path: string, secret?: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    try {
      const response = await transport(`/api/rooms${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      })
      const data: unknown = await response.json()
      if (!response.ok) throw new RoomRequestError(record(data) && typeof data.code === 'string' ? data.code : 'REQUEST_FAILED',
        record(data) && typeof data.error === 'string' ? data.error : '暂时无法完成操作。', response.status)
      return data
    } catch (error) {
      if (error instanceof RoomRequestError) throw error
      if (signal?.aborted) throw new RoomRequestError('CANCELLED', '已取消操作。')
      throw new RoomRequestError('CONNECTION_FAILED', '无法连接房间服务，请稍后重试或使用本地练习。')
    }
  }
  return {
    async create(name: string, mapId: string) { const value = await request('', undefined, { name, mapId }); return { session: session(value.session), snapshot: readRoomView(value.snapshot) } },
    async join(roomId: string, name: string) { const value = await request(`/${roomId}/join`, undefined, { name }); return { session: session(value.session), snapshot: readRoomView(value.snapshot) } },
    async snapshot(value: RoomSession) { return readRoomView(await request(`/${value.roomId}`, value.token)) },
    async command(value: RoomSession, expectedRevision: number, command: RoomCommand, requestId: string = globalThis.crypto?.randomUUID?.() ?? `action-${Date.now()}-${Math.random().toString(36).slice(2)}`, signal?: AbortSignal) {
      const result = await request(`/${value.roomId}/commands`, value.token, { expectedRevision, command, requestId }, signal)
      return result.snapshot === null ? null : readRoomView(result.snapshot)
    },
    async receipt(value: RoomSession, requestId: string, signal?: AbortSignal): Promise<RoomCommandReceipt> {
      ensure(/^[A-Za-z0-9-]{8,100}$/.test(requestId))
      const result = await request(`/${value.roomId}/commands/${requestId}`, value.token, undefined, signal)
      ensure(record(result) && result.requestId === requestId && ['applied', 'unknown'].includes(result.status))
      const snapshot = readRoomView(result.snapshot)
      ensure(snapshot.id === value.roomId)
      return { requestId, status: result.status, snapshot }
    },
    async discardSuggestion(value: RoomSession, runId: string): Promise<void> {
      const result = await request(`/${value.roomId}/discard-suggestion`, value.token, { runId })
      ensure(result?.ok === true)
    },
    async suggest(value: RoomSession, goal: string, signal: AbortSignal): Promise<TacticalRunResult> {
      // 战术分析最长45秒，独立于普通命令的10秒等待。
      const response = await transport(`/api/rooms/${value.roomId}/suggest`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value.token}` }, body: JSON.stringify({ goal }), signal })
      if (response.status === 429 || response.status === 401) {
        void response.body?.cancel().catch(() => {})
        throw new RoomRequestError(response.status === 429 ? 'RATE_LIMIT' : 'INVALID_SESSION', '分析暂不可用。', response.status)
      }
      const data = await readAiJson(response)
      if (response.status !== 200) throw new RoomRequestError(record(data) && typeof data.code === 'string' ? data.code : 'REQUEST_FAILED', '分析暂不可用。', response.status)
      return data as TacticalRunResult
    },
  }
}
export type RoomApi = ReturnType<typeof createRoomApi>
export const roomApi = createRoomApi()

interface WatchRoomOptions {
  transport?: typeof fetch
  networkEvents?: EventTarget
}

/** 使用带认证头的SSE流，不把房间凭证写进URL、日志或分享链接。 */
export function watchRoom(value: RoomSession, onView: (view: RoomView) => void, onStatus: (connected: boolean) => void,
  onFatal: (message: string) => void, options: WatchRoomOptions = {}) {
  const controller = new AbortController()
  const transport: typeof fetch = options.transport ?? ((...args) => fetch(...args))
  const events = options.networkEvents ?? (typeof window === 'undefined' ? undefined : window)
  let connection: AbortController | undefined
  let wakeRetry: (() => void) | undefined
  let connected: boolean | undefined
  let retryImmediately = false
  const status = (next: boolean) => {
    if (connected === next) return
    connected = next
    onStatus(next)
  }
  const reconnect = () => {
    retryImmediately = true
    connection?.abort()
    wakeRetry?.()
  }
  const offline = () => { status(false); reconnect() }
  const online = () => { if (!connected) reconnect() }
  // 浏览器网络事件用于加快重连。本机或局域网是否可用仍以房间的有效快照为准。
  events?.addEventListener('offline', offline)
  events?.addEventListener('online', online)
  const cleanup = () => {
    events?.removeEventListener('offline', offline)
    events?.removeEventListener('online', online)
  }
  const wait = (ms: number) => new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      wakeRetry = undefined
      controller.signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    wakeRetry = done
    controller.signal.addEventListener('abort', done, { once: true })
  })
  void (async () => {
    let retry = 300
    status(false)
    while (!controller.signal.aborted) {
      retryImmediately = false
      const attempt = new AbortController()
      connection = attempt
      const signal = AbortSignal.any([controller.signal, attempt.signal])
      let watchdog: ReturnType<typeof setTimeout> | undefined
      const resetWatchdog = () => { clearTimeout(watchdog); watchdog = setTimeout(() => attempt.abort(), 35000) }
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        resetWatchdog()
        const response = await transport(`/api/rooms/${value.roomId}/events`, { headers: { Authorization: `Bearer ${value.token}` }, signal })
        signal.throwIfAborted()
        if (!response.ok || !response.body) {
          if ([401, 404].includes(response.status)) { onFatal('房间已关闭或身份已失效，请重新加入。'); break }
          throw new Error('stream-failed')
        }
        reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!signal.aborted) {
          const { value: chunk, done } = await reader.read()
          if (done || signal.aborted) break
          resetWatchdog()
          buffer += decoder.decode(chunk, { stream: true })
          if (buffer.length > 524288) throw new Error('frame-too-large')
          let boundary: number
          while (!signal.aborted && (boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2)
            if (frame.startsWith('data: ')) {
              onView(readRoomView(JSON.parse(frame.slice(6))))
              if (!signal.aborted) { status(true); retry = 300 }
            }
          }
        }
      } catch { /* 网络波动后重连并重新接收最新权威快照。 */ }
      finally {
        clearTimeout(watchdog)
        attempt.abort()
        connection = undefined
        try { await reader?.cancel() } catch { /* 连接已关闭。 */ }
      }
      if (controller.signal.aborted) break
      status(false)
      if (controller.signal.aborted) break
      if (!retryImmediately) await wait(retry)
      retry = retryImmediately ? 300 : Math.min(3000, retry * 2)
    }
  })().finally(cleanup)
  return () => { controller.abort(); cleanup() }
}
