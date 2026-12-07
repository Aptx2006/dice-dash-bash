export type TacticalRunStatus = 'awaiting_confirmation' | 'no_actions' | 'needs_input' | 'unsupported' | 'unavailable' | 'failed' | 'step_limit' | 'timeout' | 'cancelled'
export type TacticalMissingDetail = 'move_direction' | 'blink_target' | 'teleport_target'

export function isTacticalMissingDetail(value: unknown): value is TacticalMissingDetail {
  return value === 'move_direction' || value === 'blink_target' || value === 'teleport_target'
}

export interface TacticalSource {
  id: string
  title: string
  text: string
  source: string
  sourceLines: [number, number]
}

export interface TacticalProposal {
  actionId: string
  label: string
  reason: string
  sourceIds: string[]
  /** 仅为建议有效期；前端执行仍须比较请求时的原局面并重新检查合法性。 */
  expiresAt: number
}

export interface TacticalRunEvent {
  id: number
  time: string
  step: number
  kind: 'model' | 'tool' | 'validation' | 'stop'
  status: 'ok' | 'error'
  title: string
  detail: string
  durationMs: number
  toolName?: string
  args?: Record<string, unknown>
  result?: unknown
  errorCode?: string
}

export interface TacticalRunResult {
  runId: string
  status: TacticalRunStatus
  reason: string
  /** 仅在结构化追问中返回。选项由当前局面的合法行动提供。 */
  missing?: TacticalMissingDetail
  proposal?: TacticalProposal
  sources: TacticalSource[]
  events: TacticalRunEvent[]
  steps: number
  elapsedMs: number
  model: string
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null
}
