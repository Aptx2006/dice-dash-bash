import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createGame } from '../src/game/engine.ts'

// Compile the actual Vue template without a browser or a saved match.
async function mountChoices() {
  const url = new URL('../src/components/MovementChoices.vue', import.meta.url)
  const { descriptor } = parse(readFileSync(url, 'utf8'))
  const script = compileScript(descriptor, { id: 'movement', inlineTemplate: true })
  const code = stripTypeScriptTypes(script.content).replace(/from (['"])(.*?)\1/g,
    (_, quote, path) => 'from ' + quote + (path.startsWith('.') ? new URL(path, url).href : import.meta.resolve(path)) + quote)
  return (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).default
}

test('罗素移动面板切换制动点不出牌，比较碰撞落点，取消与确认发出不同事件', async () => {
  const component = await mountChoices()
  const state = createGame({ mapId: 'race1', players: [
    { name: '罗素', isAI: false, characterId: 'russell', pieceColor: '#112233', isHost: true },
    { name: '对手', isAI: true, characterId: 'robot', pieceColor: '#eeeeee', isHost: false },
  ], mechanisms: { airdrop: false, turnTimer: false } })
  state.phase = 'action'
  state.players[0].cell = { x: 2, y: 5 }
  state.players[0].hand = [{ uid: 55, toolId: 'move', points: 3 }]
  for (const x of [2, 3, 4, 5]) state.tiles[5][x] = { x, y: 5, kind: x === 5 ? 'punchball' : 'floor' }
  const before = JSON.stringify(state)
  const events: unknown[][] = []
  const setup = () => component.setup({ state, playerId: 'human', uid: 55 },
    { expose() {}, emit: (...args: unknown[]) => events.push(args) })
  const render = setup()
  function controls(render: Function) {
    const nodes: any[] = []
    function visit(node: any) {
      if (!node || typeof node !== 'object') return
      nodes.push(node)
      if (Array.isArray(node.children)) node.children.forEach(visit)
    }
    visit(render({}, []))
    return {
      right: nodes.find(node => node.props?.['aria-label']?.startsWith('向右移动')).props,
      select: (step: number) => nodes.find(node => node.type === 'select').props.onChange({ target: { value: String(step) } }),
      cancel: nodes.find(node => node.children === '取消').props.onClick,
    }
  }
  assert.match(controls(render).right['aria-label'], /落点\(3,5\).*拳击球/)
  controls(render).select(2)
  assert.match(controls(render).right['aria-label'], /第2步制动.*落点\(4,5\)/)
  assert.deepEqual(events, [])
  controls(render).cancel()
  assert.deepEqual(events, [['cancel']])
  assert.equal(JSON.stringify(state), before)
  const reopened = setup()
  assert.match(controls(reopened).right['aria-label'], /拳击球/)
  controls(reopened).select(2)
  controls(reopened).right.onClick()
  assert.deepEqual(events[1], ['choose', 'right', 2])
})
