import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tacticalEvaluationCases } from '../evaluation/tactical-cases.ts'
import { tacticalFilterCases } from '../evaluation/tactical-filter-cases.ts'
import { runTacticalAgent } from '../server/agent/harness.ts'
import { executeTacticalTool, ToolError, type TacticalToolContext } from '../server/agent/tools.ts'
import type { TacticalAction, TacticalInspection } from '../src/game/tactical.ts'

type Candidate = TacticalAction & { preview: Pick<TacticalInspection, 'to' | 'warnings'> }
function list(context: TacticalToolContext, args: Record<string, unknown> = {}) {
  return executeTacticalTool({ name: 'list_actions', args }, context) as Promise<{
    total: number; offset: number; hasMore: boolean; actions: Candidate[]
  }>
}

test('混有瞬移牌时可直接找到移动方向及远端坐标，分页以匹配数量为准', async () => {
  const [move, teleport, brake] = tacticalFilterCases()
  const context = (sample: typeof teleport): TacticalToolContext => ({ snapshot: sample.snapshot, playerId: sample.playerId })
  const longList = await list(context(teleport))
  assert.ok(longList.total > 100)
  assert.equal(longList.hasMore, true)
  assert.ok(!longList.actions.some(action => action.actionId === 'teleport:97002:1:10'))

  const selected = await list(context(teleport), { kind: 'teleport', target: { x: 1, y: 10 } })
  assert.deepEqual(selected.actions.map(action => action.actionId), ['teleport:97002:1:10'])
  assert.equal(selected.total, 1)
  assert.equal(selected.hasMore, false)
  assert.deepEqual(selected.actions[0].preview.to, { x: 1, y: 10 })
  assert.deepEqual((await list(context(teleport), { kind: 'teleport', target: { x: 1, y: 10 }, offset: 1 })).actions, [])
  assert.deepEqual((await list(context(teleport), { kind: 'teleport', target: { x: 100, y: 100 } })).actions, [])

  const right = await list(context(move), { kind: 'move', dir: 'right' })
  assert.deepEqual(right.actions.map(action => action.actionId), ['move:97001:right'])
  const stopping = await list(context(brake), { kind: 'move', dir: 'right', to: { x: 2, y: 6 } })
  assert.deepEqual(stopping.actions.map(action => action.stopAfter), [2])
})

test('选中格与结算格分开过滤，保留危险地形的实际预览并拒绝无效参数', async () => {
  const sample = tacticalEvaluationCases().find(item => item.id === 'T07')!
  sample.snapshot.players[0].hand.push({ uid: 97002, toolId: 'teleport' })
  const context = { snapshot: sample.snapshot, playerId: sample.playerId }
  const before = JSON.stringify(sample.snapshot)
  const gas = { x: 7, y: 8 }
  const selected = await list(context, { kind: 'teleport', target: gas })
  assert.equal(selected.total, 1)
  assert.notDeepEqual(selected.actions[0].preview.to, gas)
  assert.ok(selected.actions[0].preview.warnings.some(message => message.includes('危险地形')))
  assert.equal((await list(context, { kind: 'teleport', target: gas, to: gas })).total, 0)
  assert.equal(JSON.stringify(sample.snapshot), before)

  for (const args of [{ dir: 'diagonal' }, { kind: 'end' }, { target: { x: -1, y: 2 } },
    { target: { x: 1, y: 2, z: 0 } }, { target: [1, 2] }, { to: { x: 1.5, y: 0 } }, { to: { x: '1', y: 0 } }]) {
    await assert.rejects(list(context, args), (error: unknown) => error instanceof ToolError && error.code === 'INVALID_ARGUMENTS')
  }
})

test('筛选结果进入真实Harness，未列出的动作不能借筛选取得确认建议', async () => {
  const sample = tacticalFilterCases()[1]
  const actionId = 'teleport:97002:1:10'
  const query = { type: 'tool', name: 'list_actions', args: { kind: 'teleport', target: { x: 1, y: 10 } } }
  const decisions = [
    { ...query, actionId },
    { ...query, reason: '模拟多余说明' },
    { type: 'tool', name: 'inspect_action', args: { actionId: 'move:97001:right' } },
    { type: 'tool', name: 'inspect_action', args: { actionId } },
    { type: 'tool', name: 'lookup_rules', args: { query: 'tool.teleport' } },
    { type: 'final', actionId, reason: '瞬移到指定格，等待确认。', sourceIds: ['tool.teleport'] },
  ]
  const before = JSON.stringify(sample.snapshot)
  const result = await runTacticalAgent(sample, { model: async messages => {
    if (decisions.length === 5) assert.match(messages.at(-1)!.content, /只能包含type、name、args/)
    if (decisions.length === 4) {
      assert.deepEqual(JSON.parse(messages.at(-2)!.content), query)
      assert.ok(messages.every(message => !message.content.includes('模拟多余说明')))
    }
    return { content: JSON.stringify(decisions.shift()), model: 'simulated-filter-regression', usage: null }
  } })
  assert.ok(result.events.some(event => event.kind === 'validation' && event.errorCode === 'INVALID_OUTPUT'))
  assert.ok(result.events.some(event => event.errorCode === 'UNLISTED_ACTION'))
  assert.equal(result.status, 'awaiting_confirmation')
  assert.equal(result.proposal?.actionId, actionId)
  assert.equal(JSON.stringify(sample.snapshot), before)
})
