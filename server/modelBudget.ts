/** Counts analysis tasks, including tasks still running across a window boundary. */
export function createModelBudget(now = Date.now) {
  let active = 0, requests = 0, start = now()
  const rooms = new Map<string, { total: number; bots: number }>()
  function hasCapacity() {
    const time = now()
    if (time - start >= 600_000) {
      start = time
      requests = 0
      rooms.clear()
    }
    return active < 2 && requests < 30
  }
  function reserve(roomId?: string, bot = false) {
    if (!hasCapacity()) return false
    if (roomId) {
      const count = rooms.get(roomId) ?? { total: 0, bots: 0 }
      if (count.total >= 15 || (bot && count.bots >= 10)) return false
      count.total++
      if (bot) count.bots++
      rooms.set(roomId, count)
    }
    requests++
    active++
    return true
  }
  return { hasCapacity, reserve, release: () => { active-- } }
}
