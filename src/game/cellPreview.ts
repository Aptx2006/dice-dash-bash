import { respawnSummary } from './previewEvents.ts'
import type { Cell, GameState } from './types.ts'
import { sameCell } from './types.ts'
import { cardAvailability, stormTargets } from './actionAvailability.ts'
import { activePlayer, adjacentFreeCells, blinkCells, isolatedSimulation, playAdjacentTool, playBlinkTool,
  playStormCard, playTeleportTool, restoreGame, teleportCells, tileAt } from './engine.ts'
import { TERRAINS } from './terrains.ts'

export interface CellToolPreview {
  target: Cell
  terrain: string
  actorDestination: Cell
  changes: { playerId: string; to: Cell; finished: boolean }[]
  boardChanged: boolean
  finished: boolean
  requiresReward: boolean
  endsTurn: boolean
  warnings: string[]
}

/** 数字输入框的v-model既可能返回数值，也可能返回空字符串。 */
export function parseCellCoordinates(x: string | number, y: string | number): Cell | null {
  if (!String(x).trim() || !String(y).trim()) return null
  const cell = { x: Number(x), y: Number(y) }
  return Number.isSafeInteger(cell.x) && Number.isSafeInteger(cell.y) && cell.x >= 0 && cell.y >= 0 ? cell : null
}

export function cellToolTargets(state: GameState, playerId: string, uid: number): Cell[] {
  if (!cardAvailability(state, playerId, uid).usable) return []
  const actor = activePlayer(state), card = actor.hand.find(card => card.uid === uid)!
  switch (card.toolId) {
    case 'blink': return blinkCells(state, actor)
    case 'teleport': return teleportCells(state)
    case 'buildwall': case 'wallet': return adjacentFreeCells(state, actor)
    case 'storm': return stormTargets(state, actor)
    default: return []
  }
}

/** 隔离执行同一引擎，仅返回公开结果；不抽取真实随机流、不泄露奖励牌面。 */
export function inspectCellTool(state: GameState, playerId: string, uid: number, target: Cell): CellToolPreview | null {
  if (!Number.isSafeInteger(target.x) || !Number.isSafeInteger(target.y)
    || !cellToolTargets(state, playerId, uid).some(cell => sameCell(cell, target))) return null
  const card = activePlayer(state).hand.find(card => card.uid === uid)!
  const sim = isolatedSimulation(() => {
    const copy = restoreGame({ ...state, logs: [], effects: [] })
    switch (card.toolId) {
      case 'blink': playBlinkTool(copy, uid, target); break
      case 'teleport': playTeleportTool(copy, uid, target); break
      case 'buildwall': case 'wallet': playAdjacentTool(copy, uid, target); break
      case 'storm': playStormCard(copy, target); break
    }
    return copy
  })
  const actor = sim.players.find(player => player.id === playerId)!
  if (actor.hand.some(card => card.uid === uid)) return null
  const changes = state.players.flatMap(before => {
    const after = sim.players.find(player => player.id === before.id)!
    return sameCell(before.cell, after.cell) && before.finishedTurn === after.finishedTurn ? []
      : [{ playerId: after.id, to: { ...after.cell }, finished: !!after.finishedTurn }]
  })
  const requiresReward = !!sim.pendingReward || !!sim.rewardQueue?.length
  const warnings: string[] = []
  const { reset, others } = respawnSummary(sim, playerId)
  if (reset) warnings.push('会触发危险地形，你会回到出生点')
  warnings.push(...others)
  if (changes.some(change => change.finished && change.playerId !== playerId)) warnings.push('会使对手抵达终点')
  if (requiresReward) warnings.push('会进入奖励选择；随机牌面在执行时抽取')
  return { target: { ...target }, terrain: TERRAINS[tileAt(state, target).kind].label,
    actorDestination: { ...actor.cell }, changes, finished: !!actor.finishedTurn, requiresReward,
    endsTurn: sim.turnNumber !== state.turnNumber || sim.activeIndex !== state.activeIndex,
    boardChanged: JSON.stringify([state.tiles, state.wallets, state.pigs, state.storm]) !== JSON.stringify([sim.tiles, sim.wallets, sim.pigs, sim.storm]), warnings }
}
