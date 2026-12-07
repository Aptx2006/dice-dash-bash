import { cellKey, type PlayerState } from '../game/types.ts'

export interface PiecePlacement {
  x: number
  z: number
  scale: number
  shared: boolean
}

// 小棋粒的底座外沿。排布间距按这一尺寸留出相邻棋粒和棋格的边界。
export const COMPACT_PIECE_RADIUS = 0.21

export function layoutPlayerPieces(players: readonly Pick<PlayerState, 'id' | 'cell'>[]): Map<string, PiecePlacement> {
  const byCell = new Map<string, string[]>()
  for (const player of players) {
    const key = cellKey(player.cell)
    const occupants = byCell.get(key)
    if (occupants) occupants.push(player.id)
    else byCell.set(key, [player.id])
  }

  const placements = new Map<string, PiecePlacement>()
  for (const occupants of byCell.values()) {
    const shared = occupants.length > 1
    const columns = occupants.length <= 4 ? 2 : 3
    const rows = Math.ceil(occupants.length / columns)
    const scale = columns === 2 ? 1 : 0.7
    const spacing = columns === 2 ? 0.46 : 0.31
    occupants.forEach((id, index) => {
      const row = Math.floor(index / columns)
      const rowLength = Math.min(columns, occupants.length - row * columns)
      placements.set(id, {
        x: (index % columns - (rowLength - 1) / 2) * spacing,
        z: (row - (rows - 1) / 2) * spacing,
        scale,
        shared,
      })
    })
  }
  return placements
}
