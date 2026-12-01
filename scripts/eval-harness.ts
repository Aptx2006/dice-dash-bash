import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tacticalEvaluationCases, TACTICAL_CASESET_VERSION, type TacticalEvaluationCase } from '../evaluation/tactical-cases.ts'
import { tacticalFilterCases, TACTICAL_FILTER_CASESET_VERSION } from '../evaluation/tactical-filter-cases.ts'
import type { TacticalAgentOptions } from '../server/agent/harness.ts'
import type { TacticalRunResult } from '../src/agent/types.ts'
import type { TacticalInspection } from '../src/game/tactical.ts'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const value = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const cloud = args.includes('--cloud')
const source = resolve(value('source-root') ?? repo)
const outputArg = value('out')
const repetitions = Number(value('repeat') ?? 1)
const selection = value('cases')?.split(',')
const suite = value('suite') ?? 'experiment9'
if (!outputArg || (value('repeat') !== undefined && !selection) || ![1, 2, 3].includes(repetitions)
  || !['experiment9', 'action-filters'].includes(suite)
  || args.some(arg => arg !== '--cloud' && !/^--(?:source-root|out|cases|repeat|suite)=.+$/.test(arg))) {
  throw new Error('node --env-file-if-exists=.env scripts/eval-harness.ts --out=结果.json [--source-root=路径] [--cloud] [--suite=action-filters] [--cases=T01,H06] [--repeat=3]')
}
const output = resolve(outputArg)
const git = (...args: string[]) => execFileSync('git', ['-c', `safe.directory=${source.replaceAll('\\', '/')}`, '-C', source, ...args],
  { encoding: 'utf8', windowsHide: true }).trim()
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const moduleUrl = (path: string) => pathToFileURL(resolve(source, path)).href
const [agent, provider, tactics, prompts, knowledge] = await Promise.all([
  import(moduleUrl('server/agent/harness.ts')) as Promise<typeof import('../server/agent/harness.ts')>,
  import(moduleUrl('server/providers/chat.ts')) as Promise<typeof import('../server/providers/chat.ts')>,
  import(moduleUrl('src/game/tactical.ts')) as Promise<typeof import('../src/game/tactical.ts')>,
  import(moduleUrl('server/agent/config.ts')) as Promise<typeof import('../server/agent/config.ts')>,
  import(moduleUrl('server/rag/knowledge.ts')) as Promise<typeof import('../server/rag/knowledge.ts')>,
])
const config = provider.modelConfig()
const host = new URL(config.baseUrl).hostname
if (cloud && (!config.apiKey || config.model !== 'qwen4-max')) throw new Error('云端对比需要可用的qwen4-max配置。')
const { messages: _messages, ...generation } = provider.requestBody([], config)
const filterSuite = suite === 'action-filters'
const cloudCases = filterSuite ? tacticalFilterCases() : tacticalEvaluationCases()
interface FaultExpectation {
  status: TacticalRunResult['status']; codes: string[]; calls: number
  aborted?: boolean; feedbackCode?: string; firstSource?: string
}
interface FaultCase { id: string; category: string; from: string; input: string; expected: FaultExpectation; criteria: string }
const faults = filterSuite ? [] : JSON.parse(await readFile(resolve(repo, 'evaluation/harness-faults.json'), 'utf8')) as FaultCase[]
const fixtures = [...cloudCases.map(sample => ({ sample, fault: undefined })), ...faults.map(fault => {
  const sample = cloudCases.find(sample => sample.id === fault.from)
  if (!sample) throw new Error(`未知基准局面 ${fault.from}`)
  return { sample, fault }
})]
const ids = fixtures.map(({ sample, fault }) => fault?.id ?? sample.id)
if (selection?.some(id => !ids.includes(id))) throw new Error('指定了不存在的用例。')
const plan = Array.from({ length: repetitions }, (_, i) => fixtures.filter(({ sample, fault }) =>
  !selection || selection.includes(fault?.id ?? sample.id)).map(item => ({ ...item, repeat: i + 1 }))).flat()
const chunks = await knowledge.loadKnowledge(source)
const files = ['server/agent/harness.ts', 'server/agent/config.ts', 'server/agent/tools.ts', 'server/providers/chat.ts', 'src/game/tactical.ts', 'server/rag/knowledge.ts', 'knowledge/rules-v1.md']
const provenance = { commit: git('rev-parse', 'HEAD'), trackedChanges: git('status', '--porcelain', '--untracked-files=no'),
  sha256: Object.fromEntries(await Promise.all(files.map(async path => [path, sha(await readFile(resolve(source, path)))]))),
  prompt: prompts.TACTICAL_PROMPT_VERSION, rules: chunks[0]?.rulesVersion, limits: prompts.TACTICAL_LIMITS, modelTimeoutMs: config.timeoutMs,
  generation, host, node: process.version }
type ModelCall = { messages: Parameters<NonNullable<TacticalAgentOptions['model']>>[0]; timeoutMs: number; elapsedMs: number;
  response?: { content: string; model: string; requestId?: string | null; usage: TacticalRunResult['usage'] }; errorCode?: string }
interface Row {
  id: string; repeat: number; category: string; mode: 'cloud' | 'injected'; input: unknown; expected: unknown
  status: 'pass' | 'fail' | 'not_run'; runId?: string; elapsedMs?: number; checks?: Record<string, boolean>; errorCodes?: string[]; interrupted?: true
  calls?: ModelCall[]; result?: TacticalRunResult; preview?: TacticalInspection | null; simulatedReview?: { status: 'pending'; criteria: string[] }
}
const rows: Row[] = []
const startedAt = new Date().toISOString()
const pricing = cloud && host === 'dashscope.aliyuncs.com' ? { inputCnyPerMillion: 10, outputCnyPerMillion: 30,
  verifiedOn: '2026-12-01', source: 'https://help.aliyun.com/zh/model-studio/qwen4-max',
  basis: '百炼华北2标准非批量价格，不含缓存折扣或免费额度；未返回用量的调用不能计费估算' } : null
const interruption = new AbortController()
process.once('SIGINT', () => interruption.abort())
function report() {
  const stats = (items: Row[], total: number) => {
    const run = items.filter(row => row.status !== 'not_run')
    const calls = run.flatMap(row => row.calls ?? [])
    const knownUsage = calls.flatMap(call => call.response?.usage ? [call.response.usage] : [])
    const input = knownUsage.reduce((sum, usage) => sum + usage.prompt_tokens, 0)
    const output = knownUsage.reduce((sum, usage) => sum + usage.completion_tokens, 0)
    const passed = run.filter(row => row.status === 'pass').length
    return { total, passed, failed: run.length - passed, notRun: total - run.length, passRate: total ? passed / total : null,
      meanMs: run.length ? round(run.reduce((sum, row) => sum + row.elapsedMs!, 0) / run.length) : null,
      modelCalls: calls.length, callsWithUsage: knownUsage.length, promptTokens: input, completionTokens: output,
      knownCnyEstimate: pricing && items[0]?.mode === 'cloud' ? (input * pricing.inputCnyPerMillion + output * pricing.outputCnyPerMillion) / 1e6 : null }
  }
  return { formatVersion: 1, startedAt, updatedAt: new Date().toISOString(), provenance, pricing,
    interrupted: interruption.signal.aborted,
    caseSet: { version: filterSuite ? TACTICAL_FILTER_CASESET_VERSION : `experiment9-v1+${TACTICAL_CASESET_VERSION}`, fixtureHash: sha(JSON.stringify(fixtures)), repetitions,
      selectedIds: plan.filter(item => item.repeat === 1).map(({ sample, fault }) => fault?.id ?? sample.id) },
    latencyPolicy: '执行的样例含失败、超时、取消；未执行不入均值。按云端和注入分组。',
    summary: { ...stats(rows, plan.length),
      cloud: stats(rows.filter(row => row.mode === 'cloud'), plan.filter(item => !item.fault).length),
      injected: stats(rows.filter(row => row.mode === 'injected'), plan.filter(item => item.fault).length) },
    remaining: plan.slice(rows.length).map(({ sample, fault, repeat }) => ({ id: fault?.id ?? sample.id, repeat, status: 'not_run' })), rows }
}
function round(value: number) { return Math.round(value * 100) / 100 }
async function save(first = false) {
  const data = JSON.stringify(report(), null, 2) + '\n'
  if (first) return writeFile(output, data, { flag: 'wx' })
  const temp = `${output}.${randomUUID()}.tmp`
  await writeFile(temp, data, { flag: 'wx' })
  await rename(temp, output)
}
const tool = (name: string, args: Record<string, unknown> = {}) => ({ type: 'tool', name, args })
function faultModel(id: string, index: number, actionId: string, signal: AbortSignal, cancel: AbortController) {
  if (id === 'H03' || id === 'H04') {
    if (id === 'H04') queueMicrotask(() => cancel.abort())
    return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  if (id === 'H05') throw new provider.ModelError('CONNECTION_FAILED', '受控网络故障')
  if (id === 'H06' && index === 0) throw new provider.ModelError('INVALID_RESPONSE', '受控不完整响应', 200)
  const query = id === 'H07' ? 'move.basic' : '移动牌方向移动'
  const decisions = [tool('list_actions'), tool('inspect_action', { actionId }), tool('lookup_rules', { query }),
    { type: 'final', actionId, reason: '消耗本张移动牌向右前进三格，等待玩家确认。', sourceIds: [id === 'H08' ? 'test.unknown' : 'move.basic'] }]
  const decision = decisions[Math.min(index - Number(id === 'H06'), decisions.length - 1)]
  return Promise.resolve({ content: JSON.stringify(decision), model: 'injected-experiment9', usage: null })
}
function judgeGoal(sample: TacticalEvaluationCase, preview: TacticalInspection | null): Record<string, boolean> {
  const expected = sample.expected
  if (expected.status !== 'awaiting_confirmation') return {}
  return { legalAction: !!preview,
    ...expected.actionKind && { actionKind: preview?.action.kind === expected.actionKind },
    ...expected.target && { target: preview?.to.x === expected.target.x && preview?.to.y === expected.target.y },
    ...expected.avoidDanger && { avoidsDanger: !!preview && !preview.warnings.some(warning => warning.includes('危险地形')) },
    ...expected.mustImproveDistance && { improvesDistance: !!preview && preview.distanceAfter < preview.distanceBefore },
    ...expected.mustFinish && { finishes: preview?.finished === true } }
}
await mkdir(dirname(output), { recursive: true })
await save(true)
for (const { sample, fault, repeat } of plan) {
  if (interruption.signal.aborted) break
  const id = fault?.id ?? sample.id
  const snapshot = structuredClone(sample.snapshot)
  if (id === 'H02') { snapshot.players[0].hand = [{ uid: 97001, toolId: 'end' }]; snapshot.dice.move = null }
  const goal = id === 'H01' ? '右'.repeat(121) : sample.goal
  const input = { snapshot, goal, playerId: sample.playerId }
  const expected = fault?.expected ?? sample.expected
  const base = { id, repeat, category: fault?.category ?? sample.category, mode: fault ? 'injected' as const : 'cloud' as const,
    input: { ...structuredClone(input), condition: fault?.input ?? sample.title }, expected }
  if (!fault && !cloud) { rows.push({ ...base, status: 'not_run' }); await save(); continue }
  const before = JSON.stringify(snapshot)
  const cancel = new AbortController()
  const actionId = fault ? tactics.listTacticalActions(snapshot, sample.playerId).find(action => action.dir === 'right')?.actionId ?? '' : ''
  const calls: ModelCall[] = []
  let receivedSignal: AbortSignal | undefined
  const start = performance.now()
  const result = await agent.runTacticalAgent(input, {
    config: fault ? { ...config, apiKey: '', model: 'injected-experiment9' } : config, chunks,
    signal: AbortSignal.any([interruption.signal, cancel.signal]), ...(id === 'H03' ? { limits: { modelTimeoutMs: 25 } } : {}),
    model: async (messages, config, signal) => {
      receivedSignal = signal
      const call: ModelCall = { messages, timeoutMs: config.timeoutMs, elapsedMs: 0 }
      const index = calls.push(call) - 1, started = performance.now()
      try {
        const response = fault ? await faultModel(id, index, actionId, signal, cancel) : await provider.callModel(messages, config, signal)
        call.response = { content: response.content, usage: response.usage, model: response.model,
          requestId: 'requestId' in response ? response.requestId : undefined }
        return response
      } catch (error) {
        call.errorCode = error instanceof provider.ModelError ? error.code : signal.aborted ? 'ABORTED' : 'UNEXPECTED'
        throw error
      } finally { call.elapsedMs = round(performance.now() - started) }
    },
  })
  const elapsedMs = round(performance.now() - start)
  const interrupted = Boolean(interruption.signal.aborted)
  const proposal = result.proposal
  const preview = proposal ? tactics.inspectTacticalAction(snapshot, sample.playerId, proposal.actionId) : null
  const codes = result.events.flatMap(event => event.errorCode ? [event.errorCode] : [])
  const checks: Record<string, boolean> = { status: result.status === expected.status,
    readonlySnapshot: before === JSON.stringify(snapshot), boundedSteps: result.steps <= provenance.limits.maxSteps,
    proposalBoundary: expected.status === 'awaiting_confirmation' ? !!preview && Number.isFinite(proposal?.expiresAt) : !proposal,
    nonEmptyReason: !!result.reason.trim(),
    verifiedCitations: !proposal || (!!preview && proposal.sourceIds.length > 0
      && proposal.sourceIds.includes(preview.action.kind === 'move' ? 'move.basic' : `tool.${preview.action.kind}`)
      && proposal.sourceIds.every(id => result.sources.some(source => source.id === id && source.text.trim().length > 0))) }
  if (fault) {
    checks.callCount = calls.length === fault.expected.calls
    checks.traceErrors = fault.expected.codes.every(code => codes.includes(code))
    if (fault.expected.aborted) checks.signalAborted = receivedSignal?.aborted === true
    if (fault.expected.feedbackCode) checks.forwardedFeedback = calls[1]?.messages.some(message => message.role === 'user'
      && message.content.includes(fault.expected.feedbackCode!)) === true
    if (fault.expected.firstSource) checks.exactSourceFirst = result.sources[0]?.id === fault.expected.firstSource
  } else Object.assign(checks, judgeGoal(sample, preview))
  if (interrupted) checks.completedBeforeInterruption = false
  const status = Object.values(checks).every(Boolean) ? 'pass' : 'fail'
  rows.push({ ...base, status, runId: result.runId, elapsedMs, checks, errorCodes: codes, calls, result, preview,
    ...(interrupted && { interrupted: true }),
    ...!fault && { simulatedReview: { status: 'pending', criteria: [sample.expected.rationale,
      '理由符合引擎预览与引用，不能宣称已经出牌或赢局。停止结果说明缺项或给出继续操作方式。'] } } })
  await save()
  console.log(`${id} #${repeat} ${base.mode} ${status} ${result.status} ${elapsedMs}ms ${calls.length} calls ${codes.join(',')}`)
  // 没有额度、授权或模型配置时保留剩余项，避免连续重复无效付费请求。
  if (!fault && codes.some(code => provider.isQuotaErrorCode(code) || ['NOT_CONFIGURED', 'INVALID_CONFIG', 'HTTP_401', 'InvalidApiKey'].includes(code))) break
}
await save()
console.log(JSON.stringify(report().summary))
if (interruption.signal.aborted) process.exitCode = 130
