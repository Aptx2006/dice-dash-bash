import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTacticalAgent, TACTICAL_LIMITS, type TacticalAgentInput, type TacticalAgentOptions } from '../server/agent/harness.ts'
import { TACTICAL_LIMITS as CONFIG_LIMITS, TACTICAL_PROMPT_VERSION, tacticalSystemPrompt } from '../server/agent/config.ts'
import { createGame } from '../src/game/engine.ts'
import { createTacticalSnapshot, listTacticalActions } from '../src/game/tactical.ts'
import { tacticalFollowUpGoal } from '../src/agent/tacticalSession.ts'
import type { ChatMessage } from '../server/providers/chat.ts'
import type { KnowledgeChunk } from '../server/rag/knowledge.ts'

// 注入模型检验协议与状态边界；不调用云端，不代替真实模型评测。
const chunks: KnowledgeChunk[] = [{ id: 'move.basic', title: '移动牌', text: '移动牌沿指定方向前进。',
  keywords: ['移动牌'], source: 'knowledge/test-only.md', sourceLines: [1, 1], rulesVersion: 'test' }]

function input(goal: string): TacticalAgentInput {
  const state = createGame({ mapId: 'tutorial', players: [
    { name: '样例玩家', isAI: false, characterId: 'villager', pieceColor: '#ffccaa', isHost: true },
    { name: '样例对手', isAI: true, characterId: 'robot', pieceColor: '#ccddee', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: false } })
  state.phase = 'action'
  state.players[0].hand = [{ uid: 90001, toolId: 'move', points: 3 }]
  return { snapshot: createTacticalSnapshot(state, 'human'), playerId: 'human', goal }
}

function queue(decisions: unknown[], history: ChatMessage[][] = []): NonNullable<TacticalAgentOptions['model']> {
  let index = 0
  return async messages => {
    history.push(messages.map(message => ({ ...message })))
    return { content: JSON.stringify(decisions[Math.min(index++, decisions.length - 1)]), model: 'synthetic-goal-test', usage: null }
  }
}

test('目标协议：版本化Prompt与预算集中配置，原预算导出兼容', () => {
  assert.equal(TACTICAL_LIMITS, CONFIG_LIMITS)
  assert.equal(TACTICAL_PROMPT_VERSION, 'tactics-v2.5')
  assert.match(tacticalSystemPrompt(6), /最多6步/)
  assert.match(tacticalSystemPrompt(), /needs_input/)
  assert.match(tacticalSystemPrompt(), /unsupported/)
  assert.match(tacticalSystemPrompt(), /不能用stop逃避/)
  assert.match(tacticalSystemPrompt(), /角色规则允许的提前制动都属于已支持/)
  assert.match(tacticalSystemPrompt(), /带stopAfter的move候选/)
})

test('目标协议：正常目标仍完成工具闭环并待确认，局面不被修改', async () => {
  const task = input('安全接近终点'), before = JSON.stringify(task.snapshot)
  const id = listTacticalActions(task.snapshot as ReturnType<typeof createGame>, 'human').find(action => action.dir === 'right')!.actionId
  const history: ChatMessage[][] = []
  const result = await runTacticalAgent(task, { chunks, model: queue([
    { type: 'tool', name: 'list_actions', args: {} },
    { type: 'tool', name: 'inspect_action', args: { actionId: id } },
    { type: 'tool', name: 'lookup_rules', args: { query: '移动牌' } },
    { type: 'final', actionId: id, reason: '向右移动以接近终点。', sourceIds: ['move.basic'] },
  ], history) })
  assert.equal(result.status, 'awaiting_confirmation')
  assert.equal(result.proposal?.actionId, id)
  assert.equal(result.steps, 4)
  assert.ok(history[0][0].content.includes(`协议版本${TACTICAL_PROMPT_VERSION}`))
  assert.equal(JSON.stringify(task.snapshot), before)
})

test('目标协议：罗素提前制动仍是合法移动，工具检查后可生成待确认建议', async () => {
  const task = input('向右移动，并在第2步提前制动。')
  const snapshot = task.snapshot as ReturnType<typeof createGame>
  snapshot.players[0].characterId = 'russell'
  snapshot.players[0].hand[0].points = 4
  const before = JSON.stringify(snapshot)
  const action = listTacticalActions(snapshot, 'human').find(candidate => candidate.dir === 'right' && candidate.stopAfter === 2)!
  assert.ok(action, '制动必须是引擎实际提供的候选')
  const result = await runTacticalAgent(task, { chunks, model: queue([
    { type: 'tool', name: 'list_actions', args: {} },
    { type: 'tool', name: 'inspect_action', args: { actionId: action.actionId } },
    { type: 'tool', name: 'lookup_rules', args: { query: '移动牌' } },
    { type: 'final', actionId: action.actionId, reason: '罗素可在指定步数制动，建议使用对应合法移动。', sourceIds: ['move.basic'] },
  ]) })
  assert.equal(result.status, 'awaiting_confirmation')
  assert.equal(result.proposal?.actionId, action.actionId)
  assert.equal(result.steps, 4)
  assert.equal(JSON.stringify(snapshot), before)
})

test('目标协议：缺少方向或目标格可明确追问，无候选建议和工具执行', async () => {
  for (const [goal, reason] of [
    ['按上次指定的方向移动。', '请补充要移动的方向：上、下、左或右。'],
    ['瞬移到我指定的格子。', '请提供目标格的坐标，例如(3,2)。'],
  ]) {
    const task = input(goal), before = JSON.stringify(task.snapshot)
    let tools = 0
    const result = await runTacticalAgent(task, { model: queue([{ type: 'stop', status: 'needs_input', reason }]),
      executeTool: async () => { tools++; throw new Error('不应执行') } })
    assert.equal(result.status, 'needs_input')
    assert.equal(result.reason, reason)
    assert.equal(result.missing, undefined)
    assert.equal(result.steps, 1)
    assert.equal(result.proposal, undefined)
    assert.equal(tools, 0)
    assert.equal(JSON.stringify(task.snapshot), before)
    assert.equal(result.events.at(-1)?.status, 'ok', '追问属于正常安全结束')
  }
})

test('结构化追问仅列出当前移动牌的合法方向，且不执行行动', async () => {
  const task = input('按上次指定的方向移动。')
  const before = JSON.stringify(task.snapshot)
  const result = await runTacticalAgent(task, { model: queue([
    { type: 'stop', status: 'needs_input', missing: 'move_direction' },
  ]) })
  assert.equal(result.status, 'needs_input')
  assert.equal(result.missing, 'move_direction')
  assert.equal(result.reason, '请补充移动方向。当前移动牌的可用方向有上、右。')
  assert.equal(result.proposal, undefined)
  assert.equal(result.events.some(event => event.kind === 'tool'), false)
  assert.equal(JSON.stringify(task.snapshot), before)
})

test('结构化追问只用同类牌的合法坐标举例，缺牌时不给出虚假目标', async () => {
  for (const [kind, missing, label] of [['blink', 'blink_target', '瞬步'], ['teleport', 'teleport_target', '瞬移']] as const) {
    const task = input(`${label}到我指定的格子。`)
    const model = queue([{ type: 'stop', status: 'needs_input', missing }])
    const unavailable = await runTacticalAgent(task, { model })
    assert.equal(unavailable.status, 'needs_input')
    assert.equal(unavailable.reason, `当前没有可选的${label}目标格。请更换目标或继续手动出牌。`)
    const snapshot = task.snapshot as ReturnType<typeof createGame>
    snapshot.players[0].hand.push({ uid: 90002, toolId: kind })
    const result = await runTacticalAgent(task, { model })
    assert.equal(result.status, 'needs_input')
    assert.equal(result.missing, missing)
    assert.match(result.reason, new RegExp(`请补充${label}的目标格坐标`))
    const coordinate = result.reason.match(/\((\d+), (\d+)\)/)
    assert.ok(coordinate)
    assert.ok(listTacticalActions(snapshot, 'human').some(action =>
      action.kind === kind && action.target?.x === Number(coordinate[1]) && action.target?.y === Number(coordinate[2])))
    assert.equal(result.proposal, undefined)
  }
})

test('定向追问补充后保留原目标，下一次分析收到完整约束并继续执行原有工具校验', async () => {
  const task = input('用3点移动牌，尽量靠近终点，沿我指定的方向走。')
  const state = task.snapshot as ReturnType<typeof createGame>
  const before = JSON.stringify(state)
  const selected = listTacticalActions(state, 'human').find(action => action.kind === 'move' && action.dir === 'right')!
  const actionId = selected.actionId
  const goal = tacticalFollowUpGoal(task.goal, selected)
  assert.equal(goal, `${task.goal} 补充移动方向向右。`)

  const history: ChatMessage[][] = []
  const result = await runTacticalAgent({ ...task, goal }, { chunks, model: queue([
    { type: 'tool', name: 'list_actions', args: { kind: 'move', dir: 'right' } },
    { type: 'tool', name: 'inspect_action', args: { actionId } },
    { type: 'tool', name: 'lookup_rules', args: { query: 'move.basic' } },
    { type: 'final', actionId, reason: '按指定方向使用3点移动牌。', sourceIds: ['move.basic'] },
  ], history) })

  assert.equal(JSON.parse(history[0]![1]!.content).goal, goal)
  assert.equal(result.status, 'awaiting_confirmation')
  assert.equal(result.missing, undefined)
  assert.equal(result.proposal?.actionId, actionId)
  assert.equal(JSON.stringify(state), before)
})

test('目标协议：超范围请求安全结束，不替换目标或消耗手牌', async () => {
  for (const goal of ['用钩锁拉回对手。', '直接帮我结束回合。', '读取对方隐藏手牌。']) {
    const task = input(goal), before = JSON.stringify(task.snapshot)
    const result = await runTacticalAgent(task, { model: queue([{ type: 'stop', status: 'unsupported',
      reason: '该操作不在一步移动类助手范围内，请手动操作或改为移动、冲刺、瞬步或瞬移目标。' }]) })
    assert.equal(result.status, 'unsupported')
    assert.equal(result.proposal, undefined)
    assert.equal(result.steps, 1)
    assert.equal(result.events.filter(event => event.kind === 'tool').length, 0)
    assert.equal(JSON.stringify(task.snapshot), before)
  }
})

test('目标协议：非法stop字段和状态进入有限纠错，不能携带行动或冒充成功', async () => {
  const decisions = [
    { type: 'stop', status: 'awaiting_confirmation', reason: '已同意' },
    { type: 'stop', status: 'needs_input', reason: '' },
    { type: 'stop', status: 'unsupported', reason: ' '.repeat(4) },
    { type: 'stop', status: 'unsupported', reason: '长'.repeat(181) },
    { type: 'stop', status: 'unsupported', reason: '不支持', actionId: 'move:90001:right' },
    { type: 'stop', status: 'needs_input', reason: '请补充', sourceIds: ['move.basic'] },
    { type: 'stop', status: 'needs_input', missing: 'diagonal' },
    { type: 'stop', status: 'unsupported', missing: 'move_direction' },
    { type: 'stop', status: 'needs_input', missing: 'move_direction', reason: '请向斜上移动。' },
  ]
  for (const decision of decisions) {
    const task = input('接近终点'), before = JSON.stringify(task.snapshot)
    const result = await runTacticalAgent(task, { model: queue([decision]) })
    assert.equal(result.status, 'failed')
    assert.equal(result.steps, 3)
    assert.equal(result.proposal, undefined)
    assert.ok(result.events.some(event => ['INVALID_OUTPUT', 'INVALID_STOP'].includes(event.errorCode ?? '')))
    assert.equal(JSON.stringify(task.snapshot), before)
  }
})

test('目标协议：停止输出错误会回填上下文，修正后可以正常追问', async () => {
  const history: ChatMessage[][] = []
  const result = await runTacticalAgent(input('按上次指定的方向移动。'), { model: queue([
    { type: 'stop', status: 'needs_input', reason: '', actionId: 'fake' },
    { type: 'stop', status: 'needs_input', reason: '请补充本次要移动的方向。' },
  ], history) })
  assert.equal(result.status, 'needs_input')
  assert.equal(result.steps, 2)
  assert.ok(history[1].some(message => message.role === 'user' && message.content.includes('"ok":false') && message.content.includes('INVALID_OUTPUT')))
  assert.equal(result.proposal, undefined)
})

test('追问后方向、道具或目标格不符时，即使行动和来源真实也不能提交', async () => {
  for (const kind of ['move', 'blink', 'teleport'] as const) {
    const task = input('按指定方式行动。')
    const state = task.snapshot as ReturnType<typeof createGame>
    if (kind !== 'move') state.players[0].hand.push({ uid: 90003, toolId: kind })
    const legal = listTacticalActions(state, 'human')
    const selected = legal.find(a => a.kind === kind && (kind !== 'move' || a.dir === 'up'))!
    task.goal = tacticalFollowUpGoal(task.goal, selected)
    const before = JSON.stringify(task)
    const actionId = legal.find(a => a.kind === 'move' && a.dir === 'right')!.actionId
    const result = await runTacticalAgent(task, { chunks, model: queue([
      { type: 'tool', name: 'list_actions', args: { kind: 'move' } },
      { type: 'tool', name: 'inspect_action', args: { actionId } },
      { type: 'tool', name: 'lookup_rules', args: { query: 'move.basic' } },
      { type: 'final', actionId, reason: '向右移动。', sourceIds: ['move.basic'] },
    ]) })
    assert.equal(result.status, 'failed', task.goal)
    assert.equal(result.proposal, undefined)
    assert.equal(result.events.filter(e => e.errorCode === 'FOLLOW_UP_MISMATCH').length, 3)
    assert.equal(JSON.stringify(task), before)
  }
})

test('瞬步和瞬移不能偷换目标格，纠错后只接受最近一次补充的坐标', async () => {
  for (const kind of ['blink', 'teleport'] as const) {
    const task = input('按我选择的格子行动。')
    const state = task.snapshot as ReturnType<typeof createGame>
    state.players[0].hand = [{ uid: 90003, toolId: kind }]
    const choices = listTacticalActions(state, 'human')
    const first = choices[0]!, last = choices[1]!
    assert.notDeepEqual(first.target, last.target)
    task.goal = tacticalFollowUpGoal(tacticalFollowUpGoal(task.goal, first), last)
    const source = 'tool.' + kind
    const rules = [{ ...chunks[0]!, id: source, title: kind, text: '按指定位置落地。' }]
    const history: ChatMessage[][] = []
    const propose = (actionId: string) => ({ type: 'final', actionId, reason: '按所选坐标行动。', sourceIds: [source] })
    const result = await runTacticalAgent(task, { chunks: rules, model: queue([
      { type: 'tool', name: 'list_actions', args: { kind, target: first.target } },
      { type: 'tool', name: 'inspect_action', args: { actionId: first.actionId } },
      { type: 'tool', name: 'lookup_rules', args: { query: source } },
      propose(first.actionId),
      { type: 'tool', name: 'list_actions', args: { kind, target: last.target } },
      { type: 'tool', name: 'inspect_action', args: { actionId: last.actionId } },
      propose(last.actionId),
    ], history) })
    assert.ok(history[4]?.some(m => m.content.includes('FOLLOW_UP_MISMATCH')))
    assert.equal(result.status, 'awaiting_confirmation')
    assert.equal(result.proposal?.actionId, last.actionId)
    assert.equal(result.steps, 7)
  }
})
