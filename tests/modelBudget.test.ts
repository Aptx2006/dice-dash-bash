import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createModelBudget } from '../server/modelBudget.ts'

test('S22 云端对手达到上限后，真人仍有房间额度，跨窗口在途任务仍占并发', () => {
  let time = 0
  const budget = createModelBudget(() => time)
  function complete(bot: boolean) {
    assert.equal(budget.reserve('room-a', bot), true)
    budget.release()
  }
  for (let i = 0; i < 10; i++) complete(true)
  assert.equal(budget.reserve('room-a', true), false)
  for (let i = 0; i < 5; i++) complete(false)
  time = 599_999
  assert.equal(budget.reserve('room-a'), false)
  assert.equal(budget.reserve('room-b'), true)
  assert.equal(budget.reserve(), true)
  time++
  assert.equal(budget.reserve('room-a'), false)
  budget.release()
  complete(true)
  budget.release()
})
