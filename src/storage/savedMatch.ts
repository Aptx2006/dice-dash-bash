import type { GameConfig, GameState } from '../game/types.ts'
import { validateGameConfig } from '../game/configValidation.ts'
import { mapById, parseMap } from '../game/maps.ts'
import { TOOLS } from '../game/tools.ts'
import { TERRAINS } from '../game/terrains.ts'
import { isLocalClockSnapshot, type LocalClockSnapshot } from '../game/turnClock.ts'

export const MATCH_STORAGE_KEY = 'dice-saved-match'
export const TUTORIAL_STORAGE_KEY = 'dice-saved-tutorial'
const RULES_VERSION = 'local-v1'
type GetStore = () => Pick<Storage, 'getItem' | 'setItem'>
const browserStore: GetStore = () => window.localStorage

export interface MatchInput {
  config: GameConfig
  state: GameState
  roomCode: string
  tutorialStep: number
  timeLeft: number
  clock?: LocalClockSnapshot
}
export interface SavedMatch extends MatchInput {
  formatVersion: 1
  rulesVersion: string
  savedAt: number
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error('存档内容不完整或已损坏，无法继续；你仍可开始新对局。')
}
function object(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function integer(value: unknown, min = 0, max = 1_000_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}
function text(value: unknown, max = 300): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}
function list(value: unknown, max: number): unknown[] {
  ensure(Array.isArray(value) && value.length <= max)
  return value
}

/** 存档也是外部输入；验证嵌套数据后才允许规则和渲染模块读取。 */
function decodeMatch(raw: string): SavedMatch {
  ensure(raw.length <= 2_000_000)
  const saved = object(JSON.parse(raw))
  if (saved.formatVersion !== 1 || saved.rulesVersion !== RULES_VERSION) {
    throw new Error('这份存档与当前游戏版本不兼容，请开始新对局。')
  }
  ensure(typeof saved.savedAt === 'number' && Number.isSafeInteger(saved.savedAt) && saved.savedAt > 0)
  ensure(text(saved.roomCode, 12) && /^[A-Z0-9-]+$/.test(saved.roomCode))
  ensure(integer(saved.tutorialStep, -1, 7) && integer(saved.timeLeft, 0, 75))
  const config = object(saved.config) as unknown as GameConfig
  validateGameConfig(config)
  ensure(config.mapId === 'tutorial' ? (saved.tutorialStep as number) >= 0 : saved.tutorialStep === -1)
  // 当前客户端只提供一个真人席位，其余席位由自动对手驱动。
  ensure(!config.players[0].isAI && config.players.slice(1).every(p => p.isAI))
  validateGameSnapshot(config, saved.state)
  if (saved.clock !== undefined) ensure(isLocalClockSnapshot(saved.clock, saved.state as GameState))
  return saved as unknown as SavedMatch
}

/** 本地存档和服务端房间共用完整规则快照验证；联机的历史AI记录可属于已恢复真人控制的座位。 */
export function validateGameSnapshot(config: GameConfig, input: unknown, allowHumanHistory = false): asserts input is GameState {
  validateGameConfig(config)
  const s = object(input)
  const map = mapById(config.mapId)
  const { width, height } = parseMap(map)
  ensure(s.mapId === config.mapId && s.mapLabel === map.label && s.width === width && s.height === height)
  ensure(integer(s.turnNumber, 1) && integer(s.activeIndex, 0, config.players.length - 1))
  ensure(['turnStart', 'action', 'turnEnd', 'reward', 'finished'].includes(String(s.phase)))
  ensure(typeof s.finished === 'boolean' && s.finished === (s.phase === 'finished'))
  const mechanisms = object(s.mechanisms)
  ensure(mechanisms.airdrop === config.mechanisms.airdrop && mechanisms.turnTimer === config.mechanisms.turnTimer)
  ensure(s.aiMode === undefined || s.aiMode === 'rules' || s.aiMode === 'cloud')
  ensure((s.aiMode ?? 'rules') === (config.aiMode ?? 'rules'))
  const cell = (value: unknown) => {
    const c = object(value)
    ensure(integer(c.x, 0, width - 1) && integer(c.y, 0, height - 1))
  }
  const seenCards = new Set<number>()
  const card = (value: unknown) => {
    const c = object(value)
    ensure(integer(c.uid, 1) && !seenCards.has(c.uid))
    seenCards.add(c.uid)
    ensure(typeof c.toolId === 'string' && Object.hasOwn(TOOLS, c.toolId))
    if (c.points !== undefined) ensure(integer(c.points))
    if (c.length !== undefined) ensure(integer(c.length, 1, 5))
    if (c.system !== undefined) ensure(typeof c.system === 'boolean')
    if (c.toolId === 'move') ensure(integer(c.points))
  }
  const players = list(s.players, 8)
  ensure(players.length === config.players.length)
  players.forEach((value, index) => {
    const p = object(value), expected = config.players[index]
    ensure(p.id === (index === 0 ? 'human' : `ai-${index}`))
    ensure(p.name === expected.name.trim())
    for (const key of ['isAI', 'characterId', 'pieceColor', 'isHost'] as const) ensure(p[key] === expected[key])
    ensure(typeof p.ready === 'boolean' && integer(p.hookLevel, 1, 5) && integer(p.savedMove))
    if (p.finishedTurn !== undefined) ensure(integer(p.finishedTurn, 1, s.turnNumber as number) && s.finished)
    cell(p.cell); cell(p.spawn)
    list(p.hand, 10000).forEach(card)
  })
  const tiles = list(s.tiles, height)
  ensure(tiles.length === height)
  let goals = 0, starts = 0
  tiles.forEach((row, y) => {
    const entries = list(row, width);ensure(entries.length === width)
    entries.forEach((value, x) => {
      const t = object(value)
      ensure(t.x === x && t.y === y && typeof t.kind === 'string' && Object.hasOwn(TERRAINS, t.kind))
      if (t.dir !== undefined) ensure(['up', 'right', 'down', 'left'].includes(String(t.dir)))
      if (t.kind === 'conveyor' || t.kind === 'cannon') ensure(t.dir !== undefined)
      if (t.durability !== undefined) ensure(integer(t.durability, 0, 2))
      if (t.kind === 'goal') goals++
      if (t.kind === 'start') starts++
    })
  })
  ensure(goals === 1 && starts === 1)
  const dice = object(s.dice)
  ensure(dice.move === null || integer(dice.move))
  ensure(dice.toolName === null || text(dice.toolName, 30))
  const playerIds = new Set(players.map(p => object(p).id))
  if (s.aiTelemetry !== undefined) {
    const telemetry = object(s.aiTelemetry)
    ensure(Object.keys(telemetry).every(key => ['requests', 'modelSuccess', 'fallbacks', 'lastAttempt', 'recent'].includes(key)))
    ensure(integer(telemetry.requests) && integer(telemetry.modelSuccess) && integer(telemetry.fallbacks))
    ensure((telemetry.modelSuccess as number) + (telemetry.fallbacks as number) <= (telemetry.requests as number))
    const aiPlayer = (id: unknown) => players.some(value => { const p = object(value); return p.id === id && (allowHumanHistory || p.isAI === true) })
    if (telemetry.lastAttempt !== undefined) {
      const attempt = object(telemetry.lastAttempt)
      ensure(Object.keys(attempt).every(key => ['turnNumber', 'playerId'].includes(key)))
      ensure(integer(attempt.turnNumber, 1, s.turnNumber as number) && aiPlayer(attempt.playerId))
    }
    const runIds = new Set<string>()
    list(telemetry.recent, 20).forEach(value => {
      const entry = object(value)
      ensure(Object.keys(entry).every(key => ['runId', 'turnNumber', 'playerId', 'mode', 'actionId', 'label', 'reason', 'sourceIds', 'elapsedMs', 'fallbackReason'].includes(key)))
      ensure(text(entry.runId, 100) && !runIds.has(entry.runId)); runIds.add(entry.runId)
      ensure(integer(entry.turnNumber, 1, s.turnNumber as number) && aiPlayer(entry.playerId))
      ensure(entry.mode === 'cloud' || entry.mode === 'fallback')
      ensure(text(entry.label, 200) && text(entry.reason, 240) && integer(entry.elapsedMs, 0, 60000))
      if (entry.actionId !== undefined) ensure(text(entry.actionId, 120))
      if (entry.fallbackReason !== undefined) ensure(text(entry.fallbackReason, 80))
      const sourceIds = list(entry.sourceIds, 3)
      ensure(sourceIds.every(id => typeof id === 'string' && /^[a-z][a-z0-9.]{0,79}$/.test(id)))
      ensure(new Set(sourceIds).size === sourceIds.length)
    })
  }
  const entityIds = new Set<number>()
  const entity = (value: unknown) => {
    const e = object(value)
    ensure(integer(e.id, 1) && !entityIds.has(e.id));entityIds.add(e.id);cell(e.cell)
    return e
  }
  list(s.pigs, width * height).forEach(entity)
  list(s.wallets, 10000).forEach(entity)
  list(s.bombs, 10000).forEach(value => {
    const b = entity(value)
    ensure(playerIds.has(b.ownerId) && integer(b.plantedTurn, 1, s.turnNumber as number))
  })
  if (s.ghost !== undefined) cell(object(s.ghost).cell)
  if (s.storm !== undefined) ensure(integer(entity(s.storm).remainingTurns, 1, 10))
  for (const [key, max] of [['logs', 40], ['effects', 30]] as const) {
    const ids = new Set<number>()
    list(s[key], max).forEach(value => {
      const e = object(value);ensure(integer(e.id, 1) && !ids.has(e.id));ids.add(e.id)
      if (key === 'logs') ensure(text(e.text, 1000))
      else {
        ensure(['explosion', 'projectile', 'punch', 'swap', 'airdrop', 'spawn'].includes(String(e.kind)))
        for (const pos of ['from', 'to', 'cell']) if (e[pos] !== undefined) cell(e[pos])
      }
    })
  }
  if (s.pendingReward !== undefined) {
    const r = object(s.pendingReward), options = list(r.options, 3)
    ensure(options.length > 0 && playerIds.has(r.playerId) && text(r.reason))
    if (r.resumePhase !== undefined) ensure(['turnStart', 'action', 'turnEnd'].includes(String(r.resumePhase)))
    ensure(s.phase === 'reward' || s.finished)
    options.forEach(card)
  } else ensure(s.phase !== 'reward')
  if (s.rewardQueue !== undefined) {
    ensure(s.pendingReward !== undefined && !s.finished)
    const queued = list(s.rewardQueue, width * height * 2 + players.length)
    ensure(queued.length > 0)
    queued.forEach(value => {
      const reward = object(value), options = list(reward.options, 3)
      ensure(playerIds.has(reward.playerId) && text(reward.reason) && options.length > 0)
      options.forEach(card)
    })
  }
  if (s.lastUsedTool !== undefined) {
    const last = object(s.lastUsedTool)
    ensure(playerIds.has(last.playerId) && typeof last.toolId === 'string' && Object.hasOwn(TOOLS, last.toolId))
  }
  if (s.finished) ensure(players.some(p => object(p).finishedTurn !== undefined))
}

function loadSlot(key: string, getStore: GetStore): { match: SavedMatch | null; warning: string } {
  let raw: string | null
  try { raw = getStore().getItem(key) }
  catch { return { match: null, warning: '浏览器无法读取对局存档，你仍可开始新对局。' } }
  if (raw === null) return { match: null, warning: '' }
  try { return { match: decodeMatch(raw), warning: '' } }
  catch (error) { return { match: null, warning: error instanceof SyntaxError ? '对局存档已损坏，无法继续；你仍可开始新对局。' : error instanceof Error ? error.message : '无法恢复对局。' } }
}

function saveSlot(key: string, input: MatchInput, getStore: GetStore, savedAt: number): { match: SavedMatch | null; warning: string } {
  try {
    const raw = JSON.stringify({ ...input, formatVersion: 1, rulesVersion: RULES_VERSION, savedAt })
    const match = decodeMatch(raw)
    // 单次setItem为原子替换；校验或容量错误时不清除旧存档。
    getStore().setItem(key, raw)
    return { match, warning: '' }
  } catch {
    return { match: null, warning: '本局未能保存，当前游戏可继续；请勿刷新或关闭页面。' }
  }
}

export function loadMatch(getStore: GetStore = browserStore) { return loadSlot(MATCH_STORAGE_KEY, getStore) }
export function saveMatch(input: MatchInput, getStore: GetStore = browserStore, savedAt = Date.now()) {
  return saveSlot(MATCH_STORAGE_KEY, input, getStore, savedAt)
}
export function loadTutorial(getStore: GetStore = browserStore) {
  const result = loadSlot(TUTORIAL_STORAGE_KEY, getStore)
  if (result.match && result.match.config.mapId !== 'tutorial') return { match: null, warning: '教学存档内容不匹配，可以重新开始教学。' }
  return { ...result, warning: result.warning ? '教学进度暂时无法恢复，可以重新开始教学。' : '' }
}
export function saveTutorial(input: MatchInput, getStore: GetStore = browserStore, savedAt = Date.now()) {
  if (input.config.mapId !== 'tutorial') return { match: null, warning: '教学进度保存失败：地图不匹配。' }
  return saveSlot(TUTORIAL_STORAGE_KEY, input, getStore, savedAt)
}
