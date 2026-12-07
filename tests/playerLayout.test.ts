import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPACT_PIECE_RADIUS, layoutPlayerPieces } from '../src/rendering/playerLayout.ts'

test('2至8名玩家共用棋格时，各棋粒隔开且底座都留在棋格内', () => {
  for (let count = 2; count <= 8; count++) {
    const players = Array.from({ length: count }, (_, index) => ({ id: `seat-${index + 1}`, cell: { x: 0, y: 9 } }))
    const placements = layoutPlayerPieces(players)
    assert.deepEqual([...placements.keys()], players.map(player => player.id))
    const pieces = [...placements.values()]
    for (const [index, piece] of pieces.entries()) {
      assert.equal(piece.shared, true)
      const radius = COMPACT_PIECE_RADIUS * piece.scale
      assert.ok(Math.max(Math.abs(piece.x), Math.abs(piece.z)) + radius < 0.5)
      for (const other of pieces.slice(index + 1)) {
        const separation = Math.hypot(piece.x - other.x, piece.z - other.z)
        assert.ok(separation > radius + COMPACT_PIECE_RADIUS * other.scale)
      }
    }
  }
})

test('不同棋格独立排列，离开后单独的棋子回到格心', () => {
  const players = [
    { id: 'a', cell: { x: 3, y: 8 } }, { id: 'b', cell: { x: 3, y: 8 } },
    { id: 'c', cell: { x: 4, y: 8 } }, { id: 'd', cell: { x: 4, y: 8 } },
  ]
  const before = layoutPlayerPieces(players)
  assert.deepEqual(before.get('a'), before.get('c'))
  assert.deepEqual(before.get('b'), before.get('d'))
  players[0]!.cell.y = 7
  const after = layoutPlayerPieces(players)
  assert.deepEqual(after.get('a'), { x: 0, z: 0, scale: 1, shared: false })
  assert.deepEqual(after.get('b'), after.get('a'))
  assert.deepEqual(after.get('c'), before.get('c'))
  assert.deepEqual(after.get('d'), before.get('d'))
})
