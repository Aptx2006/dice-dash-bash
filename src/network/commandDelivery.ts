import type { RoomCommand, RoomCommandReceipt, RoomView } from './types.ts'
import { RoomRequestError } from './client.ts'

export type DeliveryPhase = 'idle' | 'sending' | 'checking' | 'retrying' | 'uncertain' | 'confirmed' | 'rejected' | 'cancelled'
export interface CommandEnvelope { requestId: string; expectedRevision: number; command: RoomCommand }
interface DeliveryOptions {
  send: (request: CommandEnvelope, signal: AbortSignal) => Promise<RoomView | null>
  receipt: (requestId: string, signal: AbortSignal) => Promise<RoomCommandReceipt>
  apply: (view: RoomView) => void
  onPhase: (phase: DeliveryPhase) => void
}
const uncertain = (error: unknown) => error instanceof RoomRequestError
  && (['CONNECTION_FAILED', 'INVALID_RESPONSE'].includes(error.code) || error.status >= 500)

/** 同一操作始终沿用原编号、版本和参数；无法确认时保留任务，禁止悄悄另发操作。 */
export function createCommandDelivery(input: CommandEnvelope, options: DeliveryOptions) {
  const envelope: CommandEnvelope = JSON.parse(JSON.stringify(input))
  const controller = new AbortController()
  let phase: DeliveryPhase = 'idle', running = false, attempted = false
  const setPhase = (next: DeliveryPhase) => { phase = next; options.onPhase(next) }
  function apply(view: RoomView | null) { if (!controller.signal.aborted && view) options.apply(view) }
  async function send() {
    const view = await options.send(JSON.parse(JSON.stringify(envelope)), controller.signal)
    if (controller.signal.aborted) return false
    apply(view); setPhase('confirmed'); return true
  }
  async function check() {
    setPhase('checking')
    const receipt = await options.receipt(envelope.requestId, controller.signal)
    if (controller.signal.aborted) return false
    if (receipt.requestId !== envelope.requestId) throw new RoomRequestError('INVALID_RESPONSE', '操作回执无法识别。')
    apply(receipt.snapshot)
    if (receipt.status === 'applied') { setPhase('confirmed'); return true }
    // 回执仅保留最近128次。未找到时不能当成失败；版本变化后旧操作不能再提交。
    if (receipt.snapshot.revision !== envelope.expectedRevision) throw new RoomRequestError('STALE_STATE', '局面已经更新，未重新执行旧操作。请按最新画面继续。', 409)
    return false
  }
  return {
    get phase() { return phase },
    cancel() { controller.abort(); setPhase('cancelled') },
    async run(): Promise<boolean> {
      if (running || controller.signal.aborted || phase === 'rejected') return false
      if (phase === 'confirmed') return true
      running = true
      try {
        if (!attempted) {
          attempted = true; setPhase('sending')
          try { return await send() } catch (error) { if (!uncertain(error)) throw error }
        }
        if (await check()) return true
        if (controller.signal.aborted) return false
        setPhase('retrying')
        try { return await send() } catch (error) { if (!uncertain(error)) throw error }
        if (await check()) return true
        if (!controller.signal.aborted) setPhase('uncertain')
        return false
      } catch (error) {
        if (controller.signal.aborted) return false
        if (uncertain(error)) { setPhase('uncertain'); return false }
        setPhase('rejected'); throw error
      } finally { running = false }
    },
  }
}
