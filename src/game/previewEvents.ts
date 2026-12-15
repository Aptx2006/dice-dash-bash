import type { GameState } from './types.ts'

/** 仅用于清空历史记录后执行的单步推演。 */
export function respawnSummary(state: GameState, playerId: string) {
  const ids = new Set(state.logs.flatMap(({ event }) => event?.kind === 'respawn' ? [event.playerId] : []))
  const others = state.players.flatMap((player, index) =>
    player.id !== playerId && ids.has(player.id) ? [`${index + 1}号对手回到出生点`] : [])
  return { reset: ids.has(playerId), others }
}
