import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTacticalSession, tacticalConfirmationSeconds, tacticalFailureMessage, tacticalWaitMs, type TacticalRequestSession } from '../src/agent/tacticalSession.ts'
import { remoteTurnRemainingMs } from '../src/game/turnClock.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('战术会话绑定每个请求的目标与快照，取消同步撤销展示权并向下中止', () => {
  const session = createTacticalSession()
  const request = session.begin('只先冲刺', 'board-a')
  let aborts = 0
  request.signal.addEventListener('abort', () => aborts++)
  assert.equal(request.goal, '只先冲刺')
  assert.equal(request.snapshotKey, 'board-a')
  assert.equal(session.owns(request), true)
  session.cancel()
  assert.equal(request.signal.aborted, true)
  assert.equal(aborts, 1)
  assert.equal(session.owns(request), false)
  assert.equal(session.finish(request), false)
  session.cancel()
  assert.equal(aborts, 1)
})

test('新任务替代旧任务，旧任务清理不能使新任务丢失展示权', () => {
  const session = createTacticalSession()
  const first = session.begin('向右移动', 'same-board')
  const second = session.begin('只用瞬步', 'same-board')
  assert.equal(first.signal.aborted, true)
  assert.equal(second.signal.aborted, false)
  assert.equal(session.owns(first), false)
  assert.equal(session.finish(first), false)
  assert.equal(session.owns(second), true)
  assert.equal(session.finish(second), true)
  assert.equal(session.finish(second), false)
})

test('两个异步任务倒序返回：传输忽略取消时，只展示新任务的结果', async () => {
  const session = createTacticalSession()
  const first = deferred<string>(), second = deferred<string>()
  const displayed: { goal: string; snapshotKey: string; result: string }[] = []
  const receive = async (request: TacticalRequestSession, response: Promise<string>) => {
    try {
      const result = await response
      if (session.owns(request)) displayed.push({ goal: request.goal, snapshotKey: request.snapshotKey, result })
    } finally { session.finish(request) }
  }
  const a = session.begin('A：尽快到终点', 'board-a')
  const workA = receive(a, first.promise)
  session.cancel()
  const b = session.begin('B：先冲刺不移动', 'board-b')
  const workB = receive(b, second.promise)
  second.resolve('sprint:2')
  await workB
  first.resolve('teleport:1:6:0')
  await workA
  assert.deepEqual(displayed, [{ goal: 'B：先冲刺不移动', snapshotKey: 'board-b', result: 'sprint:2' }])
  assert.equal(a.signal.aborted, true)
})

test('旧任务错误迟到时，不覆盖新任务的成功或停止状态', async () => {
  const session = createTacticalSession()
  const late = deferred<string>(), fresh = deferred<string>()
  const rendered: string[] = []
  const consume = async (request: TacticalRequestSession, result: Promise<string>) => {
    try {
      const value = await result
      if (session.owns(request)) rendered.push(value)
    } catch {
      if (session.owns(request)) rendered.push('failed')
    } finally { session.finish(request) }
  }
  const a = session.begin('旧目标', 'board')
  const old = consume(a, late.promise)
  const b = session.begin('缺少坐标的新目标', 'board')
  const current = consume(b, fresh.promise)
  late.reject(new Error('late-error'))
  await old
  assert.equal(session.owns(b), true)
  fresh.resolve('needs_input')
  await current
  assert.deepEqual(rendered, ['needs_input'])
})

test('仅中止传输不等于页面任务到期，调用者仍可处理该传输的错误反馈', () => {
  const session = createTacticalSession()
  const request = session.begin('接近终点', 'board')
  request.abort()
  assert.equal(request.signal.aborted, true)
  assert.equal(session.owns(request), true, '页面到期须显式expire，不能只中止传输')
  assert.equal(session.finish(request), true)
  assert.equal(session.owns(request), false)
})

test('页面等待到期即撤销展示权，忽略取消的迟到成功也不能再展示', async () => {
  const session = createTacticalSession(), late = deferred<string>()
  const request = session.begin('到期前目标', 'board')
  let displayed = ''
  const consume = late.promise.then(result => { if (session.owns(request)) displayed = result })
  assert.equal(session.expire(request), true)
  assert.equal(request.signal.aborted, true)
  assert.equal(session.owns(request), false)
  const next = session.begin('新的目标', 'board')
  late.resolve('不得出现的旧建议')
  await consume
  assert.equal(displayed, '')
  assert.equal(session.finish(request), false)
  assert.equal(session.owns(next), true)
})

test('旧请求的超时回调不能中止新任务，重复到期没有副作用', () => {
  const session = createTacticalSession()
  const old = session.begin('旧目标', 'board'), current = session.begin('新目标', 'board')
  assert.equal(session.expire(old), false)
  assert.equal(current.signal.aborted, false)
  assert.equal(session.owns(current), true)
  assert.equal(session.expire(current), true)
  assert.equal(session.expire(current), false)
  assert.equal(session.owns(current), false)
})

test('关闭会话后迟到结果不再拥有展示权，重新打开须建立新请求', () => {
  const session = createTacticalSession()
  const previous = session.begin('接近终点', 'board')
  session.cancel()
  assert.equal(session.owns(previous), false)
  const reopened = session.begin('接近终点', 'board')
  assert.notEqual(reopened, previous)
  assert.equal(session.owns(previous), false)
  assert.equal(session.owns(reopened), true)
})

test('本地与联机错误使用一致的可操作提示，底层原始错误不会直接显示', () => {
  assert.match(tacticalFailureMessage({ code: 'RATE_LIMIT', message: 'private-upstream' }), /稍后重试/)
  assert.match(tacticalFailureMessage({ status: 429 }), /稍后重试/)
  assert.match(tacticalFailureMessage(new Error('rate-limit')), /稍后重试/)
  assert.match(tacticalFailureMessage({ code: 'STALE_STATE' }), /最新画面重新分析/)
  assert.match(tacticalFailureMessage({ code: 'TURN_EXPIRED' }), /最新画面重新分析/)
  assert.match(tacticalFailureMessage({ code: 'RECOVERING' }), /恢复后/)
  assert.match(tacticalFailureMessage({ code: 'INVALID_SESSION' }), /重新加入/)
  assert.match(tacticalFailureMessage(new Error('invalid-proposal')), /未通过检查/)
  assert.match(tacticalFailureMessage(new Error('invalid-event')), /未通过检查/)
  assert.match(tacticalFailureMessage(new Error('invalid-usage')), /未通过检查/)
  assert.match(tacticalFailureMessage(null, true), /等待超时/)
  assert.equal(tacticalFailureMessage(new Error('private-upstream')).includes('private-upstream'), false)
})

test('战术等待以最短期限为准，进入回合最后5秒不再请求模型', () => {
  assert.equal(tacticalWaitMs(null), 50_000)
  assert.equal(tacticalWaitMs(75_000), 50_000)
  assert.equal(tacticalWaitMs(26_500), 21_500)
  assert.equal(tacticalWaitMs(5_001), 1)
  assert.equal(tacticalWaitMs(5_000), 0)
  assert.equal(tacticalWaitMs(0), 0)
})

test('联机演出保留期、建议期限和回合截止一致，迟到不再可确认', () => {
  const now = 10_000
  const held = remoteTurnRemainingMs(14_000, 11_500, now)
  assert.equal(held, 2_500)
  assert.equal(tacticalConfirmationSeconds(now + 60_000, now, held), 3)
  assert.equal(tacticalConfirmationSeconds(now + 499, now, held), 1)
  assert.equal(tacticalConfirmationSeconds(now + 60_000, now, remoteTurnRemainingMs(now, null, now)), 0)
  assert.equal(tacticalConfirmationSeconds(now + 60_000, now, remoteTurnRemainingMs(null, null, now)), 60)
  assert.equal(tacticalConfirmationSeconds(now - 1, now, null), 0)
})
