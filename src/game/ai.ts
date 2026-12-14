import type { Cell, Dir, GameState, PlayerState, ToolInstance } from './types.ts'
import { DIRS, sameCell } from './types.ts'
import {
  activePlayer,
  adjacentFreeCells,
  blinkCells,
  brakeStops,
  canUseTool,
  chooseReward,
  computeSlideTargets,
  decisionPlayer,
  distanceToGoal,
  findGoal,
  isolatedSimulation,
  leapTargets,
  playAdjacentTool,
  playBlinkTool,
  playDirectionTool,
  playEndCard,
  playLeapCard,
  playLeapTool,
  playRollCard,
  playSimpleTool,
  playTeleportTool,
  playTow,
  resolveMoveCard,
  teleportCells,
  tileAt,
  towCandidates,
} from './engine.ts'
import { TOOLS } from './tools.ts'

function clone(state: GameState): GameState {
  // 推演不需要历史日志和视觉特效，排除它们可避免长对局中反复复制无关数据。
  return JSON.parse(JSON.stringify({ ...state, logs: [], effects: [] })) as GameState
}

function scorePosition(state: GameState, player: PlayerState, avoidPits = false): number {
  if (player.finishedTurn) return -1000
  return distanceToGoal(state, player.cell, { avoidPits })
}

interface MovePlan { uid: number; dir: Dir; stopAfter?: number; score: number; finishes: boolean }

function planMove(state: GameState, player: PlayerState, avoidPits = false): MovePlan | null {
  let best: MovePlan | null = null
  const seenPoints = new Set<number>()
  for (const moveCard of player.hand.filter(card => card.toolId === 'move')) {
    const points = moveCard.points ?? 0
    if (points <= 0 || seenPoints.has(points)) continue
    seenPoints.add(points)
    const choices: { dir: Dir; stopAfter?: number }[] = DIRS.map(dir => ({ dir }))
    if (player.characterId === 'russell' && points > 1) {
      for (const path of computeSlideTargets(state, player, points)) {
        for (const stopAfter of brakeStops(player, path)) choices.push({ dir: path.dir, stopAfter })
      }
    }
    for (const { dir, stopAfter } of choices) {
      const sim = clone(state)
      const simPlayer = activePlayer(sim)
      const before = sim.pigs.length + sim.wallets.length
      isolatedSimulation(() => resolveMoveCard(sim, dir, stopAfter, moveCard.uid))
      let score = scorePosition(sim, simPlayer, avoidPits)
      const after = sim.pigs.length + sim.wallets.length
      if (after < before) score -= 1.5
      const plan = { uid: moveCard.uid, dir, stopAfter, score, finishes: !!simPlayer.finishedTurn }
      if (plan.finishes) return plan
      if (!best || score < best.score) best = plan
    }
  }
  return best && best.score < scorePosition(state, player, avoidPits) ? best : null
}

function improvesWithSprint(state: GameState, uid: number, current: MovePlan | null): boolean {
  const sim = clone(state)
  isolatedSimulation(() => playSimpleTool(sim, uid))
  const boosted = planMove(sim, activePlayer(sim))
  return !!boosted && (boosted.finishes || !current || boosted.score < current.score)
}

function safeLandingDistance(state: GameState, cell: Cell): number {
  const kind = tileAt(state, cell).kind
  return kind === 'pit' || kind === 'poison' ? Infinity : distanceToGoal(state, cell, { avoidPits: true })
}

function bestLeap(state: GameState, player: PlayerState, points: number) {
  let best: { dir: Dir; distance: number } | undefined
  for (const { dir, cells } of leapTargets(state, player, points)) {
    const distance = safeLandingDistance(state, cells[0]!)
    if (distance < (best?.distance ?? Infinity)) best = { dir, distance }
  }
  return best
}

function prefersLeap(state: GameState, player: PlayerState): boolean {
  if (player.characterId !== 'flandi' || !player.hand.some(card => card.toolId === 'leap' && card.system)) return false
  const current = scorePosition(state, player, true)
  let betterRolls = 0, totalGain = 0
  for (let points = 1; points <= 6; points++) {
    const leapDistance = Math.min(current, bestLeap(state, player, points)?.distance ?? current)
    let slideDistance = current
    for (const { cells } of computeSlideTargets(state, player, points + player.savedMove)) {
      slideDistance = Math.min(slideDistance, safeLandingDistance(state, cells.at(-1)!))
    }
    const gain = slideDistance - leapDistance
    if (gain > 0) betterRolls++
    totalGain += gain
  }
  // 至少半数点面改善、且平均拉近一格以上时，才值得放弃工具骰。
  return betterRolls >= 3 && totalGain >= 6
}

function toolScore(toolId: ToolInstance['toolId']): number {
  switch (toolId) {
    case 'sprint':
      return 90
    case 'teleport':
      return 70
    case 'leap':
      return 65
    case 'hook':
      return 60
    case 'blink':
      return 50
    case 'punch':
      return 40
    case 'basketball':
      return 35
    case 'rocket':
      return 30
    case 'bomb':
      return 25
    case 'tow':
      return 20
    case 'balance':
      return 15
    default:
      return 0
  }
}

function tryPlayDirectionTool(state: GameState, instance: ToolInstance): boolean {
  const player = activePlayer(state)
  const current = scorePosition(state, player) - state.players
    .filter(candidate => candidate.id !== player.id)
    .reduce((sum, candidate) => sum + scorePosition(state, candidate), 0) * 0.35
  let best: { dir: Dir; score: number } | null = null
  for (const dir of DIRS) {
    const sim = clone(state)
    isolatedSimulation(() => playDirectionTool(sim, instance.uid, dir))
    const score = scorePosition(sim, activePlayer(sim))
    const opponentsAdvanced = sim.players
      .filter((p) => p.id !== player.id)
      .reduce((sum, p) => sum + scorePosition(sim, p), 0)
    const combined = score - opponentsAdvanced * 0.35
    if (!best || combined < best.score) best = { dir, score: combined }
  }
  if (best && best.score < current - 0.4) {
    playDirectionTool(state, instance.uid, best.dir)
    return true
  }
  return false
}

function landingCells(state: GameState, player: PlayerState, toolId: 'blink' | 'teleport'): Cell[] {
  return toolId === 'blink' ? blinkCells(state, player) : teleportCells(state)
}

function rewardScore(state: GameState, player: PlayerState, card: ToolInstance): number {
  const phase = state.pendingReward?.resumePhase ?? state.phase
  const acting = activePlayer(state).id === player.id
  if (card.toolId === 'blink' || card.toolId === 'teleport') {
    const goal = findGoal(state)
    if (acting && (phase === 'action' || phase === 'turnEnd') && tileAt(state, goal).kind === 'goal'
      && landingCells(state, player, card.toolId).some(cell => sameCell(cell, goal))) return 120
  }
  // 非当前玩家也可能被击退至奖励格，只参考领奖者自己的手牌。
  if (card.toolId === 'sprint' && (!acting || phase !== 'action' || !player.hand.some(c => c.toolId === 'move'))) return 10
  return toolScore(card.toolId)
}

function tryFinishByLanding(state: GameState, player: PlayerState): boolean {
  const goal = findGoal(state)
  if (tileAt(state, goal).kind !== 'goal') return false
  for (const card of player.hand) {
    if (card.toolId === 'leap' && canUseTool(state, card)) {
      const landing = leapTargets(state, player, card.points ?? 0).find(path => sameCell(path.cells[0]!, goal))
      if (landing) {
        playLeapTool(state, card.uid, landing.dir)
        return true
      }
    }
    if (card.toolId !== 'blink' && card.toolId !== 'teleport') continue
    if (!canUseTool(state, card) || !landingCells(state, player, card.toolId).some(cell => sameCell(cell, goal))) continue
    const play = card.toolId === 'blink' ? playBlinkTool : playTeleportTool
    play(state, card.uid, goal)
    return true
  }
  return false
}

function tryPlayLanding(state: GameState, player: PlayerState, uid: number, toolId: 'blink' | 'teleport'): boolean {
  const current = distanceToGoal(state, player.cell)
  let best: Cell | null = null
  let bestDist = current
  for (const cell of landingCells(state, player, toolId)) {
    const terrain = tileAt(state, cell).kind
    if (terrain === 'pit' || terrain === 'poison') continue
    const dist = distanceToGoal(state, cell)
    if (dist < bestDist) {
      bestDist = dist
      best = cell
    }
  }
  if (!best || current - bestDist < (toolId === 'teleport' ? 4 : 1)) return false
  const play = toolId === 'blink' ? playBlinkTool : playTeleportTool
  play(state, uid, best)
  return true
}

function tryPlayTow(state: GameState, instance: ToolInstance): boolean {
  const candidates = towCandidates(state)
  if (!candidates.length) return false
  let best: { targetId: string; dir: Dir; gain: number } | null = null
  for (const target of candidates) {
    const before = scorePosition(state, target)
    for (const dir of DIRS) {
      const sim = clone(state)
      isolatedSimulation(() => playTow(sim, instance.uid, target.id, dir))
      const simulatedTarget = sim.players.find(candidate => candidate.id === target.id)!
      const gain = scorePosition(sim, simulatedTarget) - before
      if (!best || gain > best.gain) best = { targetId: target.id, dir, gain }
    }
  }
  if (best && best.gain > 0) {
    playTow(state, instance.uid, best.targetId, best.dir)
    return true
  }
  return false
}

function tryPlayBombOrWall(state: GameState, instance: ToolInstance, random = Math.random): boolean {
  const player = activePlayer(state)
  if (instance.toolId === 'bomb') {
    const nearOpponent = state.players.some(
      (p) => p.id !== player.id && Math.abs(p.cell.x - player.cell.x) + Math.abs(p.cell.y - player.cell.y) <= 2,
    )
    if (nearOpponent) {
      playSimpleTool(state, instance.uid)
      return true
    }
    return false
  }
  if (instance.toolId === 'buildwall' || instance.toolId === 'wallet') {
    const cells = adjacentFreeCells(state, player)
    if (cells.length) {
      playAdjacentTool(state, instance.uid, cells[Math.floor(random() * cells.length)])
      return true
    }
  }
  return false
}

export function aiStep(state: GameState, random = Math.random): boolean {
  if (state.finished) return false
  const player = decisionPlayer(state)
  if (!player.isAI) return false

  if (state.pendingReward) {
    if (state.pendingReward.playerId !== player.id) return false
    let bestIndex = 0
    let bestScore = -1
    state.pendingReward.options.forEach((option, index) => {
      const score = rewardScore(state, player, option)
      if (score > bestScore) { bestScore = score; bestIndex = index }
    })
    chooseReward(state, bestIndex)
    return true
  }

  // 避免 AI 连续保留无法用出的库存，导致手牌与推演成本无限增长。
  const systemCards = player.hand.filter((card) => card.system)
  const inventory = player.hand.filter((card) => !card.system)
  if (inventory.length > 10) {
    const ranked = inventory
      .map((card, index) => ({ card, index, score: card.toolId === 'move' ? 100 : rewardScore(state, player, card) }))
      .sort((a, b) => b.score - a.score || b.index - a.index)
      .slice(0, 10)
      .sort((a, b) => a.index - b.index)
      .map((entry) => entry.card)
    player.hand = [...ranked, ...systemCards]
  }

  const teachingTurn = state.mapId === 'tutorial' && state.turnNumber <= 2
  if (state.phase === 'turnStart') {
    if (!teachingTurn && prefersLeap(state, player)) {
      playLeapCard(state)
      return true
    }
    if (player.hand.some((t) => t.toolId === 'roll')) {
      playRollCard(state)
      return true
    }
    playEndCard(state)
    return true
  }

  if (!teachingTurn && (state.phase === 'action' || state.phase === 'turnEnd') && tryFinishByLanding(state, player)) return true

  if (state.phase === 'action') {
    const moveCard = player.hand.find((t) => t.toolId === 'move')
    const move = moveCard ? planMove(state, player) : null
    // 教学机器人的首轮只示范移动与交出回合，避免随机瞬移抢先结束教学。
    if (teachingTurn || move?.finishes) {
      if (move) resolveMoveCard(state, move.dir, move.stopAfter, move.uid)
      else playEndCard(state)
      return true
    }
    const tools = player.hand.filter((t) => !['move', 'end', 'roll'].includes(t.toolId))
    tools.sort((a, b) => toolScore(b.toolId) - toolScore(a.toolId))

    let checkedSprint = false
    for (const instance of tools) {
      if (!canUseTool(state, instance)) continue
      switch (instance.toolId) {
        case 'sprint':
          // 冲刺固定增强第一张移动牌，同一局面的多张冲刺只需推演一次。
          if (checkedSprint) break
          checkedSprint = true
          if (moveCard && improvesWithSprint(state, instance.uid, move)) {
            playSimpleTool(state, instance.uid)
            return true
          }
          break
        case 'teleport':
        case 'blink':
          if (tryPlayLanding(state, player, instance.uid, instance.toolId)) return true
          break
        case 'leap': {
          const landing = bestLeap(state, player, instance.points ?? 0)
          if (landing && landing.distance < scorePosition(state, player, true)) {
            playLeapTool(state, instance.uid, landing.dir)
            return true
          }
          break
        }
        case 'hook':
          if (tryPlayDirectionTool(state, instance)) return true
          break
        case 'punch':
        case 'basketball':
        case 'rocket':
          if (tryPlayDirectionTool(state, instance)) return true
          break
        case 'tow':
          if (tryPlayTow(state, instance)) return true
          break
        case 'bomb':
        case 'buildwall':
          if (tryPlayBombOrWall(state, instance, random)) return true
          break
        case 'balance': {
          const mc = player.hand.find((t) => t.toolId === 'move')
          if (mc && (mc.points ?? 0) >= 4) {
            playSimpleTool(state, instance.uid)
            return true
          }
          break
        }
        default:
          break
      }
    }

    if (moveCard) {
      // 出牌成功的分支已返回，局面未变时复用冲线检查的推演。
      const choice = move ?? (state.tiles.some(row => row.some(tile => tile.kind === 'pit')) ? planMove(state, player, true) : null)
      if (choice) {
        resolveMoveCard(state, choice.dir, choice.stopAfter, choice.uid)
        return true
      }
    }

    playEndCard(state)
    return true
  }

  if (state.phase === 'turnEnd') {
    if (teachingTurn) {
      playEndCard(state)
      return true
    }
    for (const instance of player.hand.filter((t) => t.toolId !== 'end')) {
      if (!canUseTool(state, instance)) continue
      if (instance.toolId === 'wallet' || instance.toolId === 'buildwall') {
        if (tryPlayBombOrWall(state, instance, random)) return true
      }
      if (instance.toolId === 'bomb') {
        if (tryPlayBombOrWall(state, instance, random)) return true
      }
    }
    playEndCard(state)
    return true
  }

  return false
}

export function aiToolName(toolId: ToolInstance['toolId']): string {
  return TOOLS[toolId].name
}
