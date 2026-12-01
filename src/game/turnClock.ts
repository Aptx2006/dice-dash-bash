import type { GameState } from './types.ts'

export const LOCAL_TURN_SECONDS = 75
export const LOCAL_REWARD_SECONDS = 30

/** 服务端时间和演出保留期共同决定联机回合可用时间。 */
export function remoteTurnRemainingMs(deadlineAt: number | null, timerHoldUntil: number | null, serverNow: number): number | null {
  return deadlineAt === null ? null : Math.max(0, deadlineAt - Math.max(serverNow, timerHoldUntil ?? 0))
}

/** 本地离线期间暂停；奖励选择与原回合分别保存剩余时间。 */
export interface LocalClockSnapshot {
  turnNumber: number
  turnPlayerId: string
  turnSeconds: number
  rewardUid?: number
  rewardSeconds?: number
}
type ClockView = { seconds: number; maximum: number; kind: 'turn' | 'reward'; playerId: string; expired: boolean }
const integer = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
function baseClock(value: unknown, state: GameState): value is LocalClockSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return !Object.keys(v).some(key => !['turnNumber', 'turnPlayerId', 'turnSeconds', 'rewardUid', 'rewardSeconds'].includes(key))
    && v.turnNumber === state.turnNumber && v.turnPlayerId === state.players[state.activeIndex]?.id
    && integer(v.turnSeconds, 0, LOCAL_TURN_SECONDS)
    && (v.rewardUid === undefined || integer(v.rewardUid, 1, 1_000_000_000))
    && (v.rewardSeconds === undefined || integer(v.rewardSeconds, 0, LOCAL_REWARD_SECONDS))
}

export function isLocalClockSnapshot(value: unknown, state: GameState): value is LocalClockSnapshot {
  if (!baseClock(value, state)) return false
  const reward = !state.finished ? state.pendingReward : undefined
  return reward ? value.rewardUid === reward.options[0]?.uid && integer(value.rewardSeconds, 0, LOCAL_REWARD_SECONDS)
    : value.rewardUid === undefined && value.rewardSeconds === undefined
}

/** sync只衔接阶段，不重置原回合；tick每次最多扣一秒，不操作规则状态。 */
export function createLocalTurnClock(state: GameState, legacySeconds = LOCAL_TURN_SECONDS, saved?: LocalClockSnapshot) {
  const legacy = integer(legacySeconds, 0, LOCAL_TURN_SECONDS) ? legacySeconds : LOCAL_TURN_SECONDS
  let value: LocalClockSnapshot = {
    turnNumber: state.turnNumber, turnPlayerId: state.players[state.activeIndex]!.id,
    turnSeconds: baseClock(saved, state) ? saved.turnSeconds : saved ? LOCAL_TURN_SECONDS : legacy,
  }
  if (state.pendingReward && !state.finished) {
    // 联机观察者收到的奖励选项为空；远端时钟由服务端控制，不推测隐藏牌号。
    value.rewardUid = state.pendingReward.options[0]?.uid ?? 0
    value.rewardSeconds = baseClock(saved, state) && saved.rewardUid === value.rewardUid && saved.rewardSeconds !== undefined
      ? saved.rewardSeconds : saved ? LOCAL_REWARD_SECONDS : Math.min(LOCAL_REWARD_SECONDS, legacy)
  }
  function sync(current: GameState): ClockView {
    const active = current.players[current.activeIndex]!
    if (value.turnNumber !== current.turnNumber || value.turnPlayerId !== active.id) {
      value = { turnNumber: current.turnNumber, turnPlayerId: active.id, turnSeconds: LOCAL_TURN_SECONDS }
    }
    const reward = !current.finished ? current.pendingReward : undefined
    if (reward) {
      const uid = reward.options[0]?.uid ?? 0
      if (value.rewardUid !== uid) { value.rewardUid = uid; value.rewardSeconds = LOCAL_REWARD_SECONDS }
      return { seconds: value.rewardSeconds!, maximum: LOCAL_REWARD_SECONDS, kind: 'reward', playerId: reward.playerId, expired: value.rewardSeconds === 0 }
    }
    delete value.rewardUid; delete value.rewardSeconds
    return { seconds: value.turnSeconds, maximum: LOCAL_TURN_SECONDS, kind: 'turn', playerId: active.id, expired: value.turnSeconds === 0 }
  }
  function tick(current: GameState, paused = false): ClockView {
    const view = sync(current)
    const owner = current.players.find(player => player.id === view.playerId)
    if (!current.finished && current.mechanisms.turnTimer && !paused && owner && !owner.isAI) {
      if (view.kind === 'reward') value.rewardSeconds = Math.max(0, value.rewardSeconds! - 1)
      else value.turnSeconds = Math.max(0, value.turnSeconds - 1)
    }
    return sync(current)
  }
  return { sync, tick, snapshot: (): LocalClockSnapshot => ({ ...value }) }
}
