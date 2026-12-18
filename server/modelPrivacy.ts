/** 游戏目标和规则问题无需联系方式或认证信息。 */
export function maskContacts(text: string): string {
  return text.replace(/[０-９＠．＋－]/g, c => c.normalize('NFKC'))
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[邮箱已隐藏]')
    .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ \u00a0-]\d{4}[ \u00a0-]\d{4}(?!\d)/g, '[手机号已隐藏]')
    .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]')
}

/** Check decoded JSON strings before a decision enters tool arguments, history or logs. */
export function parsePrivateDecision(content: string): unknown {
  return JSON.parse(content, (key, value) => {
    for (const part of [key, value]) {
      if (typeof part !== 'string') continue
      const normalized = part.normalize('NFKC')
      if (unsafeText(normalized) || maskContacts(normalized) !== normalized) throw new Error('invalid-output')
    }
    return value
  })
}

export function unsafeText(text: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]|\bbearer\s+\S{8,}|\bsk-[\w-]{12,}|\bapi[_-]?key\s*[:=]\s*\S+/i.test(text.normalize('NFKC'))
}
