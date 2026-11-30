import { aiStep } from '../src/game/ai.ts'
import { CHARACTERS } from '../src/game/characters.ts'
import { createGame, isolatedSimulation, withGameRandom } from '../src/game/engine.ts'
import { MAPS } from '../src/game/maps.ts'
import type { GameState } from '../src/game/types.ts'

// 有限的离线整局回归；不连接玩家房间、存档或模型，不用于评价胜率。
const characters = CHARACTERS.filter(character => character.id !== 'robot')
const stepLimit = 1500
const cases = MAPS.flatMap(map => Array.from({ length: 12 }, (_, index) => {
  const seed = index + 1
  return isolatedSimulation(() => {
    let value = seed >>> 0
    const random = () => {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0
      return value / 4294967296
    }
    const playerCount = [2, 4, 8][index % 3]!
    const airdrop = seed % 2 === 0
    const state = withGameRandom(random, () => createGame({ mapId: map.id, aiMode: 'rules',
      mechanisms: { airdrop, turnTimer: false },
      players: Array.from({ length: playerCount }, (_, i) => ({
        name: `回归机器人${i + 1}`, isAI: true, isHost: i === 0,
        characterId: characters[(seed + i) % characters.length]!.id,
        pieceColor: ['#f2a75c', '#5f8d95', '#b188bc', '#81a56c'][i % 4]!,
      })),
    }))
    let steps = 0
    let failure: string | null = null
    while (!state.finished && steps < stepLimit) {
      const before = gameplayKey(state)
      if (!withGameRandom(random, () => aiStep(state, random))) { failure = 'AI拒绝推进'; break }
      steps++
      if (gameplayKey(state) === before) { failure = 'AI返回成功但局面没有推进'; break }
    }
    if (!state.finished && !failure) failure = `超过${stepLimit}步仍未完赛`
    return { mapId: map.id, seed, playerCount, airdrop, characters: state.players.map(player => player.characterId),
      steps, turns: state.turnNumber, finished: state.finished, failure,
      ...(failure ? { failureState: state } : {}),
    }
  }, seed)
}))
const failed = cases.filter(record => record.failure)
console.log(JSON.stringify({ createdAt: new Date().toISOString(), synthetic: true, mode: 'rules-only',
  scope: '三图、固定种子、2/4/8名规则AI、空投开关的有限整局推进检查；不含模型、网络与演出，不证明策略最优或云端胜率。',
  summary: { races: cases.length, finished: cases.filter(record => record.finished).length,
    failed: failed.length, maxSteps: Math.max(...cases.map(record => record.steps)), stepLimit }, cases,
}, null, 2))
if (failed.length) process.exitCode = 1

function gameplayKey(state: GameState) {
  return JSON.stringify({ ...state, logs: [], effects: [] })
}
