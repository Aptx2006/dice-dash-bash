// Browser streams contain decoded bytes. A compressed Content-Length cannot enforce this limit.
export const AI_RESPONSE_LIMIT = 512 * 1024

export async function readAiJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('invalid-response')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let json = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > AI_RESPONSE_LIMIT) throw new Error('invalid-response')
      json += decoder.decode(value, { stream: true })
    }
    return JSON.parse(json + decoder.decode())
  } catch {
    void reader.cancel().catch(() => {})
    throw new Error('invalid-response')
  } finally {
    reader.releaseLock()
  }
}

export function readLocalSuggestion(response: Response) {
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {})
    throw new Error(response.status === 429 ? 'rate-limit' : 'service-unavailable')
  }
  return readAiJson(response)
}
