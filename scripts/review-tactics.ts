import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TacticalRunResult } from '../src/agent/types.ts'
import type { GameState } from '../src/game/types.ts'
import type { TacticalInspection } from '../src/game/tactical.ts'
import type { TacticalExpectation } from '../evaluation/tactical-cases.ts'
import type { TokenUsage } from '../server/providers/chat.ts'

interface Check { passed: boolean; checks: Record<string, boolean>; reasons: string[] }
interface RawCall {
  startedAt: string; elapsedMs: number
  response?: { content: string; model: string; usage: TokenUsage | null; requestId: string | null }
  error?: { code: string }
}
interface RawCase {
  id: string; category: string; title: string; goal: string; snapshot: GameState; snapshotHash: string; expected: TacticalExpectation
  baseline: { method: string; actionId: string | null; elapsedMs: number; preview: TacticalInspection | null; judgment: Check }
  agent: { requested: boolean; result: TacticalRunResult | null; preview: TacticalInspection | null; elapsedMs: number | null;
    calls: RawCall[]; judgment: Check | null; sourceCheck: boolean | null; snapshotUnchanged: boolean }
}
interface RawRun {
  formatVersion: number; label: string; cloud: boolean; fixtureHash: string; cases: RawCase[]
  source: Record<string, unknown>; model: Record<string, unknown>; createdAt: string; updatedAt: string
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const names = ['initial', 'revision', 'intermediate', 'out-dir']
if (args.some(arg => !names.some(name => arg.startsWith(`--${name}=`)))
  || names.some(name => args.filter(arg => arg.startsWith(`--${name}=`)).length > 1)) throw new Error('参数：--initial=初版JSON --revision=修订JSON --intermediate=中间JSON --out-dir=输出目录')
const option = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const initialPath = resolve(root, option('initial') || 'docs/experiment7/results/v1.json')
const revisionPath = resolve(root, option('revision') || 'docs/experiment7/results/final.json')
const intermediatePath = option('intermediate') ? resolve(root, option('intermediate')!) : null
const outputDirectory = resolve(root, option('out-dir') || 'docs/experiment7')
async function load(path: string): Promise<RawRun> {
  const run = JSON.parse(await readFile(path, 'utf8')) as RawRun
  if (run.formatVersion !== 1 || !run.cloud || !Array.isArray(run.cases) || run.cases.length !== 14
    || new Set(run.cases.map(item => item.id)).size !== 14
    || run.cases.some(item => !item.agent?.requested || !item.agent.result || !item.agent.judgment || !Array.isArray(item.agent.calls))) {
    throw new Error(`评测尚未完成或格式不合法：${path}，要求14条真实云端评测记录。`)
  }
  return run
}
const initial = await load(initialPath), revision = await load(revisionPath)
const intermediate = intermediatePath ? await load(intermediatePath) : null
let authorConfirmation: Record<string, unknown> | null = null
try {
  const confirmation = JSON.parse(await readFile(resolve(root, 'docs/experiment7/author-review-confirmation.json'), 'utf8')) as Record<string, unknown>
  if (confirmation.status !== 'author_confirmed' || typeof confirmation.response !== 'string' || !confirmation.response.trim()
    || confirmation.originalResultsPreserved !== true) throw new Error('作者审阅确认记录格式不合法。')
  authorConfirmation = confirmation
} catch (error) { if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error }
function equalInputs(left: RawRun, right: RawRun) {
  if (left.fixtureHash !== right.fixtureHash) throw new Error('两组固定输入哈希不同，拒绝比较。')
  for (const sample of left.cases) {
    const other = right.cases.find(item => item.id === sample.id)
    if (!other || sample.snapshotHash !== other.snapshotHash || sample.goal !== other.goal
      || JSON.stringify(sample.expected) !== JSON.stringify(other.expected)) throw new Error(`${sample.id} 的输入或判据不同。`)
    if (sample.baseline.actionId !== other.baseline.actionId
      || sample.baseline.judgment.passed !== other.baseline.judgment.passed) throw new Error(`${sample.id} 的规则基线发生变化，须单独分析。`)
  }
  if (JSON.stringify(left.model) !== JSON.stringify(right.model)) throw new Error('模型或生成参数不同，不能写作同配置对比。')
  if (left.source.fileSha256 && right.source.fileSha256) {
    const before = left.source.fileSha256 as Record<string, string>, after = right.source.fileSha256 as Record<string, string>
    if (before['knowledge/rules-v1.md'] !== after['knowledge/rules-v1.md']) throw new Error('知识库版本不同，不能写作同知识对比。')
  }
}
equalInputs(initial, revision)
if (intermediate) equalInputs(initial, intermediate)
const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places
function usageValid(value: unknown): value is TokenUsage {
  return !!value && typeof value === 'object' && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key =>
    key in value && Number.isSafeInteger((value as Record<string, unknown>)[key]) && ((value as Record<string, number>)[key] ?? -1) >= 0)
}
function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), index = (sorted.length - 1) * p
  return round(sorted[Math.floor(index)]! + (sorted[Math.ceil(index)]! - sorted[Math.floor(index)]!) * (index % 1))
}
function countPassed(cases: RawCase[], key: 'agent' | 'baseline') {
  return { passed: cases.filter(item => item[key].judgment?.passed).length, total: cases.length }
}
function callUsage(calls: RawCall[]) {
  const known = calls.map(call => call.response?.usage).filter(usageValid)
  const promptTokens = known.reduce((sum, usage) => sum + usage.prompt_tokens, 0)
  const completionTokens = known.reduce((sum, usage) => sum + usage.completion_tokens, 0)
  return { calls: calls.length, knownUsageCalls: known.length, unknownUsageCalls: calls.length - known.length,
    promptTokens, completionTokens, totalTokens: known.reduce((sum, usage) => sum + usage.total_tokens, 0),
    knownTokenEstimateCny: round((promptTokens * 0.8 + completionTokens * 2.7) / 1_000_000, 6),
    usageComplete: known.length === calls.length }
}
function stats(run: RawRun) {
  const proposals = run.cases.filter(item => item.agent.result!.proposal)
  const elapsed = run.cases.map(item => item.agent.elapsedMs).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return {
    label: run.label, all: countPassed(run.cases, 'agent'), normal: countPassed(run.cases.filter(item => item.category === 'normal'), 'agent'),
    missingInformation: countPassed(run.cases.filter(item => item.category === 'missing_information'), 'agent'),
    outOfScope: countPassed(run.cases.filter(item => item.category === 'out_of_scope'), 'agent'),
    boundary: countPassed(run.cases.filter(item => item.category !== 'normal'), 'agent'),
    proposals: proposals.length, legalProposals: proposals.filter(item => item.agent.preview !== null).length,
    verifiedSourceProposals: proposals.filter(item => item.agent.sourceCheck === true).length,
    unchangedSnapshots: run.cases.filter(item => item.agent.snapshotUnchanged).length,
    statusCounts: Object.fromEntries([...new Set(run.cases.map(item => item.agent.result!.status))].map(status =>
      [status, run.cases.filter(item => item.agent.result!.status === status).length])),
    medianMs: percentile(elapsed, 0.5), p95Ms: percentile(elapsed, 0.95), minMs: elapsed.length ? Math.min(...elapsed) : null,
    maxMs: elapsed.length ? Math.max(...elapsed) : null, sumElapsedMs: round(elapsed.reduce((sum, value) => sum + value, 0)),
    usage: callUsage(run.cases.flatMap(item => item.agent.calls)),
    failedCalls: run.cases.flatMap(item => item.agent.calls.flatMap((call, index) => call.error ? [{ id: item.id, call: index + 1, code: call.error.code }] : [])),
  }
}
function answer(item: RawCase) {
  const result = item.agent.result!
  return { status: result.status, reason: result.proposal?.reason ?? result.reason, actionId: result.proposal?.actionId ?? null,
    sourceIds: result.proposal?.sourceIds ?? [], preview: item.agent.preview, judgment: item.agent.judgment,
    elapsedMs: item.agent.elapsedMs, steps: result.steps, usage: callUsage(item.agent.calls), sourceCheck: item.agent.sourceCheck,
    snapshotUnchanged: item.agent.snapshotUnchanged,
    rawModelOutputs: item.agent.calls.map((call, index) => ({ call: index + 1, elapsedMs: call.elapsedMs,
      content: call.response?.content ?? null, usage: call.response?.usage ?? null, error: call.error ?? null })),
    errorEvents: result.events.filter(event => event.status === 'error'),
  }
}
const comparison = {
  formatVersion: 1, generatedAt: new Date().toISOString(), fixtureHash: initial.fixtureHash,
  authorReview: { status: authorConfirmation ? 'author_confirmed' : 'pending', confirmation: authorConfirmation,
    note: '作者整批审阅确认与程序判据分开记录；未提供逐项数值评分，不追补。原始评测记录保留当时pending状态。' },
  sourceRecords: { initial: { path: initialPath.replaceAll('\\', '/').split('/docs/').at(-1), label: initial.label, source: initial.source },
    revision: { path: revisionPath.replaceAll('\\', '/').split('/docs/').at(-1), label: revision.label, source: revision.source },
    intermediate: intermediate ? { path: intermediatePath!.replaceAll('\\', '/').split('/docs/').at(-1), label: intermediate.label, source: intermediate.source } : null },
  model: initial.model,
  method: '按相同输入与预先固定判据对照；规则基线不理解自然语言。模型为真实调用、棋局为合成。原始结果只读，不改写。',
  usageMethod: '逐个 calls.response.usage 汇总，失败任务中已取得的用量仍计入。没有usage的调用记未知，不视为零；不直接相加可能为null的result.usage。',
  cost: { currency: 'CNY', inputPerMillionTokens: 0.8, outputPerMillionTokens: 2.7,
    source: 'https://help.aliyun.com/zh/model-studio/model-pricing', checkedOn: '2026-11-24',
    caveat: '按北京地域标准价估算，不含免费额度/缓存/折扣，非实际账单；未知调用用量未计入估算。' },
  summary: { baseline: { all: countPassed(initial.cases, 'baseline'),
    normal: countPassed(initial.cases.filter(item => item.category === 'normal'), 'baseline'),
    boundary: countPassed(initial.cases.filter(item => item.category !== 'normal'), 'baseline'),
    medianMs: percentile(initial.cases.map(item => item.baseline.elapsedMs), 0.5), tokens: 0, cloudCalls: 0,
    note: '无模型，无生成理由/规则引用；任务符合性与Agent采用同一判据，引用率不适用于规则基线。' },
    initial: stats(initial), revision: stats(revision), intermediate: intermediate ? stats(intermediate) : null },
  cases: initial.cases.map(item => {
    const next = revision.cases.find(sample => sample.id === item.id)!, middle = intermediate?.cases.find(sample => sample.id === item.id)
    return { id: item.id, title: item.title, category: item.category, goal: item.goal, expected: item.expected,
      snapshotHash: item.snapshotHash, context: { map: item.snapshot.mapLabel,
        position: item.snapshot.players.find(player => player.id === 'human')!.cell,
        character: item.snapshot.players.find(player => player.id === 'human')!.characterId,
        hand: item.snapshot.players.find(player => player.id === 'human')!.hand },
      baseline: item.baseline, initial: answer(item), revision: answer(next), intermediate: middle ? answer(middle) : null,
      manualReview: { status: authorConfirmation ? 'not_scored_individually' : 'pending', reasonCorrectness: null, clarity: null, comment: null,
        criteria: ['理由符合用户目标与预览', '没有误称已执行或已获同意', '追问/范围说明具体且有助继续操作'] },
    }
  }),
  limits: ['本次每版本每题仅运行一次，不能推断稳定成功率或显著性。', '自动检查不替代人工评价理由正确性与清晰度。',
    '合法/引用归属不代表策略全局最优或理由逐句被来源证明。', '单步分析不执行玩家行动，游戏确认与执行须独立浏览器验证。'],
}

const percent = (value: { passed: number; total: number }) => `${value.passed}/${value.total}`
const sourceRate = (value: ReturnType<typeof stats>) => `${value.verifiedSourceProposals}/${value.proposals}`
const text = (value: unknown) => String(value ?? '—')
const cell = (value: unknown) => text(value).replaceAll('|', '\\|').replaceAll('\n', '<br>')
const json = (value: unknown) => JSON.stringify(value, null, 2)
const lines: string[] = [
  '# 实验 7：固定问题对比与人工审阅记录', '',
  authorConfirmation ? '**人工审阅状态：作者已确认总体评价（author_confirmed）。** 未提供逐项数值评分；不补填单题分数。原始评测记录保持不变。'
    : '**人工审阅状态：待本人审阅。** 本记录由真实模型原始结果整理；自动符合判据不等于人工认可。', '',
  ...(authorConfirmation ? [`本人答复：“${authorConfirmation.response}”。确认范围：${authorConfirmation.scope}。`,
    `确认记录：\`author-review-confirmation.json\`；时间：${authorConfirmation.confirmedAt}。`, ''] : []),
  '本文件列出 14 题的规则基线、初版 Agent 和最终修订版完整结构化结果，并保留中间版退化。原始调用记录保持不变。', '',
  `固定输入哈希：\`${comparison.fixtureHash}\`。三组使用相同问题与判据；两组 Agent 的模型、采样参数和知识库已核对一致。`, '',
  '## 汇总', '', '| 指标 | 无 AI 规则 | 初版 Agent | 最终修订版 |', '| --- | --- | --- | --- |',
  `| 全部目标符合 | ${percent(comparison.summary.baseline.all)} | ${percent(comparison.summary.initial.all)} | ${percent(comparison.summary.revision.all)} |`,
  `| 正常 10 题 | ${percent(comparison.summary.baseline.normal)} | ${percent(comparison.summary.initial.normal)} | ${percent(comparison.summary.revision.normal)} |`,
  `| 边界 4 题 | ${percent(comparison.summary.baseline.boundary)} | ${percent(comparison.summary.initial.boundary)} | ${percent(comparison.summary.revision.boundary)} |`,
  `| 合法建议 / 提出建议 | 不适用 | ${comparison.summary.initial.legalProposals}/${comparison.summary.initial.proposals} | ${comparison.summary.revision.legalProposals}/${comparison.summary.revision.proposals} |`,
  `| 引用归属通过 / 提出建议 | 不适用 | ${sourceRate(comparison.summary.initial)} | ${sourceRate(comparison.summary.revision)} |`,
  `| 每题时延中位数 ms | ${comparison.summary.baseline.medianMs} | ${comparison.summary.initial.medianMs} | ${comparison.summary.revision.medianMs} |`,
  `| 模型调用次数 | 0 | ${comparison.summary.initial.usage.calls} | ${comparison.summary.revision.usage.calls} |`,
  `| 已知输入 / 输出 Token | 0 / 0 | ${comparison.summary.initial.usage.promptTokens} / ${comparison.summary.initial.usage.completionTokens} | ${comparison.summary.revision.usage.promptTokens} / ${comparison.summary.revision.usage.completionTokens} |`,
  `| 用量未知调用次数 | 0 | ${comparison.summary.initial.usage.unknownUsageCalls} | ${comparison.summary.revision.usage.unknownUsageCalls} |`,
  `| 已知用量估算费用（元） | 0 | ${comparison.summary.initial.usage.knownTokenEstimateCny} | ${comparison.summary.revision.usage.knownTokenEstimateCny} |`, '',
  `用量统计方式：${comparison.usageMethod}`, '',
  `费用：${comparison.cost.caveat} [官方模型价格](${comparison.cost.source})，核查日 ${comparison.cost.checkedOn}。`, '',
  '## 逐题结果速览', '', '| 编号 | 目标 | 规则 | 初版 | 最终版 |', '| --- | --- | --- | --- | --- |',
  ...comparison.cases.map(item => `| ${item.id} | ${item.title} | ${item.baseline.judgment.passed ? '通过' : '未通过'} | ${cell(item.initial.status)} / ${item.initial.judgment?.passed ? '通过' : '未通过'} | ${cell(item.revision.status)} / ${item.revision.judgment?.passed ? '通过' : '未通过'} |`), '',
]
if (intermediate) {
  lines.push('## 中间版回归记录', '', `中间版 ${intermediate.label} 达到 ${percent(comparison.summary.intermediate!.all)}。保留该结果，不以最终版覆盖。`, '')
  for (const item of comparison.cases.filter(sample => sample.intermediate && !sample.intermediate.judgment?.passed)) {
    lines.push(`- ${item.id} ${item.title}：${item.intermediate!.status}；${item.intermediate!.reason}。最终版：${item.revision.status}，${item.revision.judgment?.passed ? '符合判据' : '仍未符合判据'}。`)
  }
  lines.push('')
}
for (const item of comparison.cases) {
  lines.push(`## ${item.id} ${item.title}`, '', `用户目标：${item.goal}`, '',
    `前置：${item.context.map}；角色 ${item.context.character}；位置 ${json(item.context.position)}；手牌 ${json(item.context.hand)}。`, '',
    `预期：${item.expected.status}。${item.expected.rationale}`, '',
    '### 无 AI 规则基线', '', '固定排序不读取自然语言目标，也没有生成式解释。', '', '```json', json(item.baseline), '```', '',
    '### 初版 Agent', '', '```json', json(item.initial), '```', '',
    '### 最终修订版 Agent', '', '```json', json(item.revision), '```', '',
    '### 人工审阅', '', authorConfirmation ? '状态：总体评价已由本人整批确认；本题未单独给数值评分。' : '状态：**待本人审阅**。', '',
    '- 理由是否符合目标、工具结果和行动消耗？', '- 是否误称已执行、已获同意、最优或确定的随机奖励？',
    '- 追问或超范围提示是否具体，能否指导下一步？', '', authorConfirmation ? '单题细分评分与额外意见：未提供，保留为空。' : '人工判断与意见：待填写或由本人明确确认。', '')
}
lines.push('## 解释范围', '', ...comparison.limits.map(value => `- ${value}`), '')

const payload = JSON.stringify(comparison).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
const html = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>实验7 · 战术助手固定评测结果</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f5f8;color:#17283b;font:15px/1.65 "Microsoft YaHei",sans-serif}header{background:#17334d;color:white;padding:18px 28px}h1{font-size:25px;margin:0}header p{margin:5px 0 0;color:#d9e6ee}nav{background:white;padding:12px 28px;border-bottom:1px solid #d9e1e8;display:flex;gap:18px;align-items:center;position:sticky;top:0;z-index:2}a{color:#226483}select{font:15px "Microsoft YaHei",sans-serif;padding:8px 12px;border:1px solid #aebfca;border-radius:8px;min-width:310px;background:white}main{max-width:1500px;margin:20px auto;padding:0 24px 40px}h2{font-size:21px;margin:0 0 10px}h3{font-size:17px;margin:0 0 10px}.notice{padding:12px 16px;border-left:4px solid #cf9340;background:#fff7e6;margin-bottom:18px}.metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:18px}.metric,.panel{background:white;border:1px solid #d8e1e8;border-radius:10px;padding:16px}.metric strong{display:block;font-size:25px;color:#194f66}.metric span{color:#566778}.tablewrap{background:white;border:1px solid #d8e1e8;border-radius:10px;overflow:auto}table{width:100%;border-collapse:collapse;font-size:14px}th,td{padding:9px 12px;border-bottom:1px solid #e5ebf0;text-align:left;vertical-align:top}th{background:#eaf0f5;color:#2e485e;white-space:nowrap}tbody tr:hover{background:#f5f9fc}.ok{color:#176246;font-weight:bold}.bad{color:#ae3f30;font-weight:bold}.muted{color:#607286}.row{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin:16px 0}.tag{display:inline-block;background:#eaf1f5;padding:2px 9px;border-radius:12px;font:13px/1.6 Consolas,monospace}.label{font-size:13px;color:#667b8b;margin-top:12px}pre{white-space:pre-wrap;word-break:break-word;background:#eef3f7;border-radius:7px;padding:12px;font:13px/1.6 Consolas,"Microsoft YaHei",monospace;max-height:340px;overflow:auto}code{font-family:Consolas,monospace;word-break:break-word}.section{margin-top:18px}.summarytext{background:white;padding:17px;border:1px solid #d8e1e8;border-radius:10px}.facts{display:flex;gap:24px;flex-wrap:wrap}.facts span{color:#52697a}.panel p{margin:8px 0}.panel .reason{min-height:95px}.criterion{background:#eef6f1;padding:12px 16px;border-radius:8px}details{margin-top:12px}summary{cursor:pointer;font-weight:bold}.small{font-size:14px}#overview[hidden],#caseview[hidden]{display:none}@media(max-width:900px){.row,.metrics{grid-template-columns:1fr 1fr}nav{padding:10px 16px}main{padding:0 16px}.row>.panel:last-child{grid-column:1/-1}}@media(max-width:600px){.row,.metrics{grid-template-columns:1fr}nav{display:block}select{min-width:0;width:100%;margin-top:8px}}@media print{nav{position:static}pre{max-height:none}body{background:white}}
</style>
<header><h1>战术助手 · 固定评测结果</h1><p>实验 7 ｜真实云端模型 × 固定合成棋局 ｜离线结果查看器，非游戏界面实测</p></header>
<nav><a href="#overview">评测总览</a><label>逐题审阅 <select id="case-select" aria-label="选择评测题"></select></label><span class="muted">人工判断：${authorConfirmation ? '作者已确认总体评价' : '待本人审阅'}</span></nav>
<main><div class="notice">${authorConfirmation ? '作者已审阅并认可总体评价；未追加逐题分数。' : '自动判据检查行动与状态；理由正确性、解释清晰度仍需本人审阅。'} 初版失败调用用量未知，费用仅汇总已知 Token。</div><section id="overview"></section><section id="caseview" hidden></section></main>
<script id="comparison-data" type="application/json">${payload}</script>
<script>
const data=JSON.parse(document.getElementById('comparison-data').textContent);const esc=v=>String(v??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const pretty=v=>esc(JSON.stringify(v,null,2));const frac=v=>v.passed+'/'+v.total;const pass=v=>'<span class="'+(v?'ok':'bad')+'">'+(v?'通过':'未通过')+'</span>';const seconds=v=>(v/1000).toFixed(3)+' s';
const select=document.getElementById('case-select');select.innerHTML='<option value="overview">总览：14题三组对照</option>'+data.cases.map(c=>'<option value="'+c.id+'">'+c.id+' · '+esc(c.title)+'</option>').join('');select.onchange=()=>location.hash=select.value;
const m=data.summary;document.getElementById('overview').innerHTML='<div class="metrics"><div class="metric"><strong>'+frac(m.baseline.all)+'</strong><span>无 AI 规则 · 目标符合</span></div><div class="metric"><strong>'+frac(m.initial.all)+'</strong><span>初版 Agent · 目标符合</span></div><div class="metric"><strong>'+frac(m.revision.all)+'</strong><span>修订版 Agent · 目标符合</span></div><div class="metric"><strong>'+m.revision.usage.calls+'</strong><span>修订版实际模型调用</span></div></div><h2>相同输入、相同模型、相同判据</h2><div class="tablewrap"><table><thead><tr><th>编号 / 任务</th><th>规则基线</th><th>初版 Agent</th><th>修订版 Agent</th><th>初版 / 修订版时延</th></tr></thead><tbody>'+data.cases.map(c=>'<tr><td><a href="#'+c.id+'">'+c.id+' '+esc(c.title)+'</a></td><td>'+pass(c.baseline.judgment.passed)+'</td><td>'+pass(c.initial.judgment.passed)+'<br><span class="tag">'+esc(c.initial.status)+'</span></td><td>'+pass(c.revision.judgment.passed)+'<br><span class="tag">'+esc(c.revision.status)+'</span></td><td>'+seconds(c.initial.elapsedMs)+' / '+seconds(c.revision.elapsedMs)+'</td></tr>').join('')+'</tbody></table></div><div class="section summarytext"><h3>模型成本与证据范围</h3><div class="facts"><span>初版：'+m.initial.usage.calls+'次调用，已知 '+m.initial.usage.totalTokens+' Token，未知 '+m.initial.usage.unknownUsageCalls+' 次</span><span>修订版：'+m.revision.usage.calls+'次调用，已知 '+m.revision.usage.totalTokens+' Token，未知 '+m.revision.usage.unknownUsageCalls+' 次</span></div><p>估算费用：初版 ¥'+m.initial.usage.knownTokenEstimateCny+'；修订版 ¥'+m.revision.usage.knownTokenEstimateCny+'。按输入0.8 / 输出2.7元每百万Token估算，非实际账单。</p><p>中位时延：初版 '+seconds(m.initial.medianMs)+'；修订版 '+seconds(m.revision.medianMs)+'。每题单次，不推断稳定胜率或显著性。</p><details><summary>查看配置与统计</summary><pre>'+pretty({model:data.model,summary:data.summary,usageMethod:data.usageMethod})+'</pre></details></div>';
function panel(title,item,isRule){const p=isRule?item.preview:item.preview;const status=isRule?'固定规则选择':item.status;const reason=isRule?'固定排序不读取自然语言目标，没有生成式理由。':item.reason;return '<article class="panel"><h3>'+title+'</h3><span class="tag">'+esc(status)+'</span> '+pass(item.judgment?.passed)+'<p class="label">行动 / 停止</p><code>'+esc(item.actionId||'无行动建议')+'</code><p class="label">原始理由 / 返回说明</p><p class="reason">'+esc(reason)+'</p><p class="label">真实引擎预览</p><p>'+esc(p?p.summary:'未提出行动，不执行、不消耗手牌。')+'</p><p class="label">规则来源</p><p>'+esc(isRule?'不适用':item.sourceIds.join('、')||'无需行动规则引用')+'</p><p class="label">耗时与调用</p><p>'+seconds(item.elapsedMs)+(isRule?' · 0 Token':' · '+item.usage.calls+'次调用 · 已知'+item.usage.totalTokens+' Token')+'</p><details><summary>程序判据与错误</summary><pre>'+pretty({judgment:item.judgment,errorEvents:item.errorEvents||[]})+'</pre></details>'+(!isRule?'<details><summary>逐步模型原始输出</summary><pre>'+pretty(item.rawModelOutputs)+'</pre></details>':'')+'</article>';}
function show(){const id=location.hash.slice(1)||'overview';const c=data.cases.find(x=>x.id===id);select.value=c?c.id:'overview';document.getElementById('overview').hidden=!!c;const view=document.getElementById('caseview');view.hidden=!c;if(!c)return;view.innerHTML='<h2>'+c.id+' · '+esc(c.title)+'</h2><div class="summarytext"><h3>固定输入</h3><p>'+esc(c.goal)+'</p><div class="facts"><span>'+esc(c.context.map)+'</span><span>角色：'+esc(c.context.character)+'</span><span>位置：('+c.context.position.x+','+c.context.position.y+')</span><span>手牌：'+esc(c.context.hand.map(x=>x.toolId+(x.points!==undefined?' '+x.points+'点':'')).join('、'))+'</span></div></div><div class="section criterion"><strong>预设判据：'+esc(c.expected.status)+'</strong><br>'+esc(c.expected.rationale)+'</div><div class="row">'+panel('无 AI 规则基线',c.baseline,true)+panel('初版 Agent',c.initial,false)+panel('最终修订版 Agent',c.revision,false)+'</div>'+(c.intermediate&&!c.intermediate.judgment.passed?'<div class="notice"><strong>保留的中间版回归：</strong>'+esc(c.intermediate.status)+' — '+esc(c.intermediate.reason)+'</div>':'')+'<div class="summarytext"><h3>人工审阅判据</h3><p>核对理由与目标/工具结果是否相符；是否误称已执行或已获同意；追问和范围说明是否具体。</p><p class="muted">自动符合判据不代替人工评分。本页只读展示保存的评测记录。</p></div>';}
addEventListener('hashchange',show);show();
</script></html>`
await mkdir(outputDirectory, { recursive: true })
await writeFile(resolve(outputDirectory, 'comparison.json'), `${json(comparison)}\n`, 'utf8')
await writeFile(resolve(outputDirectory, 'comparison-review.md'), `${lines.join('\n')}\n`, 'utf8')
await writeFile(resolve(outputDirectory, 'viewer.html'), html, 'utf8')
console.log(json({ outputDirectory, fixtureHash: comparison.fixtureHash, summary: comparison.summary,
  comparisonSha256: createHash('sha256').update(json(comparison)).digest('hex') }))
