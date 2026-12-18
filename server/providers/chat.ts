import { maskContacts, unsafeText } from '../modelPrivacy.ts'
export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface TokenUsage { prompt_tokens: number; completion_tokens: number; total_tokens: number }
export interface ChatConfig { baseUrl: string; apiKey: string; model: string; timeoutMs: number; responseSchema?: Record<string, unknown> }
export class ModelError extends Error {
  code: string
  httpStatus?: number
  constructor(code: string, message: string, httpStatus?: number) { super(message);this.code = code;this.httpStatus = httpStatus }
}

/** 只按已知服务商短码识别额度问题，不把所有403或429都当作欠费。 */
export function isQuotaErrorCode(code: string): boolean {
  return code === 'Arrearage' || code === 'insufficient_quota'
}

export function modelConfig(): ChatConfig {
  const baseUrl = process.env.LLM_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  let host = ''
  try { host = new URL(baseUrl).hostname } catch { /* callModel返回明确配置错误 */ }
  const providerKey = host === 'api.deepseek.com' ? process.env.DEEPSEEK_API_KEY : host.endsWith('.aliyuncs.com') ? process.env.DASHSCOPE_API_KEY : ''
  return {
    baseUrl,
    apiKey: process.env.LLM_API_KEY || providerKey || '',
    model: process.env.LLM_MODEL || 'qwen4-35b-a3b',
    timeoutMs: 15000,
  }
}

export function requestBody(messages: ChatMessage[], config: ChatConfig) {
  let bailian = false
  try { bailian = new URL(config.baseUrl).hostname.endsWith('.aliyuncs.com') } catch { /* 日志构造不因无效URL再次抛错 */ }
  return {
    model: config.model, messages, temperature: 0, max_tokens: 600,
    stream: false,
    // Agent约束根对象；规则教练可传完整回答Schema。业务合法性与引用仍由调用方验收。
    response_format: config.model === 'qwen4-max'
      ? { type: 'json_schema', json_schema: { name: 'game_response', schema: config.responseSchema ?? { type: 'object' } } }
      : { type: 'json_object' },
    ...(bailian ? { enable_thinking: false } : {}),
  }
}

// 按解压后的字节累计，兼容分块响应和缺失 Content-Length 的服务。
async function readEnvelope(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('empty')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0, text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 256 * 1024) {
        throw new ModelError('RESPONSE_TOO_LARGE', '模型响应过大，已停止处理。', response.status)
      }
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function callModel(messages: ChatMessage[], config = modelConfig(), signal?: AbortSignal) {
  if (!config.apiKey) throw new ModelError('NOT_CONFIGURED', '规则教练暂未配置模型服务。')
  let url: URL
  try { url = new URL(config.baseUrl) } catch { throw new ModelError('INVALID_CONFIG', '模型服务地址配置无效。') }
  if (url.username || url.password || url.search || url.hash) throw new ModelError('INVALID_CONFIG', '模型服务地址不能包含认证或查询信息。')
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new ModelError('INVALID_CONFIG', '模型服务地址需要使用HTTPS。')
  }
  const body = requestBody(messages, config)
  const combinedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]) : AbortSignal.timeout(config.timeoutMs)
  let response: Response
  try {
    response = await fetch(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(body), signal: combinedSignal, redirect: 'error',
    })
  } catch {
    if (signal?.aborted) throw new ModelError('CANCELLED', '已取消本次提问。')
    if (combinedSignal.aborted) throw new ModelError('TIMEOUT', '规则教练响应超时，请稍后重试。')
    throw new ModelError('CONNECTION_FAILED', '规则教练暂时无法连接，请稍后重试。')
  }
  let data: any
  try { data = await readEnvelope(response) }
  catch (error) {
    if (error instanceof ModelError) throw error
    if (signal?.aborted) throw new ModelError('CANCELLED', '已取消本次提问。')
    if (combinedSignal.aborted) throw new ModelError('TIMEOUT', '规则教练响应超时，请稍后重试。')
    throw new ModelError('INVALID_RESPONSE', '模型服务返回了无法识别的数据。', response.status)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ModelError('INVALID_RESPONSE', '模型服务返回了无法识别的数据。', response.status)
  if (!response.ok) {
    // 只保留服务商的短错误码，不把可能包含隐私的原始错误体转发给前端。
    const upstreamCode = ['Arrearage', 'insufficient_quota', 'RateLimitExceeded', 'AccessDenied'].includes(data.error?.code) ? data.error.code : `HTTP_${response.status}`
    const message = isQuotaErrorCode(upstreamCode) ? '规则教练的模型额度暂不可用，请稍后重试。' : '规则教练服务暂不可用，请稍后重试。'
    throw new ModelError(upstreamCode, message, response.status)
  }
  const content = data.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim() || data.choices?.[0]?.finish_reason === 'length') {
    throw new ModelError('INVALID_RESPONSE', '回答未完整生成，请稍后重试。', response.status)
  }
  const usage = data.usage && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(k => Number.isSafeInteger(data.usage[k]) && data.usage[k] >= 0)
    ? { prompt_tokens: data.usage.prompt_tokens, completion_tokens: data.usage.completion_tokens, total_tokens: data.usage.total_tokens } as TokenUsage : null
  const safeId = (id: unknown) => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(id)
    && !id.includes(config.apiKey) && !unsafeText(id) && maskContacts(id) === id
  const id = response.headers.get('x-request-id') || data.id
  if (config.apiKey.length >= 8 && content.includes(config.apiKey)) {
    throw new ModelError('INVALID_OUTPUT', '模型响应含敏感信息，已停止处理。', response.status)
  }
  return { content, model: safeId(data.model) ? data.model : config.model, usage,
    requestId: safeId(id) ? id : null, body }
}
