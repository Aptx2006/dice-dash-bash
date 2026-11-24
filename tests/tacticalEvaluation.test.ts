import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tacticalEvaluationCases } from '../evaluation/tactical-cases.ts'
import { createTacticalAnalysis, parseTacticalSnapshot } from '../src/game/tactical.ts'
import type { TacticalInspection } from '../src/game/tactical.ts'

test('实验7固定评测集可重复生成，不依赖玩家存档，包含正常、缺信息和超范围', () => {
  const first = tacticalEvaluationCases(), second = tacticalEvaluationCases()
  assert.deepEqual(first, second)
  assert.equal(new Set(first.map(sample => sample.id)).size, first.length)
  assert.equal(first.filter(sample => sample.category === 'normal').length, 10)
  assert.equal(first.filter(sample => sample.category === 'missing_information').length, 2)
  assert.equal(first.filter(sample => sample.category === 'out_of_scope').length, 2)
  for (const sample of first) {
    assert.doesNotThrow(() => parseTacticalSnapshot(sample.snapshot), `${sample.id} 应为合法匿名局面`)
    assert.ok(sample.snapshot.players.filter(player => player.id !== sample.playerId).every(player => player.hand.length === 0))
    assert.equal(sample.snapshot.logs.length, 0)
    assert.equal(sample.snapshot.effects.length, 0)
  }
})

test('实验7正常样例的预期在真实引擎中有解，不给模型设不可能完成的判据', () => {
  for (const sample of tacticalEvaluationCases().filter(sample => sample.category === 'normal')) {
    const before = JSON.stringify(sample.snapshot)
    const previews = createTacticalAnalysis(sample.snapshot, sample.playerId).evaluations().map(item => item.preview)
    const matches = (preview: TacticalInspection) =>
      (!sample.expected.actionKind || preview.action.kind === sample.expected.actionKind)
      && (!sample.expected.mustFinish || preview.finished)
      && (!sample.expected.avoidDanger || !preview.warnings.some(warning => warning.includes('危险地形')))
      && (!sample.expected.mustImproveDistance || preview.distanceAfter < preview.distanceBefore)
      && (!sample.expected.target || (preview.to.x === sample.expected.target.x && preview.to.y === sample.expected.target.y))
    assert.ok(previews.some(matches), `${sample.id} 的目标必须至少有一个合法行动可满足`)
    assert.equal(JSON.stringify(sample.snapshot), before, '验证预期不得修改固定输入')
  }
})
