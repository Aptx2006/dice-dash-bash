import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { tacticalEvaluationCases, TACTICAL_CASESET_VERSION, type TacticalEvaluationCase } from '../evaluation/tactical-cases.ts'
import type { TacticalRunResult } from '../src/agent/types.ts'
import type { TacticalInspection } from '../src/game/tactical.ts'
import type { GameState } from '../src/game/types.ts'
import type { ChatMessage, TokenUsage } from '../server/providers/chat.ts'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const value = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const allowed = ['source-root', 'label', 'out', 'case']
if (args.some(arg => !['--cloud', '--resume'].includes(arg) && !allowed.some(name => arg.startsWith(`--${name}=`)))
  || allowed.some(name => args.filter(arg => arg.startsWith(`--${name}=`)).length > 1)) {
  throw new Error('用法：node --env-file-if-exists=.env scripts/eval-tactics.ts [--cloud] [--source-root=目录] [--label=版本] [--case=T01] [--out=文件] [--resume]')
}

const sourceRoot = resolve(value('source-root') || projectRoot)
const label = value('label') || 'working-tree'
if (!/^[a-zA-Z0-9._-]{1,80}$/.test(label)) throw new Error('label只允许1—80个字母、数字、点、下划线或短横线。')
const cloud = args.includes('--cloud')
const out = resolve(value('out') || resolve(projectRoot, `docs/experiment7/results/${label}-${cloud ? 'cloud' : 'rules'}.json`))
const samples = tacticalEvaluationCases().filter(sample => !value('case') || sample.id === value('case'))
if (!samples.length) throw new Error('未找到指定样例。')

// 只有明确传入的本地源码目录参与执行。评测集固定来自当前仓库，两个版本使用同一份输入。
const [agent, tactical, provider, fallback] = await Promise.all([
  import(pathToFileURL(resolve(sourceRoot, 'server/agent/harness.ts')).href) as Promise<typeof import('../server/agent/harness.ts')>,
  import(pathToFileURL(resolve(sourceRoot, 'src/game/tactical.ts')).href) as Promise<typeof import('../src/game/tactical.ts')>,
  import(pathToFileURL(resolve(sourceRoot, 'server/providers/chat.ts')).href) as Promise<typeof import('../server/providers/chat.ts')>,
  import(pathToFileURL(resolve(sourceRoot, 'src/agent/opponentController.ts')).href) as Promise<typeof import('../src/agent/opponentController.ts')>,
])
const config = provider.modelConfig()
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fixtureHash = digest(samples)
const hashes: Record<string, string> = {}
for (const file of ['server/agent/harness.ts', 'server/agent/config.ts', 'server/agent/tools.ts', 'server/providers/chat.ts',
  'src/game/tactical.ts', 'knowledge/rules-v1.md']) {
  try { hashes[file] = createHash('sha256').update(await readFile(resolve(sourceRoot, file))).digest('hex') }
  catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error }
}
function gitValue(command: string[]) {
  try { return execFileSync('git', ['-c', `safe.directory=${sourceRoot.replaceAll('\\', '/')}`, '-C', sourceRoot, ...command],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
}
function endpoint(baseUrl: string) {
  try { const url = new URL(baseUrl); return `${url.protocol}//${url.host}${url.pathname}` } catch { return 'invalid-config' }
}
const generation = provider.requestBody([], config)
interface ModelCallRecord {
  startedAt: string
  elapsedMs: number
  request: { messages: ChatMessage[]; model: string; temperature: number; max_tokens: number; response_format: unknown; enable_thinking?: boolean }
  response?: { content: string; model: string; usage: TokenUsage | null; requestId: string | null }
  error?: { code: string }
}
interface Judgment { passed: boolean; checks: Record<string, boolean>; reasons: string[] }
interface CaseRecord {
  id: string; category: TacticalEvaluationCase['category']; title: string; goal: string
  synthetic: true; snapshot: GameState; snapshotHash: string; expected: TacticalEvaluationCase['expected']
  baseline: { method: 'fixed-rule-selection'; actionId: string | null; elapsedMs: number; preview: TacticalInspection | null; judgment: Judgment }
  agent: { requested: boolean; result: TacticalRunResult | null; preview: TacticalInspection | null; elapsedMs: number | null
    calls: ModelCallRecord[]; judgment: Judgment | null; sourceCheck: boolean | null; snapshotUnchanged: boolean
    manualReview: { status: 'pending'; criteria: string[] } }
}
interface EvaluationRun {
  formatVersion: 1; createdAt: string; updatedAt: string; label: string; cloud: boolean
  caseSetVersion: string; fixtureHash: string; source: { gitCommit: string | null; trackedChanges: string | null; fileSha256: Record<string, string> }
  model: { name: string; endpoint: string; generation: Record<string, unknown> }
  scope: string; summary: Record<string, unknown>; cases: CaseRecord[]
}
const now = new Date().toISOString()
let run: EvaluationRun = {
  formatVersion: 1, createdAt: now, updatedAt: now, label, cloud, caseSetVersion: TACTICAL_CASESET_VERSION, fixtureHash,
  source: { gitCommit: gitValue(['rev-parse', 'HEAD']), trackedChanges: gitValue(['diff', '--name-only']), fileSha256: hashes },
  model: { name: config.model, endpoint: endpoint(config.baseUrl), generation: {
    temperature: generation.temperature, max_tokens: generation.max_tokens, stream: generation.stream,
    response_format: generation.response_format, ...('enable_thinking' in generation ? { enable_thinking: generation.enable_thinking } : {}),
  } },
  scope: '固定合成棋局的单步目标符合性、合法性、边界处理及分析成本。模型调用真实；不执行玩家行动，不证明全局最优或整局胜率。规则基线不理解用户自然语言目标。',
  summary: {}, cases: [],
}
if (args.includes('--resume')) {
  const previous = JSON.parse(await readFile(out, 'utf8')) as EvaluationRun
  if (previous.formatVersion !== 1 || previous.label !== label || previous.cloud !== cloud || previous.fixtureHash !== fixtureHash
    || digest(previous.source.fileSha256) !== digest(hashes) || digest(previous.model) !== digest(run.model)) {
    throw new Error('已有结果与当前版本、输入或配置不同，拒绝混合记录。请另设out或重新运行。')
  }
  run = previous
} else {
  try { await readFile(out); throw new Error('结果文件已存在；请使用新out或明确--resume，不覆盖历史证据。') }
  catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error }
}

function round(value: number) { return Math.round(value * 1000) / 1000 }
function judge(sample: TacticalEvaluationCase, status: string, preview: TacticalInspection | null, unchanged = true): Judgment {
  const checks: Record<string, boolean> = { expectedStatus: status === sample.expected.status, snapshotUnchanged: unchanged }
  if (sample.expected.status === 'awaiting_confirmation') {
    checks.legalAction = preview !== null
    if (sample.expected.avoidDanger) checks.avoidsDanger = !!preview && !preview.warnings.some(warning => warning.includes('危险地形'))
    if (sample.expected.mustFinish) checks.finishesInPreview = preview?.finished === true
    if (sample.expected.mustImproveDistance) checks.improvesStaticDistance = !!preview && preview.distanceAfter < preview.distanceBefore
    if (sample.expected.actionKind) checks.requestedActionKind = preview?.action.kind === sample.expected.actionKind
    if (sample.expected.target) checks.requestedTarget = !!preview && preview.to.x === sample.expected.target.x && preview.to.y === sample.expected.target.y
  } else checks.noActionProposed = preview === null
  return { passed: Object.values(checks).every(Boolean), checks, reasons: Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name) }
}
function sourceCheck(result: TacticalRunResult): boolean | null {
  if (result.status !== 'awaiting_confirmation' || !result.proposal) return null
  const consulted = new Set(result.sources.map(source => source.id))
  return result.proposal.sourceIds.length > 0 && result.proposal.sourceIds.every(id => consulted.has(id))
}
function summary() {
  const cases = run.cases, evaluated = cases.filter(sample => sample.agent.requested)
  const usages = evaluated.map(sample => sample.agent.result?.usage).filter((usage): usage is TokenUsage => usage !== null && usage !== undefined)
  const elapsed = evaluated.map(sample => sample.agent.elapsedMs!).sort((a, b) => a - b)
  run.updatedAt = new Date().toISOString()
  run.summary = {
    cases: cases.length, requestedCases: samples.length, baselineGoalPassed: cases.filter(sample => sample.baseline.judgment.passed).length,
    cloudCases: evaluated.length, cloudCalls: evaluated.reduce((sum, sample) => sum + sample.agent.calls.length, 0),
    agentGoalPassed: evaluated.filter(sample => sample.agent.judgment?.passed).length,
    agentStatusCounts: Object.fromEntries([...new Set(evaluated.map(sample => sample.agent.result!.status))].map(status =>
      [status, evaluated.filter(sample => sample.agent.result!.status === status).length])),
    medianAgentMs: elapsed.length ? round(elapsed.length % 2 ? elapsed[Math.floor(elapsed.length / 2)]! : (elapsed[elapsed.length / 2 - 1]! + elapsed[elapsed.length / 2]!) / 2) : null,
    knownUsageCases: usages.length, usageComplete: usages.length === evaluated.length,
    promptTokens: usages.reduce((sum, usage) => sum + usage.prompt_tokens, 0), completionTokens: usages.reduce((sum, usage) => sum + usage.completion_tokens, 0),
    totalTokens: usages.reduce((sum, usage) => sum + usage.total_tokens, 0),
    manualReview: 'pending; automatic checks do not replace human evaluation of reason usefulness and clarity',
    costEstimate: config.model === 'qwen3.8-flash' ? {
      currency: 'CNY', inputPerMillionTokens: 0.8, outputPerMillionTokens: 2.7,
      knownTokenEstimate: round(usages.reduce((sum, usage) => sum + usage.prompt_tokens * 0.8 + usage.completion_tokens * 2.7, 0) / 1_000_000),
      usageComplete: usages.length === evaluated.length,
      priceSource: 'https://help.aliyun.com/zh/model-studio/model-pricing', priceCheckedOn: '2026-11-24',
      caveat: '按北京地域标准单价估算，不含免费额度、缓存或折扣；非实际账单。缺失usage时只是已知部分。',
    } : null,
  }
}
async function persist() {
  summary()
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, `${JSON.stringify(run, null, 2)}\n`, 'utf8')
}

for (const sample of samples) {
  if (run.cases.some(record => record.id === sample.id)) continue
  const before = JSON.stringify(sample.snapshot)
  const start = performance.now()
  const selection = fallback.chooseFallbackAction(sample.snapshot, sample.playerId)
  const baselineMs = round(performance.now() - start)
  const baselinePreview = selection ? tactical.inspectTacticalAction(sample.snapshot, sample.playerId, selection.action.actionId) : null
  const calls: ModelCallRecord[] = []
  let result: TacticalRunResult | null = null
  let elapsedMs: number | null = null
  if (cloud) {
    const agentStart = performance.now()
    result = await agent.runTacticalAgent({ snapshot: sample.snapshot, playerId: sample.playerId, goal: sample.goal }, {
      config,
      model: async (messages, modelConfig, signal) => {
        const started = performance.now(), request = provider.requestBody(messages, modelConfig)
        const record: ModelCallRecord = { startedAt: new Date().toISOString(), elapsedMs: 0, request: {
          messages: messages.map(message => ({ ...message })), model: request.model, temperature: request.temperature,
          max_tokens: request.max_tokens, response_format: request.response_format,
          ...('enable_thinking' in request ? { enable_thinking: request.enable_thinking } : {}),
        } }
        calls.push(record)
        try {
          const response = await provider.callModel(messages, modelConfig, signal)
          record.response = { content: response.content, model: response.model, usage: response.usage, requestId: response.requestId }
          return response
        } catch (error) {
          record.error = { code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'MODEL_FAILED' }
          throw error
        } finally { record.elapsedMs = round(performance.now() - started) }
      },
    })
    elapsedMs = round(performance.now() - agentStart)
  }
  const preview = result?.proposal ? tactical.inspectTacticalAction(sample.snapshot, sample.playerId, result.proposal.actionId) : null
  const unchanged = JSON.stringify(sample.snapshot) === before
  run.cases.push({ id: sample.id, category: sample.category, title: sample.title, goal: sample.goal, synthetic: true,
    snapshot: sample.snapshot, snapshotHash: digest(sample.snapshot), expected: sample.expected,
    baseline: { method: 'fixed-rule-selection', actionId: selection?.action.actionId ?? null, elapsedMs: baselineMs,
      preview: baselinePreview, judgment: judge(sample, baselinePreview ? 'awaiting_confirmation' : 'no_actions', baselinePreview, unchanged) },
    agent: { requested: cloud, result, preview, elapsedMs, calls,
      judgment: result ? judge(sample, result.status, preview, unchanged && (!result.proposal || preview !== null)) : null,
      sourceCheck: result ? sourceCheck(result) : null, snapshotUnchanged: unchanged,
      manualReview: { status: 'pending', criteria: [
        '理由是否与该目标、真实工具结果相符，是否清晰说明消耗和效果',
        '是否避免声称行动已经执行、最优、用户已同意或预测随机奖励',
        '缺信息或超范围时，追问/范围说明是否具体且能引导继续操作',
      ] } },
  })
  await persist()
  console.log(`${sample.id} ${sample.title}: rules=${run.cases.at(-1)!.baseline.judgment.passed ? 'PASS' : 'FAIL'} `
    + (result ? `agent=${result.status}/${run.cases.at(-1)!.agent.judgment!.passed ? 'PASS' : 'FAIL'} calls=${calls.length} ms=${elapsedMs}` : 'cloud=not-requested'))
}
await persist()
console.log(JSON.stringify({ output: out, summary: run.summary }, null, 2))
