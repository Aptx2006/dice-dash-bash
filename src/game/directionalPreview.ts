import { respawnSummary } from './previewEvents.ts'
import type { Cell, Dir, GameState } from './types.ts'
import { DIRS, sameCell } from './types.ts'
import {
  activePlayer, isolatedSimulation, leapTargets, playDirectionTool, playLeapTool, playTow, restoreGame, towCandidates,
} from './engine.ts'
import { cardAvailability } from './actionAvailability.ts'

export interface DirectionalPreview {
  dir: Dir
  changes: { playerId: string; from: Cell; to: Cell; finished: boolean }[]
  boardChanged: boolean
  warnings: string[]
}

/** 复用真实引擎，仅读取当前可见状态。随机奖励的牌面和视觉弹道不作预测。 */
export function inspectDirectionalTool(state: GameState, playerId: string, uid: number, dir: Dir, targetId?: string): DirectionalPreview | null {
  if (!DIRS.includes(dir) || !cardAvailability(state, playerId, uid).usable) return null
  const card = activePlayer(state).hand.find(card => card.uid === uid)!
  if (!['punch', 'basketball', 'hook', 'rocket', 'tow', 'leap'].includes(card.toolId) || state.phase === 'turnStart') return null
  if (card.toolId === 'tow' && !towCandidates(state).some(player => player.id === targetId)) return null
  if (card.toolId === 'leap' && !leapTargets(state, activePlayer(state), card.points ?? 0).some(path => path.dir === dir)) return null
  const sim = isolatedSimulation(() => {
    // 编号预留也放在隔离区内，避免奖励新牌与输入快照的已有牌碰号。
    const copy = restoreGame({ ...state, logs: [], effects: [] })
    if (card.toolId === 'tow') playTow(copy, uid, targetId!, dir)
    else if (card.toolId === 'leap') playLeapTool(copy, uid, dir)
    else playDirectionTool(copy, uid, dir)
    return copy
  })
  if (sim.players.find(player => player.id === playerId)!.hand.some(card => card.uid === uid)) return null
  const changes = state.players.flatMap(before => {
    const after = sim.players.find(player => player.id === before.id)!
    return sameCell(before.cell, after.cell) && before.finishedTurn === after.finishedTurn ? []
      : [{ playerId: before.id, from: { ...before.cell }, to: { ...after.cell }, finished: !!after.finishedTurn }]
  })
  const boardChanged = JSON.stringify([state.tiles, state.wallets, state.pigs, state.storm, state.ghost])
    !== JSON.stringify([sim.tiles, sim.wallets, sim.pigs, sim.storm, sim.ghost])
  const warnings: string[] = []
  const { reset, others } = respawnSummary(sim, playerId)
  if (reset) warnings.push('会触发危险地形，你会回到出生点')
  warnings.push(...others)
  if (changes.some(change => change.finished && change.playerId !== playerId)) warnings.push('会使对手抵达终点')
  if (sim.pendingReward || sim.wallets.length !== state.wallets.length || sim.pigs.length !== state.pigs.length) warnings.push('奖励牌面在实际执行时抽取')
  return { dir, changes, boardChanged, warnings }
}
