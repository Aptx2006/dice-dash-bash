/** Only the game's UTF-8 JSON wire format is supported. */
export function acceptsJson(type: string | undefined) {
  return /^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(type?.trim() ?? '')
}

export function decodeJson(buffers: Buffer[]): unknown {
  const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers))
  return JSON.parse(body)
}
