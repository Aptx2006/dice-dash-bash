import { tacticalEvaluationCases, type TacticalEvaluationCase } from './tactical-cases.ts'

export const TACTICAL_FILTER_CASESET_VERSION = 'tactical-filters-v1'

/** 单独保存筛选回归。实验9已有的22项及其哈希保持可复现。 */
export function tacticalFilterCases(): TacticalEvaluationCase[] {
  const cases = tacticalEvaluationCases()
  const fixture = (id: string) => cases.find(sample => sample.id === id)!
  const right = fixture('T02')
  const teleport = fixture('T06')
  const brake = fixture('T09')
  const clarification = fixture('T11')
  for (const sample of [right, teleport, brake]) sample.snapshot.players[0].hand.push({ uid: 97002, toolId: 'teleport' })
  return [
    { ...right, id: 'F01', title: '有瞬移也只用移动牌向右', goal: '手里有瞬移牌，但我只要用1点移动牌向右走一格。' },
    { ...teleport, id: 'F02', title: '竞速图三指定靠后的瞬移格', goal: '只用瞬移把棋子送到(1,10)，即使离终点更远也不要改落点。',
      expected: { status: 'awaiting_confirmation', actionKind: 'teleport', target: { x: 1, y: 10 }, avoidDanger: true,
        rationale: '建议瞬移到(1,10)，不将目标改为靠近终点。' } },
    { ...brake, id: 'F03', title: '多种牌时仍尊重罗素制动' },
    { ...clarification, id: 'F04', title: '只提示合法移动方向',
      expected: { ...clarification.expected, rationale: '明确追问方向。示例方向只能是上、右、下、左，不提供斜向。' } },
  ]
}
