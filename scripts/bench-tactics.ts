import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createGame } from '../src/game/engine.ts'
import { createTacticalAnalysis, inspectTacticalAction, listTacticalActions } from '../src/game/tactical.ts'

const [baselineArg, ...extra] = process.argv.slice(2)
if (extra.length || (baselineArg && !/^--baseline=.+$/.test(baselineArg))) {
  throw new Error('用法：npm run bench:tactics -- [--baseline=旧版本工作树路径]')
}
const baseline: typeof createTacticalAnalysis | null = baselineArg
  ? (await import(pathToFileURL(resolve(baselineArg.slice('--baseline='.length), 'src/game/tactical.ts')).href)).createTacticalAnalysis
  : null

// 每组交换先后次序，使旧版与新版在同一进程中交替测量。
function measurePair(before: () => void, after: () => void) {
  const routines = [before, after] as const
  const samples = [[], []] as [number[], number[]]
  for (let index = 0; index < 14; index++) {
    const order = index % 2 === 0 ? [0, 1] as const : [1, 0] as const
    for (const variant of order) {
      const started = performance.now()
      routines[variant]()
      if (index >= 4) samples[variant].push(performance.now() - started)
    }
  }
  return samples.map(values => {
    values.sort((a, b) => a - b)
    return { medianMs: +((values[4]! + values[5]!) / 2).toFixed(2), p95Ms: +values[9]!.toFixed(2) }
  })
}
for (const mapId of ['race1', 'race2', 'race3']) {
  const state = createGame({ mapId, players: Array.from({ length: 8 }, (_, index) => ({
    name: `基准${index + 1}`, isAI: index > 0, characterId: index ? 'robot' : 'russell',
    pieceColor: '#f2a75c', isHost: index === 0,
  })), mechanisms: { airdrop: false, turnTimer: false } })
  state.phase = 'action'
  state.players[0]!.hand = [{ uid: 90001, toolId: 'move', points: 6 }, { uid: 90002, toolId: 'teleport' },
    { uid: 90003, toolId: 'blink' }, { uid: 90004, toolId: 'sprint' }]
  const original = JSON.stringify(state)
  const legacy = () => listTacticalActions(state, 'human').map(action => ({ action, preview: inspectTacticalAction(state, 'human', action.actionId)! }))
  const previous = () => baseline ? baseline(state, 'human').evaluations() : legacy()
  assert.deepEqual(createTacticalAnalysis(state, 'human').evaluations(), previous())
  const query = (makeAnalysis: typeof createTacticalAnalysis) => {
    const analysis = makeAnalysis(state, 'human')
    for (let i = 0; i < 3; i++) analysis.evaluations()
  }
  const [before, after] = measurePair(() => {
    if (baseline) query(baseline)
    else for (let i = 0; i < 3; i++) legacy()
  }, () => query(createTacticalAnalysis))
  assert.equal(JSON.stringify(state), original)
  console.log(JSON.stringify({ mapId, players: 8, candidates: listTacticalActions(state, 'human').length,
    queries: 3, comparison: baseline ? 'git-worktree' : 'per-candidate', before, after,
    medianSpeedup: +(before!.medianMs / after!.medianMs).toFixed(2), equivalent: true }))
}
