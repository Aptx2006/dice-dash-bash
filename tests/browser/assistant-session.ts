/// <reference types="vite/client" />
import { createApp, h, reactive } from 'vue'
import TacticalAssistant from '../../src/components/TacticalAssistant.vue'
import { createGame } from '../../src/game/engine.ts'
import { sameCell } from '../../src/game/types.ts'
import {
  createTacticalSnapshot, executeTacticalAction, listTacticalActions, tacticalSnapshotKey,
  type TacticalAction,
} from '../../src/game/tactical.ts'
import type { TacticalRunResult, TacticalSource } from '../../src/agent/types.ts'
import type { RemoteGameControls } from '../../src/network/types.ts'
import rulesText from '../../knowledge/rules-v1.md?raw'
import '../../src/style.css'

// 仅在本页内存运行：没有 fetch、房间连接、玩家存档读写或模型调用。
// 使用生产组件和规则引擎；响应由下面的显式按钮注入，不证明服务端或模型质量。
const state = reactive(createGame({
  mapId: 'tutorial', aiMode: 'rules', mechanisms: { airdrop: false, turnTimer: false },
  players: [
    { name: '受控场景玩家', isAI: false, characterId: 'villager', pieceColor: '#f2a75c', isHost: true },
    { name: '静止测试对手', isAI: true, characterId: 'robot', pieceColor: '#5f8d95', isHost: false },
  ],
}))
state.phase = 'action'
state.dice = { move: 3, toolName: '受控场景不投骰' }
state.players[0]!.hand = [
  { uid: 98001, toolId: 'move', points: 3 },
  { uid: 98002, toolId: 'move', points: 2 },
  { uid: 98003, toolId: 'end', system: true },
]
state.players[1]!.cell = { x: 3, y: 4 }
state.players[1]!.hand = []
const coordinateCase = new URLSearchParams(location.search).get('clarify') === 'teleport'
const sprintCase = new URLSearchParams(location.search).has('sprint')
if (sprintCase) {
  state.players[0]!.hand.push({ uid: 98005, toolId: 'sprint' })
  state.tiles[6]![4]!.kind = 'pit'
  if (new URLSearchParams(location.search).has('brake')) {
    state.players[0]!.characterId = 'russell'
    state.tiles[6]![2] = { x: 2, y: 6, kind: 'conveyor', dir: 'right' }
  }
}
if (coordinateCase) state.players[0]!.hand.push({ uid: 98004, toolId: 'teleport' })
if (new URLSearchParams(location.search).has('cannon')) {
  state.players[0]!.name = state.players[1]!.name = '同名选手'
  state.players[1]!.cell = { x: 4, y: 6 }
  state.tiles[6]![3] = { x: 3, y: 6, kind: 'cannon', dir: 'right' }
  state.tiles[6]![5]!.kind = 'pit'
}

interface RequestJob {
  id: number
  goal: string
  snapshotKey: string
  action: TacticalAction
  from: { x: number; y: number }
  handUids: number[]
  aborted: boolean
  delivered: boolean
  resolve: (result: TacticalRunResult) => void
}
const jobs = reactive<RequestJob[]>([])
const logs = reactive<string[]>([])
const metrics = reactive({ confirmCalls: 0, executions: 0, manualExecutions: 0, appliedEvents: 0 })
const revision = reactive({ value: 1 })
const clock = reactive<{ deadlineAt: number | null }>({ deadlineAt: null })
function record(message: string) {
  logs.unshift(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${message}`)
}

// 来源直接摘取仓库知识文件，不调用检索服务。
const ruleId = sprintCase ? 'tool.sprint' : 'move.basic'
const ruleLines = rulesText.replace(/\r\n/g, '\n').split('\n')
const startLine = ruleLines.findIndex(line => line.startsWith(`## ${ruleId} |`))
if (startLine < 0) throw new Error('受控场景找不到真实移动规则章节')
let endLine = startLine + 1
while (endLine < ruleLines.length && !ruleLines[endLine]!.startsWith('## ')) endLine++
const source: TacticalSource = {
  id: ruleId, title: ruleLines[startLine]!.replace(`## ${ruleId} | `, ''),
  text: ruleLines.slice(startLine + 1, endLine).join('\n').trim(),
  source: 'knowledge/rules-v1.md（本页直接摘录，未运行RAG检索）',
  sourceLines: [startLine + 1, endLine],
}

function suggest(goal: string, signal: AbortSignal): Promise<TacticalRunResult> {
  const snapshot = createTacticalSnapshot(state, 'human')
  const candidates = listTacticalActions(snapshot, 'human')
  const id = jobs.length + 1
  // 奇数请求优先右移，偶数请求优先上移，使 A/B 可区分；编号始终来自真实合法候选。
  const direction = goal.includes('补充移动方向向右') ? 'right' : id % 2 ? 'right' : 'up'
  const coord = goal.match(/补充瞬移目标格为\((\d+), (\d+)\)/)
  const action = (sprintCase && candidates.find(candidate => candidate.kind === 'sprint'))
    || (coord && candidates.find(candidate => candidate.kind === 'teleport' && candidate.target
    && sameCell(candidate.target, { x: Number(coord[1]), y: Number(coord[2]) })))
    || candidates.find(candidate => candidate.kind === 'move' && candidate.dir === direction) || candidates[0]
  if (!action) return Promise.reject(new Error('受控场景没有合法移动候选，请重置'))
  return new Promise<TacticalRunResult>(resolve => {
    const job = reactive<RequestJob>({
      id, goal, snapshotKey: tacticalSnapshotKey(snapshot), action: { ...action },
      from: { ...snapshot.players[0]!.cell }, handUids: snapshot.players[0]!.hand.map(card => card.uid),
      aborted: signal.aborted, delivered: false, resolve,
    })
    jobs.push(job)
    signal.addEventListener('abort', () => {
      job.aborted = true
      record(`请求 #${id} 收到取消；受控传输故意继续等待，以测试迟到结果。`)
    }, { once: true })
    record(`请求 #${id} 已捕获目标“${goal}”及合法候选 ${action.actionId}；等待手动返回。`)
  })
}

function deliver(latest: boolean, clarify = false) {
  const waiting = jobs.filter(job => !job.delivered)
  const job = latest ? waiting[waiting.length - 1] : waiting[0]
  if (!job) return
  job.delivered = true
  const reason = `受控响应 #${job.id}：请求目标“${job.goal}”；固定选择请求时真实合法候选“${job.action.label}”，不是模型推荐。`
  const result: TacticalRunResult = {
    runId: `controlled-ui-${job.id}`, status: clarify ? 'needs_input' : 'awaiting_confirmation',
    reason: clarify ? coordinateCase ? '请补充瞬移的目标格坐标。' : '请补充移动方向。' : reason,
    model: 'controlled-ui-response / 非云端', steps: 0, elapsedMs: 0, usage: null,
    sources: [{ ...source, sourceLines: [...source.sourceLines] }],
    events: [{
      id: 1, step: 0, time: new Date().toISOString(), durationMs: 0, kind: 'stop', status: 'ok',
      title: `受控响应 #${job.id}，非云端`,
      detail: '按钮主动返回请求时的合法候选；没有执行模型、Harness或RAG检索。',
    }],
    ...(clarify ? { missing: coordinateCase ? 'teleport_target' : 'move_direction' } : { proposal: {
      actionId: job.action.actionId, label: job.action.label, reason,
      expiresAt: Date.now() + 60_000, sourceIds: [source.id],
    } }),
  }
  job.resolve(result)
  record(`已返回请求 #${job.id}${job.aborted ? '（已取消，仍故意返回）' : ''}；是否展示由真实组件决定。`)
}

function applySuggestion(actionId: string, runId: string): Promise<boolean> {
  metrics.confirmCalls++
  const binding = jobs.find(job => job.delivered && `controlled-ui-${job.id}` === runId && job.action.actionId === actionId)
  // 不在 fixture 中过滤重复调用：每一次都计数并调用真实引擎，由生产组件和引擎验证。
  const result = executeTacticalAction(state, 'human', actionId, binding?.snapshotKey ?? '')
  if (result.ok) { metrics.executions++; revision.value++ }
  record(`确认调用 #${metrics.confirmCalls} → ${result.ok ? '真实引擎执行成功' : `真实引擎拒绝：${result.error}`}；runId=${runId}，actionId=${actionId}`)
  return Promise.resolve(result.ok)
}

function manualMove() {
  const candidates = listTacticalActions(state, 'human').filter(action => action.kind === 'move')
  const action = candidates.find(candidate => candidate.dir === 'right') ?? candidates[0]
  if (!action) { record('没有可执行的手动移动，请重置独立场景。'); return }
  const result = executeTacticalAction(state, 'human', action.actionId, tacticalSnapshotKey(state))
  if (result.ok) { metrics.manualExecutions++; revision.value++ }
  record(`手动移动 → ${result.ok ? action.label : result.error}；旧建议应由组件失效处理。`)
}

const remote: RemoteGameControls = {
  roomId: 'CONTROLLED_UI', hostId: 'fixture', members: [], isHost: true,
  connected: true, busy: false, get revision() { return revision.value },
  get deadlineAt() { return clock.deadlineAt }, timerHoldUntil: null, serverOffsetMs: 0, thinkingPlayerName: '', pauseReason: '',
  submit: async () => { record('本页不提供真实房间命令。'); return false },
  suggest, applySuggestion,
  discardSuggestion: async runId => { record(`收到撤销任务 ${runId}`) },
}

function button(label: string, handler: () => void, disabled = false) {
  return h('button', { type: 'button', onClick: handler, disabled }, label)
}
function metric(label: string, value: number | string) {
  return h('div', [label, h('strong', String(value))])
}

createApp({
  render() {
    const human = state.players[0]!
    const hasWaiting = jobs.some(job => !job.delivered)
    const canInteract = !state.finished && state.phase === 'action' && !state.pendingReward
      && state.players[state.activeIndex]!.id === 'human'
    return h('main', { class: 'fixture-shell' }, [
      h('header', { class: 'fixture-banner' }, [
        h('h1', '战术助手会话回归 · 受控响应 / 非云端 / 不读写玩家存档'),
        h('p', '直接挂载真实 TacticalAssistant；仅在内存构造独立棋局，响应故意忽略取消。此页仅验证前端会话、失效和明确确认，不是服务端验收，也不证明模型质量或真实RAG效果。'),
      ]),
      h('div', { class: 'fixture-layout' }, [
        h('aside', { class: 'fixture-controls' }, [
          h('section', { class: 'fixture-box' }, [
            h('h2', '受控操作'),
            h('div', { class: 'fixture-buttons' }, [
              button('返回最早请求', () => deliver(false), !hasWaiting),
              button('返回最新请求', () => deliver(true), !hasWaiting),
              button('返回结构化追问', () => deliver(true, true), !hasWaiting),
              button('手动移动（使旧局面过期）', manualMove, !canInteract),
              button('开始15秒回合时钟', () => { clock.deadlineAt = Date.now() + 15_000; record('开启受控回合期限，真实等待15秒。') }),
              button('把回合期限缩至4秒', () => { clock.deadlineAt = Date.now() + 4_000; record('模拟联机时钟更新，结束时间调整至4秒后。') }),
              button('重置独立场景', () => location.reload()),
            ]),
            h('p', '“返回”按钮不会替玩家确认。奇数请求优先真实右移候选，偶数请求优先真实上移候选；不会调用云端或自动调度AI。'),
          ]),
          h('section', { class: 'fixture-box', 'aria-label': '执行计数与局面' }, [
            h('h2', '真实引擎与组件计数'),
            h('div', { class: 'fixture-metrics', 'aria-live': 'polite' }, [
              metric('收到确认调用', metrics.confirmCalls), metric('建议执行成功', metrics.executions),
              metric('手动执行成功', metrics.manualExecutions), metric('组件 applied 事件', metrics.appliedEvents),
              metric('玩家手牌数', human.hand.length), metric('玩家坐标', `(${human.cell.x},${human.cell.y})`),
            ]),
            h('p', `阶段：${state.phase}；场景修订：${revision.value}；手牌UID：${human.hand.map(card => card.uid).join('、')}`),
            h('p', '每次 applySuggestion 都直接交给真实引擎，没有额外去重或缓存；“收到确认调用”可揭示UI是否重复提交。'),
          ]),
          h('section', { class: 'fixture-box' }, [
            h('h2', '建议复验顺序'),
            h('ol', [
              h('li', '请求A → 取消 → 改目标B并重新分析 → 返回最新B → 返回最早A；应只显示B，执行次数仍为0。'),
              h('li', '得到建议A → 修改目标B → 再改回A；原确认按钮应保持消失，不能恢复执行。'),
              h('li', '分析等待中点击“手动移动” → 返回原响应；应提示局面改变，不能出现可执行旧建议。'),
              h('li', '分析等待中按Esc关闭 → 返回响应 → 重开；不能显示迟到建议，焦点应返回开关。'),
              h('li', '新建议明确确认；预期收到确认调用1、成功1、applied事件1，并消耗一张移动牌。'),
              h('li', '分析中收起面板 → 返回受控响应 → 开关应提示待确认；重新展开后仍需确认，原请求未收到取消。'),
              h('li', '收起等待任务后手动移动 → 返回原响应；旧任务应被取消且不能出现确认按钮。收起待确认建议后等60秒，再展开应显示过期。'),
              h('li', '开始15秒时钟后发起分析。等待至剩余5秒或手动缩至4秒，然后返回旧响应。界面应保留手动出牌入口、建议执行计数为0。'),
            ]),
          ]),
          h('section', { class: 'fixture-box', 'aria-label': '受控请求队列' }, [
            h('h2', `请求队列 · ${jobs.filter(job => !job.delivered).length}条待返回`),
            ...jobs.map(job => h('article', { class: 'fixture-job', key: job.id }, [
              h('p', `#${job.id} · ${job.delivered ? '已返回' : '等待返回'} · ${job.aborted ? '已收到取消' : '未取消'}`),
              h('p', `原目标：${job.goal}`),
              h('code', job.action.actionId),
              h('p', `原坐标(${job.from.x},${job.from.y})；原手牌UID ${job.handUids.join('、')}；${job.snapshotKey === tacticalSnapshotKey(state) ? '原快照与当前相同' : '原快照已过期'}`),
            ])),
          ]),
          h('section', { class: 'fixture-box' }, [
            h('h2', '场景日志'),
            h('ul', { class: 'fixture-log', 'aria-live': 'polite' }, logs.map((entry, index) => h('li', { key: `${index}-${entry}` }, entry))),
          ]),
        ]),
        h('section', { class: 'fixture-stage', 'aria-label': '真实战术助手组件测试区' }, [
          h('div', { class: 'fixture-stage-note' }, [
            h('h2', '真实组件测试区'),
            h('p', '右下角打开战术助手。以下仅是7×7内存棋局示意：我=玩家，对=静止对手；没有加载或保存你的对局。'),
            h('div', { class: 'fixture-board', 'aria-label': '独立内存棋盘示意' }, state.tiles.flatMap(row => row.map(tile => {
              const player = state.players.find(player => player.cell.x === tile.x && player.cell.y === tile.y)
              const kind = player?.id === 'human' ? 'human' : player ? 'opponent' : tile.kind === 'wall' ? 'wall' : ''
              const label = player ? player.id === 'human' ? '我' : '对' : tile.kind === 'wall' ? '墙' : tile.kind === 'goal' ? '终' : tile.kind === 'start' ? '起' : ''
              return h('span', { class: ['fixture-cell', kind], title: `(${tile.x},${tile.y})`, key: `${tile.x}-${tile.y}` }, label)
            }))),
          ]),
          h(TacticalAssistant, {
            state, myId: 'human', canInteract, remote,
            onApplied: () => { metrics.appliedEvents++; record('真实组件发出 applied 事件。') },
          }),
        ]),
      ]),
    ])
  },
}).mount('#app')
