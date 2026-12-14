import type { TacticalAction } from '../game/tactical.ts'
import { DIR_LABEL } from '../game/types.ts'

export const TACTICAL_PAGE_WAIT_MS = 50_000
export const TACTICAL_TURN_RESERVE_MS = 5_000
export const TACTICAL_GOAL_MAX_LENGTH = 120

export function tacticalFollowUpGoal(original: string, choice: TacticalAction): string {
  if (choice.kind === 'move' && choice.dir) return `${original} 补充移动方向向${DIR_LABEL[choice.dir]}。`
  if ((choice.kind === 'blink' || choice.kind === 'teleport') && choice.target) {
    const tool = choice.kind === 'blink' ? '瞬步' : '瞬移'
    return `${original} 补充${tool}目标格为(${choice.target.x}, ${choice.target.y})。`
  }
  return original
}

/** 只识别补充表单生成的末尾句子。再次补充时以最后一次为准。 */
export function followUpMismatch(goal: string, action: TacticalAction): string | undefined {
  const suffix = goal.trim().match(/ 补充(?:移动方向向[上下左右]|(?:瞬步|瞬移)目标格为\(\d+, \d+\))。$/u)?.[0]
  if (suffix && tacticalFollowUpGoal('', action) !== suffix) return suffix.trim()
}

/** 留出操作时间。null 表示对局没有回合期限。 */
export function tacticalWaitMs(turnRemainingMs: number | null): number {
  return turnRemainingMs === null ? TACTICAL_PAGE_WAIT_MS
    : Math.max(0, Math.min(TACTICAL_PAGE_WAIT_MS, turnRemainingMs - TACTICAL_TURN_RESERVE_MS))
}

/** 确认时间以建议和当前回合中先结束的期限为准。 */
export function tacticalConfirmationSeconds(expiresAt: number, now: number, turnRemainingMs: number | null): number {
  const validity = expiresAt - now
  return Math.max(0, Math.ceil(Math.min(validity, turnRemainingMs ?? validity) / 1000))
}

/** A request is bound to the exact goal and board it was started for. */
export interface TacticalRequestSession {
  readonly goal: string
  readonly snapshotKey: string
  readonly signal: AbortSignal
  abort: () => void
}

/**
 * Owns the UI's one active analysis. Superseding/cancelling a request revokes its
 * right to update the UI even when the underlying transport ignores abort.
 * A transport abort alone retains ownership; a UI deadline must explicitly
 * expire the request, revoke ownership, and show its timeout without awaiting transport.
 */
export function createTacticalSession() {
  let current: TacticalRequestSession | null = null

  function cancel() {
    const previous = current
    current = null
    previous?.abort()
  }

  return {
    begin(goal: string, snapshotKey: string): TacticalRequestSession {
      cancel()
      const controller = new AbortController()
      const request = Object.freeze({ goal, snapshotKey, signal: controller.signal, abort: () => controller.abort() })
      current = request
      return request
    },
    owns(request: TacticalRequestSession): boolean { return current === request },
    expire(request: TacticalRequestSession): boolean {
      if (current !== request) return false
      cancel()
      return true
    },
    finish(request: TacticalRequestSession): boolean {
      if (current !== request) return false
      current = null
      return true
    },
    cancel,
  }
}

/** Only known status codes become user-facing text; never display an arbitrary server error. */
export function tacticalFailureMessage(error: unknown, timedOut = false): string {
  if (timedOut) return '分析等待超时，你可以重试或继续自己出牌。'
  const details = error && typeof error === 'object' ? error as { code?: unknown; status?: unknown; message?: unknown } : {}
  if (details.code === 'RATE_LIMIT' || details.status === 429 || details.message === 'rate-limit') return '分析请求较多，请稍后重试或继续自己出牌。'
  if (details.code === 'STALE_STATE' || details.code === 'TURN_EXPIRED') return '局面或回合已经更新，请按最新画面重新分析。'
  if (details.code === 'RECOVERING') return '房间正在恢复连接，恢复后可以重新分析。'
  if (details.code === 'INVALID_SESSION' || details.status === 401) return '房间身份已失效，请重新加入后再分析。'
  if (typeof details.message === 'string' && ['invalid-response', 'invalid-proposal', 'invalid-source', 'invalid-event', 'invalid-usage', 'invalid-clarification'].includes(details.message)) {
    return '建议数据未通过检查，请重新分析或继续自己出牌。'
  }
  return '暂时无法取得战术建议，你仍然可以继续正常出牌。'
}
