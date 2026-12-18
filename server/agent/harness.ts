import { parsePrivateDecision } from '../modelPrivacy.ts'
import { maskContacts, unsafeText } from '../modelPrivacy.ts'
import { randomUUID } from 'node:crypto'
import { followUpMismatch } from '../../src/agent/tacticalSession.ts'
import { isTacticalMissingDetail, type TacticalMissingDetail, type TacticalRunEvent, type TacticalRunResult, type TacticalRunStatus, type TacticalSource } from '../../src/agent/types.ts'
import { listTacticalActions, noActionHint, parseTacticalSnapshot, type TacticalAction } from '../../src/game/tactical.ts'
import { DIR_LABEL, DIRS, type GameState } from '../../src/game/types.ts'
import { callModel, modelConfig, ModelError, isQuotaErrorCode, type ChatConfig, type ChatMessage, type TokenUsage } from '../providers/chat.ts'
import type { KnowledgeChunk } from '../rag/knowledge.ts'
import { executeTacticalTool, tacticalAnalysisFor, ToolError, validateToolRequest, type TacticalToolContext, type ToolRequest } from './tools.ts'
import { TACTICAL_LIMITS, tacticalSystemPrompt } from './config.ts'

export { TACTICAL_LIMITS } from './config.ts'
export interface TacticalAgentInput { snapshot: unknown; playerId: string; goal: string }
type ModelResult = { content: string; model: string; usage: TokenUsage | null }
export interface TacticalAgentOptions {
  signal?: AbortSignal
  config?: ChatConfig
  chunks?: KnowledgeChunk[]
  /** 注入点仅供本地测试；HTTP客户端不能改变允许工具或预算。 */
  model?: (messages: ChatMessage[], config: ChatConfig, signal: AbortSignal) => Promise<ModelResult>
  executeTool?: (request: ToolRequest, context: TacticalToolContext, signal: AbortSignal) => Promise<unknown>
  limits?: Partial<{ [K in keyof typeof TACTICAL_LIMITS]: number }>
}

class StopError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new ToolError('INVALID_OUTPUT', `当前决策只能包含${keys.join('、')}。请删除其他字段后重试。`)
  }
}
function bounded(value: number | undefined, normal: number, min = 1) {
  return Number.isSafeInteger(value) ? Math.min(normal, Math.max(min, value!)) : normal
}

function clarificationReason(missing: TacticalMissingDetail, actions: readonly TacticalAction[]): string {
  if (missing === 'move_direction') {
    const directions = DIRS.filter(dir => actions.some(action => action.kind === 'move' && action.dir === dir))
    return directions.length
      ? `请补充移动方向。当前移动牌的可用方向有${directions.map(dir => DIR_LABEL[dir]).join('、')}。`
      : '当前移动牌没有可用方向。请更换目标或继续手动出牌。'
  }
  const kind = missing === 'blink_target' ? 'blink' : 'teleport'
  const name = kind === 'blink' ? '瞬步' : '瞬移'
  const example = actions.find(action => action.kind === kind)?.target
  return example
    ? `请补充${name}的目标格坐标，例如 (${example.x}, ${example.y})。示例是当前可选的格子，请输入你想去的位置。`
    : `当前没有可选的${name}目标格。请更换目标或继续手动出牌。`
}

/**
 * 除向下传递AbortSignal，还单独停止等待不遵守signal的Promise。
 * 原生fetch会取消连接；只读工具无法回滚已完成的同步计算，迟到结果会被丢弃。
 */
async function within<T>(operation: (signal: AbortSignal) => Promise<T>, ms: number, signal: AbortSignal | undefined, code: string): Promise<T> {
  if (signal?.aborted) throw new StopError('CANCELLED', '已取消本次战术分析。')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => { controller.abort(); reject(new StopError('CANCELLED', '已取消本次战术分析。')) }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        controller.abort()
        reject(new StopError(code, code === 'TOOL_TIMEOUT' ? '工具执行超过等待时间。' : '战术分析超过等待时间，请继续手动操作。'))
      }, Math.max(1, ms))
      Promise.resolve().then(() => operation(controller.signal)).then(resolve, reject)
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

function isIncompleteSuccessfulResponse(error: unknown): boolean {
  return error instanceof ModelError && error.code === 'INVALID_RESPONSE'
    && error.httpStatus !== undefined && error.httpStatus >= 200 && error.httpStatus < 300
}

function safeError(error: unknown): { code: string; message: string } {
  if (error instanceof ToolError || error instanceof StopError) return { code: error.code, message: error.message }
  if (error instanceof ModelError) {
    const message = error.code === 'NOT_CONFIGURED' ? '战术助手尚未配置模型服务，请继续手动操作。'
      : isQuotaErrorCode(error.code) ? '战术助手的模型额度暂不可用，请继续手动操作。'
      : isIncompleteSuccessfulResponse(error)
        ? '战术助手收到不完整的模型响应，可以重新分析或继续手动操作。'
      : ['TIMEOUT', 'CANCELLED'].includes(error.code) ? '战术分析已停止，请继续手动操作。'
      : '战术助手暂时无法连接模型服务，请继续手动操作。'
    return { code: error.code, message }
  }
  return { code: 'TOOL_FAILED', message: '工具暂时无法完成查询；可修正参数或停止分析。' }
}

function publicToolSummary(name: string, value: unknown): { detail: string; result: unknown } {
  if (!record(value)) return { detail: '工具已返回结果。', result: null }
  if (name === 'observe_board') return { detail: '已读取公开棋盘、本方手牌和对手坐标。', result: {
    phase: value.phase, turnNumber: value.turnNumber, position: value.position, goal: value.goal, distanceToGoal: value.distanceToGoal,
  } }
  if (name === 'list_actions') return { detail: `已查询合法行动，共${value.total ?? 0}个候选。`, result: value }
  if (name === 'inspect_action') return { detail: typeof value.summary === 'string' ? value.summary : '已核对本步行动的结算与风险。', result: value }
  if (name === 'lookup_rules') return { detail: `已查询${Array.isArray(value.sources) ? value.sources.length : 0}条规则来源。`, result: value }
  return { detail: '工具已返回结果。', result: null }
}

/** 单Agent：模型决定工具和候选，Harness负责范围、预算、反馈与验收。没有数据修改工具。 */
export async function runTacticalAgent(input: TacticalAgentInput, options: TacticalAgentOptions = {}): Promise<TacticalRunResult> {
  const started = Date.now(), config = options.config ?? modelConfig()
  const runId = randomUUID()
  const events: TacticalRunEvent[] = []
  let steps = 0, model = config.model, corrections = 0
  let recoveredIncompleteResponse = false
  let usage: TokenUsage | null = null, usageComplete = true
  const consulted = new Map<string, TacticalSource>(), listed = new Set<string>(), inspected = new Set<string>()
  const limits = {
    maxSteps: bounded(options.limits?.maxSteps, TACTICAL_LIMITS.maxSteps),
    modelTimeoutMs: bounded(options.limits?.modelTimeoutMs, TACTICAL_LIMITS.modelTimeoutMs),
    toolTimeoutMs: bounded(options.limits?.toolTimeoutMs, TACTICAL_LIMITS.toolTimeoutMs),
    totalTimeoutMs: bounded(options.limits?.totalTimeoutMs, TACTICAL_LIMITS.totalTimeoutMs),
    maxCorrections: bounded(options.limits?.maxCorrections, TACTICAL_LIMITS.maxCorrections, 0),
  }
  const deadline = started + limits.totalTimeoutMs
  const event = (value: Omit<TacticalRunEvent, 'id' | 'time' | 'step'>) => events.push({ id: events.length + 1, time: new Date().toISOString(), step: steps, ...value })
  const finish = (status: TacticalRunStatus, reason: string, extra: Partial<TacticalRunResult> = {}): TacticalRunResult => {
    event({ kind: 'stop', status: ['awaiting_confirmation', 'no_actions', 'needs_input', 'unsupported'].includes(status) ? 'ok' : 'error', title: '分析结束', detail: reason, durationMs: Date.now() - started })
    return { runId, status, reason, sources: [...consulted.values()], events, steps, elapsedMs: Date.now() - started,
      model, usage: usageComplete ? usage : null, ...extra }
  }
  const checkStop = () => {
    if (options.signal?.aborted) throw new StopError('CANCELLED', '已取消本次战术分析。')
    if (Date.now() >= deadline) throw new StopError('TOTAL_TIMEOUT', '已达到战术分析总时限，请继续手动操作。')
  }
  let snapshot: GameState
  let availableActions: TacticalAction[]
  try {
    checkStop()
    if (!input || typeof input.playerId !== 'string' || !input.playerId || input.playerId.length > 40
      || typeof input.goal !== 'string' || !input.goal.trim() || input.goal.length > 120) {
      throw new ToolError('INVALID_INPUT', '请输入1至120字的战术目标。')
    }
    if (unsafeText(input.goal)) throw new ToolError('INVALID_INPUT', '请移除认证信息或不可见控制字符后重试。')
    try { snapshot = parseTacticalSnapshot(input.snapshot) }
    catch { throw new ToolError('INVALID_INPUT', '当前局面不适合分析，请在投骰和领取奖励完成后重试。') }
    if (snapshot.players[snapshot.activeIndex]?.id !== input.playerId || snapshot.players[snapshot.activeIndex]?.isAI) {
      throw new ToolError('INVALID_INPUT', '只能分析当前真人玩家的行动阶段。')
    }
    availableActions = listTacticalActions(snapshot, input.playerId)
    if (!availableActions.length) return finish('no_actions', noActionHint(snapshot, input.playerId))
  } catch (error) {
    const problem = safeError(error)
    event({ kind: 'validation', status: 'error', title: '局面检查未通过', detail: problem.message, errorCode: problem.code, durationMs: 0 })
    return finish(problem.code === 'CANCELLED' ? 'cancelled' : problem.code === 'TOTAL_TIMEOUT' ? 'timeout' : 'failed', problem.message)
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: tacticalSystemPrompt(limits.maxSteps) },
    { role: 'user', content: JSON.stringify({ task: '为当前真人玩家选择一步行动，等待玩家确认', playerId: input.playerId,
      goal: maskContacts(input.goal.trim()), phase: snapshot.phase, turnNumber: snapshot.turnNumber }) },
  ]
  const context: TacticalToolContext = { snapshot, playerId: input.playerId, chunks: options.chunks }
  const invokeModel: NonNullable<TacticalAgentOptions['model']> = options.model ?? callModel
  const invokeTool = options.executeTool ?? executeTacticalTool
  const sendCorrection = (name: string, error: { code: string; message: string }) => {
    corrections++
    if (corrections > limits.maxCorrections) return false
    messages.push({ role: 'user', content: JSON.stringify({ tool_result: { name, ok: false, error,
      correctionsRemaining: limits.maxCorrections - corrections } }) })
    return true
  }
  try {
    while (steps < limits.maxSteps) {
      checkStop()
      steps++
      const modelStart = Date.now()
      let response: ModelResult
      try {
        const remaining = deadline - Date.now()
        response = await within(signal => invokeModel(messages.map(message => ({ ...message })),
          { ...config, timeoutMs: Math.min(config.timeoutMs, limits.modelTimeoutMs, remaining) }, signal),
        Math.min(limits.modelTimeoutMs, remaining), options.signal, remaining <= limits.modelTimeoutMs ? 'TOTAL_TIMEOUT' : 'MODEL_TIMEOUT')
        checkStop()
        // 同步工作若阻塞事件循环，计时器不能及时触发；结果仍按实际耗时复验后丢弃。
        if (Date.now() - modelStart > limits.modelTimeoutMs) throw new StopError('MODEL_TIMEOUT', '本步模型决策超过等待时间，请继续手动操作。')
        model = response.model
        if (response.usage) {
          usage ??= { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
          usage.prompt_tokens += response.usage.prompt_tokens; usage.completion_tokens += response.usage.completion_tokens; usage.total_tokens += response.usage.total_tokens
        } else usageComplete = false
        event({ kind: 'model', status: 'ok', title: '模型完成一步决策', detail: '已收到结构化决策，正在验证。', durationMs: Date.now() - modelStart })
      } catch (error) {
        usageComplete = false
        const problem = safeError(error)
        const incomplete = isIncompleteSuccessfulResponse(error)
        event({ kind: 'model', status: 'error', title: incomplete ? '模型响应不完整' : '模型调用停止', detail: problem.message,
          errorCode: problem.code, durationMs: Date.now() - modelStart })
        if (incomplete) {
          if (!recoveredIncompleteResponse && steps < limits.maxSteps) {
            checkStop()
            recoveredIncompleteResponse = true
            if (sendCorrection('decision_validation', { code: problem.code,
              message: '上一步没有取得完整决策。请只输出当前一步的完整JSON对象，完成后立即停止生成。' })) continue
          }
          return finish('failed', problem.message)
        }
        const status = problem.code === 'CANCELLED' ? 'cancelled' : /TIMEOUT/.test(problem.code) ? 'timeout' : 'unavailable'
        return finish(status, problem.message)
      }
      messages.push({ role: 'assistant', content: '{}' })
      let toolRequest: ToolRequest | undefined
      const actionStart = Date.now()
      try {
        let decision: unknown
        try {
          decision = parsePrivateDecision(response.content)
          messages[messages.length - 1] = { role: 'assistant', content: JSON.stringify(decision) }
        } catch { throw new ToolError('INVALID_OUTPUT', '输出必须是单个JSON对象。') }
        if (!record(decision)) throw new ToolError('INVALID_OUTPUT', '输出必须是单个JSON对象，不能是数组或工具调用列表。只输出当前一个工具请求对象并等待tool_result，例如：{"type":"tool","name":"list_actions","args":{}}。')
        if (decision.type === 'tool') {
          const { reason, ...fields } = decision
          onlyKeys(fields, ['type', 'name', 'args'])
          if (reason !== undefined && (typeof reason !== 'string' || reason.length > 180)) {
            throw new ToolError('INVALID_OUTPUT', '工具请求的说明必须是180字以内的文字，也可以直接省略。')
          }
          toolRequest = validateToolRequest(fields.name, fields.args)
          // 模型有时额外解释选用工具的原因。只保留已校验的请求，说明不参与执行或后续推理。
          if (reason !== undefined) {
            messages[messages.length - 1] = { role: 'assistant', content: JSON.stringify({ type: 'tool', ...toolRequest }) }
            event({ kind: 'validation', status: 'ok', title: '工具请求已整理', detail: '仅保留已校验的工具和参数。', durationMs: Date.now() - actionStart })
          }
          if (toolRequest.name === 'inspect_action' && !listed.has(toolRequest.args.actionId as string)) {
            throw new ToolError('UNLISTED_ACTION', '请先list_actions查询包含该编号的页面，再调用inspect_action。')
          }
          checkStop()
          const remaining = deadline - Date.now()
          const value = await within(signal => invokeTool(toolRequest!, context, signal),
            Math.min(limits.toolTimeoutMs, remaining), options.signal, remaining <= limits.toolTimeoutMs ? 'TOTAL_TIMEOUT' : 'TOOL_TIMEOUT')
          checkStop()
          if (Date.now() - actionStart > limits.toolTimeoutMs) throw new StopError('TOOL_TIMEOUT', '工具执行超过等待时间，结果已丢弃。')
          // 成功结果才计入验收依据；失败或迟到结果不能使伪造行动/引用通过。
          if (toolRequest.name === 'list_actions' && record(value) && Array.isArray(value.actions)) {
            for (const entry of value.actions) if (record(entry) && typeof entry.actionId === 'string') listed.add(entry.actionId)
          }
          if (toolRequest.name === 'inspect_action') inspected.add(toolRequest.args.actionId as string)
          if (toolRequest.name === 'lookup_rules' && record(value) && Array.isArray(value.sources)) {
            for (const source of value.sources) {
              if (record(source) && typeof source.id === 'string' && typeof source.title === 'string' && typeof source.text === 'string'
                && typeof source.source === 'string' && Array.isArray(source.sourceLines)) consulted.set(source.id, source as unknown as TacticalSource)
            }
          }
          const summary = publicToolSummary(toolRequest.name, value)
          event({ kind: 'tool', status: 'ok', title: `工具：${toolRequest.name}`, ...summary,
            toolName: toolRequest.name, args: toolRequest.args, durationMs: Date.now() - actionStart })
          messages.push({ role: 'user', content: JSON.stringify({ tool_result: { name: toolRequest.name, args: toolRequest.args, ok: true, result: value } }) })
          continue
        }
        if (decision.type === 'stop') {
          const status = decision.status
          let reason: string
          let missing: TacticalMissingDetail | undefined
          if (Object.hasOwn(decision, 'missing')) {
            onlyKeys(decision, ['type', 'status', 'missing'])
            if (status !== 'needs_input') throw new ToolError('INVALID_STOP', '带missing的停止结果必须使用needs_input状态。')
            if (!isTacticalMissingDetail(decision.missing)) {
              throw new ToolError('INVALID_STOP', 'missing只能为move_direction、blink_target或teleport_target。')
            }
            missing = decision.missing
            reason = clarificationReason(missing, availableActions)
          } else {
            onlyKeys(decision, ['type', 'status', 'reason'])
            if ((status !== 'needs_input' && status !== 'unsupported')
              || typeof decision.reason !== 'string' || !decision.reason.trim() || decision.reason.length > 180) {
              throw new ToolError('INVALID_STOP', '停止结果需要needs_input或unsupported状态，以及1至180字的具体说明。')
            }
            reason = decision.reason.trim()
          }
          checkStop()
          event({ kind: 'validation', status: 'ok', title: decision.status === 'needs_input' ? '需要补充目标信息' : '目标超出支持范围',
            detail: '已检查停止结果的状态与字段，不生成行动建议，不消耗手牌。', durationMs: Date.now() - actionStart })
          return finish(status, reason, missing ? { missing } : {})
        }
        if (decision.type !== 'final') throw new ToolError('INVALID_OUTPUT', 'type只能是tool、final或stop。')
        onlyKeys(decision, ['type', 'actionId', 'reason', 'sourceIds'])
        if (typeof decision.actionId !== 'string' || decision.actionId.length > 120
          || typeof decision.reason !== 'string' || !decision.reason.trim() || decision.reason.length > 180
          || !Array.isArray(decision.sourceIds) || decision.sourceIds.length < 1 || decision.sourceIds.length > 3
          || decision.sourceIds.some(id => typeof id !== 'string') || new Set(decision.sourceIds).size !== decision.sourceIds.length) {
          throw new ToolError('INVALID_FINAL', '最终建议需要合法actionId、1至180字reason和1至3个不同的sourceIds。')
        }
        const inspection = tacticalAnalysisFor(context).inspect(decision.actionId)
        if (!inspection || !listed.has(decision.actionId) || !inspected.has(decision.actionId)) {
          throw new ToolError('UNVERIFIED_ACTION', '最终行动必须来自已查询的list_actions，并已通过inspect_action检查。')
        }
        const mismatch = followUpMismatch(input.goal, inspection.action)
        if (mismatch) {
          throw new ToolError('FOLLOW_UP_MISMATCH', `行动不符合玩家的补充选择。玩家要求：${mismatch}请按此条件查询并检查行动，无法满足时停止并说明原因。`)
        }
        const requiredRule = inspection.action.kind === 'move' ? 'move.basic' : `tool.${inspection.action.kind}`
        if (decision.sourceIds.some(id => !consulted.has(id)) || !decision.sourceIds.includes(requiredRule)) {
          throw new ToolError('UNVERIFIED_SOURCE', `引用必须来自实际lookup_rules结果，并包含本行动规则${requiredRule}。`)
        }
        checkStop()
        event({ kind: 'validation', status: 'ok', title: '建议已通过检查', detail: '已复核行动合法性、检查记录和规则来源；等待玩家明确确认。', durationMs: Date.now() - actionStart })
        return finish('awaiting_confirmation', '建议已准备好，确认后才会消耗卡牌并执行这一步。', {
          proposal: { actionId: inspection.action.actionId, label: inspection.action.label, reason: decision.reason.trim(),
            sourceIds: decision.sourceIds as string[], expiresAt: Date.now() + 60000 },
        })
      } catch (error) {
        const problem = safeError(error)
        if (problem.code === 'CANCELLED' || problem.code === 'TOTAL_TIMEOUT') {
          event({ kind: toolRequest ? 'tool' : 'validation', status: 'error', title: '当前步骤已停止',
            detail: problem.message, errorCode: problem.code, toolName: toolRequest?.name, args: toolRequest?.args, durationMs: Date.now() - actionStart })
          return finish(problem.code === 'CANCELLED' ? 'cancelled' : 'timeout', problem.message)
        }
        event({ kind: toolRequest ? 'tool' : 'validation', status: 'error', title: toolRequest ? `工具失败：${toolRequest.name}` : '决策检查未通过',
          detail: problem.message, errorCode: problem.code, toolName: toolRequest?.name, args: toolRequest?.args, durationMs: Date.now() - actionStart })
        if (!sendCorrection(toolRequest?.name ?? 'decision_validation', problem)) {
          return finish('failed', '已达到纠错次数上限，请继续手动操作。')
        }
      }
    }
    return finish('step_limit', `已达到${limits.maxSteps}步分析预算，请缩小目标或继续手动操作。`)
  } catch (error) {
    const problem = safeError(error)
    event({ kind: 'validation', status: 'error', title: '运行限制已触发', detail: problem.message,
      errorCode: problem.code, durationMs: Date.now() - started })
    return finish(problem.code === 'CANCELLED' ? 'cancelled' : /TIMEOUT/.test(problem.code) ? 'timeout' : 'failed', problem.message)
  }
}
