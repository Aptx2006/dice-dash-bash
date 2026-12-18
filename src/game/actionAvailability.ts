import type { Cell, GameState, PlayerState, ToolInstance } from './types.ts'
import { sameCell } from './types.ts'
import {
  activePlayer, adjacentFreeCells, blinkCells, blocksMove, canUseTool, computeMoveTargets,
  inBoard, leapTargets, playerAt, teleportCells, towCandidates,
} from './engine.ts'

export interface CardAvailability { usable: boolean; reason: string }
const unavailable = (reason: string): CardAvailability => ({ usable: false, reason })
const available = (): CardAvailability => ({ usable: true, reason: '' })

export function stormTargets(state: GameState, player: PlayerState): Cell[] {
  const cells: Cell[] = []
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    const distance = Math.abs(dx) + Math.abs(dy)
    if (distance < 1 || distance > 3) continue
    const cell = { x: player.cell.x + dx, y: player.cell.y + dy }
    if (inBoard(state, cell) && !blocksMove(state, cell) && !playerAt(state, cell)) cells.push(cell)
  }
  return cells
}

/** 展示与权威命令共享的可用条件；实际执行仍要验证具体方向、目标和版本。 */
export function cardAvailability(state: GameState, playerId: string, uid: number): CardAvailability {
  const actor = activePlayer(state)
  if (state.finished) return unavailable('本局已结束')
  if (actor.id !== playerId) return unavailable(`等待${actor.name}行动`)
  const card = actor.hand.find(card => card.uid === uid)
  if (!card) return unavailable('这张牌已不在手中')
  if (state.pendingReward) return unavailable('请先领取奖励')
  if (state.phase === 'turnStart') {
    if (card.toolId === 'copy' && (!state.lastUsedTool || state.lastUsedTool.playerId === actor.id)) return unavailable('还没有其他玩家使用过的工具可复制')
    if (card.toolId === 'storm') return stormTargets(state, actor).length ? available() : unavailable('附近没有可召唤巨剑的空地')
    if (card.toolId === 'leap') return card.system ? available() : unavailable('飞跃道具在行动阶段使用')
    return ['roll', 'copy', 'prepareTow'].includes(card.toolId) ? available() : unavailable('请先投骰或使用回合开始技能')
  }
  if (state.phase !== 'action' && state.phase !== 'turnEnd') return unavailable('当前阶段不能使用手牌')
  if (!canUseTool(state, card)) return unavailable(blockedToolReason(state, actor, card))
  switch (card.toolId) {
    case 'move': return computeMoveTargets(state, actor, card.uid).length ? available() : unavailable('当前没有可以滑行的方向')
    case 'leap': return leapTargets(state, actor, card.points ?? 0).length ? available() : unavailable('当前没有合法的飞跃落点')
    case 'blink': return blinkCells(state, actor).length ? available() : unavailable('附近没有合法的瞬步落点')
    case 'teleport': return teleportCells(state).length ? available() : unavailable('棋盘上没有合法的瞬移落点')
    case 'buildwall': case 'wallet': return adjacentFreeCells(state, actor).length ? available() : unavailable('相邻没有可放置的空白地块')
    case 'tow': return towCandidates(state).length ? available() : unavailable('3格内没有可牵引的其他玩家')
    default: return available()
  }
}

function blockedToolReason(state: GameState, actor: PlayerState, card: ToolInstance): string {
  switch (card.toolId) {
    case 'move': case 'leap': return '只能在行动阶段移动'
    case 'sprint': return '需要先持有移动牌'
    case 'balance': return '制衡需要有效点数和至少2点的移动牌'
    case 'swapGhost': return '棋盘上还没有小幽灵'
    case 'recallGhost': return state.ghost ? '上下左右没有空位可召唤小幽灵' : '棋盘上还没有小幽灵'
    case 'bomb': return state.bombs.some(bomb => bomb.ownerId === actor.id && sameCell(bomb.cell, actor.cell)) ? '脚下已放置了自己的炸药' : '当前不能布置炸药'
    case 'copy': return '还没有其他玩家使用过的工具可复制'
    case 'roll': case 'prepareTow': case 'storm': return '只能在回合开始时使用'
    default: return '当前不满足这张牌的使用条件'
  }
}
