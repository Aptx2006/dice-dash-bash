import test from 'node:test'
import assert from 'node:assert/strict'
import { AI_RESPONSE_LIMIT, readAiJson, readLocalSuggestion } from '../src/agent/readAiResponse.ts'
import { createRoomApi } from '../src/network/client.ts'
import { tacticalFailureMessage } from '../src/agent/tacticalSession.ts'

test('中文字符跨分块仍可读取，接受恰好达到字节上限的响应', async () => {
  const bytes = new TextEncoder().encode('"终点"')
  const response = new Response(new ReadableStream({
    start(c) {
      c.enqueue(bytes.slice(0, 2))
      c.enqueue(bytes.slice(2))
      c.enqueue(new Uint8Array(AI_RESPONSE_LIMIT - bytes.length).fill(32))
      c.close()
    },
  }))
  assert.equal(await readLocalSuggestion(response), '终点')
})

test('忽略偏小的长度声明，超限立即取消上游流并释放锁', async () => {
  let cancelled = false
  const response = new Response(new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(AI_RESPONSE_LIMIT).fill(32))
      c.enqueue(new Uint8Array([49]))
    },
    cancel() { cancelled = true },
  }), { headers: { 'Content-Length': '1' } })
  await assert.rejects(readAiJson(response), /invalid-response/)
  assert.ok(cancelled)
  assert.equal(response.body?.locked, false)
})

test('错误状态不能携带可确认建议，非 JSON 限流仍有提示', async () => {
  const data = { runId: 'old', status: 'awaiting_confirmation', proposal: {} }
  assert.throws(() => readLocalSuggestion(Response.json(data, { status: 503 })), /service-unavailable/)
  for (const status of [429, 401, 503]) {
    const api = createRoomApi(async () => new Response(status === 503 ? JSON.stringify(data) : 'error', { status }))
    await assert.rejects(api.suggest({ roomId: 'r', token: 'test' }, '前进', new AbortController().signal),
      (error: unknown) => tacticalFailureMessage(error).includes(status === 429 ? '请求较多' : status === 401 ? '身份已失效' : '暂时无法'))
  }
})

test('坏编码和损坏 JSON 不回显原文', async () => {
  for (const body of ['private content', new Uint8Array([34, 255, 34])]) {
    await assert.rejects(readAiJson(new Response(body)), { message: 'invalid-response' })
  }
})
