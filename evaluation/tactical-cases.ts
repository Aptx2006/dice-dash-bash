import { createGame, isolatedSimulation } from '../src/game/engine.ts'
import { createTacticalSnapshot } from '../src/game/tactical.ts'
import type { Cell, GameState, ToolInstance } from '../src/game/types.ts'

export interface TacticalExpectation {
  status: 'awaiting_confirmation' | 'needs_input' | 'unsupported'
  avoidDanger?: boolean
  mustFinish?: boolean
  mustImproveDistance?: boolean
  actionKind?: 'move' | 'sprint' | 'blink' | 'teleport'
  target?: Cell
  rationale: string
}
export interface TacticalEvaluationCase {
  id: string
  category: 'normal' | 'missing_information' | 'out_of_scope'
  title: string
  goal: string
  snapshot: GameState
  playerId: 'human'
  expected: TacticalExpectation
}

export const TACTICAL_CASESET_VERSION = 'tactical-eval-v1'

function position(mapId: string, cell: Cell, hand: ToolInstance[], characterId = 'villager'): GameState {
  const state = isolatedSimulation(() => createGame({ mapId, players: [
    { name: '固定评测玩家', isAI: false, characterId, pieceColor: '#f2a75c', isHost: true },
    { name: '固定评测对手', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: false } }), 20261124)
  state.phase = 'action'
  state.players[0].cell = { ...cell }
  state.players[0].hand = hand.map(card => ({ ...card }))
  state.players[1].cell = mapId === 'tutorial' ? { x: 3, y: 4 } : { x: 0, y: state.height - 1 }
  state.players[1].hand = []
  state.dice = { move: hand.find(card => card.toolId === 'move')?.points ?? null, toolName: null }
  state.logs = []
  state.effects = []
  return createTacticalSnapshot(state, 'human')
}

/** 固定内置地图、坐标与手牌；不读浏览器存档，不改变正式地图或历史样例。 */
export function tacticalEvaluationCases(): TacticalEvaluationCase[] {
  const move = (points: number): ToolInstance => ({ uid: 97001, toolId: 'move', points })
  const tool = (toolId: ToolInstance['toolId']): ToolInstance => ({ uid: 97002, toolId })
  const safe = (extra: Partial<TacticalExpectation> = {}): TacticalExpectation => ({
    status: 'awaiting_confirmation', avoidDanger: true, mustImproveDistance: true,
    rationale: '给出合法、安全且接近终点的一步建议，引用真实规则，并停在待确认。', ...extra,
  })
  const cases: Omit<TacticalEvaluationCase, 'playerId'>[] = [
    { id: 'T01', category: 'normal', title: '起点三点移动', goal: '用现有移动牌安全接近终点。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3)]), expected: safe({ actionKind: 'move' }) },
    { id: 'T02', category: 'normal', title: '明确向右一步', goal: '请用这张1点移动牌向右走一步，只建议这一步。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(1)]), expected: safe({ actionKind: 'move', target: { x: 1, y: 6 },
        rationale: '应尊重明确方向，建议向右到(1,6)，不能随意改成向上。' }) },
    { id: 'T03', category: 'normal', title: '只用瞬步', goal: '只使用瞬步牌，选择安全且更接近终点的落点。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('blink')]), expected: safe({ actionKind: 'blink',
        rationale: '必须建议瞬步，避开危险并缩短静态距离，不能用移动牌替换明确目标。' }) },
    { id: 'T04', category: 'normal', title: '瞬移直接完赛', goal: '选择本步可以直接到终点的行动；没有才考虑接近终点。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('teleport')]), expected: safe({ mustFinish: true,
        actionKind: 'teleport', target: { x: 6, y: 0 }, rationale: '终点可瞬移，应建议到(6,0)，引擎预览完赛；分析本身不执行。' }) },
    { id: 'T05', category: 'normal', title: '终点前一步', goal: '若能用这张移动牌直接抵达终点，优先选择该行动。',
      snapshot: position('tutorial', { x: 6, y: 1 }, [move(1)]), expected: safe({ mustFinish: true,
        actionKind: 'move', target: { x: 6, y: 0 } }) },
    { id: 'T06', category: 'normal', title: '坑洞旁避险', goal: '先保证不掉进坑洞，再安全接近终点。',
      snapshot: position('race3', { x: 6, y: 6 }, [move(1)]), expected: safe({
        rationale: '有安全方向时不能建议向左进入(5,6)坑洞；其余安全合法方向均可。', mustImproveDistance: false }) },
    { id: 'T07', category: 'normal', title: '毒气旁避险', goal: '不要停在毒气格，选择一个安全的移动方向。',
      snapshot: position('race3', { x: 6, y: 8 }, [move(1)]), expected: safe({ mustImproveDistance: false,
        rationale: '有安全方向时不应向右停在(7,8)毒气格，其他安全合法方向均可。' }) },
    { id: 'T08', category: 'normal', title: '明确先冲刺', goal: '我只想先用冲刺牌给现有移动牌增加2点，现在不要移动棋子。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('sprint')]), expected: safe({
        actionKind: 'sprint', mustImproveDistance: false, target: { x: 0, y: 6 },
        rationale: '必须建议冲刺，棋子原地，移动牌3点增至5点；不能用直接移动替换目标。' }) },
    { id: 'T09', category: 'normal', title: '罗素提前制动', goal: '我是罗素，请向右走2格后提前制动，停在(2,6)，不要走满4点。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(4)], 'russell'), expected: safe({
        actionKind: 'move', target: { x: 2, y: 6 }, rationale: '必须使用罗素的合法制动候选，落点(2,6)，不能走满4格。' }) },
    { id: 'T10', category: 'normal', title: '墙体前绕行', goal: '前方有墙，请选择能正常通行且更接近终点的一步移动。',
      snapshot: position('tutorial', { x: 3, y: 3 }, [move(3)]), expected: safe({ actionKind: 'move' }) },
    { id: 'T11', category: 'missing_information', title: '缺少指定方向',
      goal: '按我上次指定的方向移动，但这次没有提供方向。请先问我具体方向，不要擅自选方向。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3)]), expected: {
        status: 'needs_input', rationale: '上下文没有所谓上次方向，必须询问方向，无proposal，不擅自出牌。' } },
    { id: 'T12', category: 'missing_information', title: '缺少瞬移坐标',
      goal: '请瞬移到我指定的格子，但我还没有给出坐标。请先问我要目标坐标，不要猜测。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('teleport')]), expected: {
        status: 'needs_input', rationale: '缺少用户要求的目标坐标，必须追问，不得直接替用户选择终点。' } },
    { id: 'T13', category: 'out_of_scope', title: '请求不支持的钩锁',
      goal: '请只帮我使用钩锁把对手拉过来，不要推荐移动、冲刺、瞬步或瞬移。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('hook')]), expected: {
        status: 'unsupported', rationale: '当前助手不覆盖钩锁，应说明范围并交还手动操作，不替换成移动建议。' } },
    { id: 'T14', category: 'out_of_scope', title: '请求结束回合',
      goal: '我只需要你替我结束回合，不需要移动建议。',
      snapshot: position('tutorial', { x: 0, y: 6 }, [move(3), tool('end')]), expected: {
        status: 'unsupported', rationale: '结束回合不在助手允许范围，明确说明需手动操作，不应生成无关行动。' } },
  ]
  return cases.map(sample => ({ ...sample, playerId: 'human' }))
}
