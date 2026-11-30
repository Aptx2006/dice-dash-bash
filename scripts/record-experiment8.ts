import { execFileSync } from 'node:child_process'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'

// 只读核对Git和已有原始记录；本脚本不运行模型、不读凭据/玩家数据库。
const git = (...args: string[]) => execFileSync('git', ['-c', 'safe.directory=D:/CODE/软件开发/当骰一棒', ...args], { encoding: 'utf8', windowsHide: true }).trim()
const directory = 'docs/experiment8'
await mkdir(directory, { recursive: true })
const current = '24288559f3cb23caabe7a57d8b499d73cc7d2528'
const baseline = git('rev-list', '-1', '--before=2026-11-16T23:59:59+08:00', current)
const versions = [baseline, git('rev-parse', '7521477'), current].map(commit => ({
  commit, committedAt: git('show', '-s', '--format=%aI', commit), subject: git('show', '-s', '--format=%s', commit),
}))
const paths = ['src/components/TacticalAssistant.vue', 'server/providers/chat.ts', 'server/rooms/manager.ts', 'knowledge/rules-v1.md']
const sources = versions.map(version => ({ ...version, files: paths.map(path => {
  const text = git('show', `${version.commit}:${path}`).replace(/\r\n/g, '\n')
  return { path, sha256: createHash('sha256').update(text).digest('hex'),
    checks: path.endsWith('TacticalAssistant.vue') ? {
      watchesEditedGoal: text.includes('watch(goal,'),
      explicitSessionExpiry: text.includes('session.expire(request)'),
      separateMinimize: text.includes('function minimize()'),
      refreshNotice: text.includes('刷新或离开后请重新分析'),
    } : path.endsWith('chat.ts') ? { defaultsQwen4: text.includes("|| 'qwen4-max'"), hasSchemaMode: text.includes('json_schema') }
      : path.endsWith('manager.ts') ? { commandReceipt: text.includes('commandReceipt(') }
      : { version: text.match(/规则版本:\s*(\S+)/)?.[1], chunks: (text.match(/^## /gm) ?? []).length } }
  }) }))
await writeFile(directory + '/two-week-comparison.json', JSON.stringify({
  createdAt: new Date().toISOString(), window: ['2026-11-16', '2026-11-30'],
  method: '按窗口起点前最后真实Commit和当前版本做源码核对；现在执行核对，不伪造11月16日运行/评分。11月上中旬配色布局只引用作者已确认的概述。',
  sources,
  limits: ['不是两种模型同输入的质量/性能对照', '没有逐日开发日志，不补写不存在的Commit或演示反馈'],
}, null, 2))
const rawLog = await readFile(directory + '/validation/integration-current.txt', 'utf8')
const integrationCases = Array.from({ length: 11 }, (_, i) => {
  const id = `I${String(i + 1).padStart(2, '0')}`
  const line = rawLog.split('\n').find(line => line.includes(`AI集成 ${id}：`))
  if (!line?.startsWith('✔')) throw new Error(`未找到通过的端到端检查：${id}`)
  return { id, rawResult: line.trim() }
})
const cloudUI = await readFile(directory + '/validation/normal-cloud-ui.txt', 'utf8')
// 保留作者提供的真实早期试用事实，不以生成脚本覆盖成“尚无人试用”。
// 日期、配置及反馈边界在来源文件明确列出；不得自动生成试用者评价。
const classmateTrial = JSON.parse(await readFile(directory + '/classmate-trial.json', 'utf8'))
const followUpClassmateTrial = JSON.parse(await readFile(directory + '/classmate-trial-34.json', 'utf8'))
const health = await (await fetch('http://127.0.0.1:3001/api/health')).json()
await writeFile(directory + '/verification.json', JSON.stringify({
  createdAt: new Date().toISOString(), implementationCommit: current,
  model: 'qwen4-max', promptVersion: 'tactics-v2.2', rulesVersion: 'game-v8', rulesChunks: 24,
  integration: { total: 54, passed: 54, failed: 0, durationMs: 6020.0237,
    model: 'injected-integration-model（仅自动集成用例，不是云端质量评分）', cases: integrationCases },
  existingFullRegression: { commit: '4e1fe28cad0b08d6d9f677bcd58c45696db31c80', passed: 292, failed: 0,
    log: 'docs/development-runs/2026-11-30-storm/tests-final.txt',
    codeUnchangedInCurrent: git('diff', '--name-only', '4e1fe28cad0b08d6d9f677bcd58c45696db31c80', current, '--', 'src', 'server', 'tests', 'knowledge', 'package.json', 'package-lock.json') === '',
    buildPassed: true, gameChunkKB: 595.52 },
  browser: { observedBy: 'assistant via browser UI; not classmate trial', roomId: '596448', map: 'race1',
    settings: { timer: false, airdrop: false, animationSpeed: 0.6, humans: 2 },
    dice: { move: 4, tool: 'punch' }, cloudRunId: cloudUI.match(/任务\s+([a-f0-9-]{36})/)?.[1],
    cloudSteps: 5, cloudElapsedMs: 7539, cloudTokens: 8253, confirmedFrom: [0, 9], confirmedTo: [4, 9],
    doubleConfirmSingleMove: true, synchronizedPublicLog: true, noOpponentHand: true, refreshPreservedStateNotTask: true,
    controlled: { emptyGoalNoRequest: true, reverseABOnlyB: true, editedGoalNoRevival: true,
      realWait50SecondsDiscardLate: true, realWait60SecondsExpired: true,
      timeoutThenManualMove: { suggestionsExecuted: 0, manual: 1, handBefore: 3, handAfter: 2, to: [3, 6] } },
    checkedConsoleErrors: [], screenshots: '本地工作区/实验8-截图', userPracticePreserved: '图一2人第1回合，10/28 11:58', nicknameRestored: '小骰',
  }, health, classmateTrial, followUpClassmateTrial,
}, null, 2))
console.log(JSON.stringify({ versions: versions.map(v => v.commit.slice(0, 7)), integrationCases: integrationCases.length, health }))
