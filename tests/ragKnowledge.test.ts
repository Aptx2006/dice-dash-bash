import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { TERRAINS } from '../src/game/terrains.ts'
import { TOOLS } from '../src/game/tools.ts'
import { loadKnowledge, retrieve, splitKnowledge } from '../server/rag/knowledge.ts'

test('每张牌按名称查询命中对应规则，区分同名地形和工具', async () => {
  const chunks = await loadKnowledge()
  const special: Record<string, string> = { roll: 'phase.roll', move: 'move.basic', end: 'phase.end', storm: 'character.storm' }
  for (const card of Object.values(TOOLS)) {
    const expected = special[card.id] ?? 'tool.' + card.id.toLowerCase()
    assert.equal(retrieve(chunks, card.name + '怎么用？')[0]?.chunk.id, expected, card.name)
  }
  assert.equal(retrieve(chunks, '拳击球')[0].chunk.id, 'terrain.punchball')
  assert.equal(retrieve(chunks, '大炮发射火箭')[0].chunk.id, 'terrain.cannon')
})

test('棋盘上的每个地形名称均可直接查到对应规则', async () => {
  const chunks = await loadKnowledge()
  for (const { label } of Object.values(TERRAINS)) {
    const first = retrieve(chunks, label)[0]
    assert.ok(first?.chunk.keywords.includes(label), label)
  }
  assert.equal(retrieve(chunks, '拳击球会把我弹回几格？')[0].chunk.id, 'terrain.punchball')
  assert.equal(retrieve(chunks, '路过大炮会开炮吗？')[0].chunk.id, 'terrain.cannon')
})

test('风暴问答检索到吸附、席位竞争、完整持续时间和恢复语义', async () => {
  const hit = retrieve(await loadKnowledge(), '暴风的风暴巨剑为什么吸附，持续多久，刷新会重新吸吗？')[0]!
  assert.equal(hit.chunk.id, 'character.storm')
  for (const rule of ['曼哈顿距离1至3', '固定席位顺序', '下一名玩家的回合结束', '不重新吸附或延长', '普通移动和投射物']) {
    assert.ok(hit.chunk.text.includes(rule), rule)
  }
})

test('知识库按完整标题切分，编号唯一，来源行号与正文对应', async () => {
  const chunks = await loadKnowledge()
  const source = await readFile(new URL('../knowledge/rules-v1.md', import.meta.url), 'utf8')
  const lines = source.split('\n')
  assert.equal(chunks.length, 39)
  assert.equal(new Set(chunks.map(chunk => chunk.id)).size, chunks.length)
  for (const chunk of chunks) {
    assert.equal(chunk.rulesVersion, 'game-v10')
    assert.equal(chunk.source, 'knowledge/rules-v1.md')
    const [start, end] = chunk.sourceLines
    const raw = lines.slice(start - 1, end).join('\n')
    assert.ok(raw.startsWith(`## ${chunk.id} | ${chunk.title}`))
    assert.ok(raw.includes(chunk.text.split('\n')[0]))
    assert.ok(chunk.text.includes('源码:'))
    assert.ok(chunk.keywords.length > 0)
  }
})

test('房间问答区分服务重启恢复与数据丢失，保留跨设备条件', async () => {
  const chunks = await loadKnowledge()
  const lobby = retrieve(chunks, '联机房间怎么加入，需要几个人？').find(hit => hit.chunk.id === 'lobby.local')!
  assert.match(lobby.chunk.text, /6位房间码/)
  assert.doesNotMatch(lobby.chunk.text, /尚未开放|后续功能/)
  const reconnect = retrieve(chunks, '断线后怎么重连，房间关闭能恢复吗？').find(hit => hit.chunk.id === 'room.reconnect')!
  assert.match(reconnect.chunk.text, /SQLite/)
  assert.match(reconnect.chunk.text, /损坏或版本不兼容时不能恢复/)
  assert.match(reconnect.chunk.text, /20秒/)
  assert.equal(retrieve(chunks, '房间服务重启后还能恢复对局吗？')[0].chunk.id, 'room.reconnect')
})

test('教学/练习存档与记录查询的知识跟随当前行为', async () => {
  const chunks = await loadKnowledge()
  const hits = retrieve(chunks, '继续基础教学会覆盖练习存档吗？')
  assert.ok(hits.some(hit => hit.chunk.id === 'tutorial.basic'))
  assert.ok(hits.some(hit => hit.chunk.id === 'save.local'))
  const tutorial = chunks.find(chunk => chunk.id === 'tutorial.basic')!
  assert.ok(tutorial.text.includes('单独保存'))
  assert.ok(tutorial.text.includes('取消方向选择不消耗移动牌'))
  assert.ok(chunks.find(chunk => chunk.id === 'save.local')!.text.includes('最近40条'))
})

test('选格道具问答包含确认、取消不耗牌及危险地形结算', async () => {
  const chunks = await loadKnowledge()
  const teleport = retrieve(chunks, '瞬移选格以后取消会扣牌吗，毒气能当目标吗？').find(hit => hit.chunk.id === 'tool.teleport')!.chunk.text
  assert.match(teleport, /确认使用才消耗牌/)
  assert.match(teleport, /预览和取消均不耗牌/)
  assert.match(teleport, /毒气.*返回出生点/)
  assert.match(chunks.find(chunk => chunk.id === 'tool.blink')!.text, /高亮等同于安全/)
})

test('非当前玩家领奖与奖励超时问题检索到所有者、队列和原回合恢复规则', async () => {
  const hits = retrieve(await loadKnowledge(), '别人回合被钩锁拉到幸运格，谁领奖，奖励超时会跳过原回合吗？')
  const lucky = hits.find(hit => hit.chunk.id === 'terrain.lucky')!.chunk.text
  const timer = hits.find(hit => hit.chunk.id === 'phase.timer')!.chunk.text
  assert.match(lucky, /实际触发奖励的玩家/)
  assert.match(lucky, /非当前玩家.*别人回合领取自己的奖励/)
  assert.match(lucky, /按触发顺序排队/)
  assert.match(lucky, /恢复被中断的回合开始、行动或回合结束阶段/)
  assert.match(timer, /独立30秒/)
  assert.match(timer, /每份排队奖励各有一份30秒/)
  assert.match(timer, /不交出原回合/)
  assert.match(timer, /不重新补满75秒/)
  assert.match(timer, /没有开启回合计时就没有这份奖励倒计时/)
})

test('奖励隐私与刷新问答保留候选可见范围和两份剩余时间', async () => {
  const chunks = await loadKnowledge()
  const privacy = retrieve(chunks, '奖励隐私：别人能看到我领取的奖励牌名吗？')[0].chunk
  assert.equal(privacy.id, 'room.authority')
  assert.match(privacy.text, /候选牌只发给实际领奖的人/)
  assert.match(privacy.text, /后续排队奖励的候选.*对所有客户端隐藏/)
  assert.match(privacy.text, /不展示私有奖励牌名/)
  const saved = retrieve(chunks, '奖励时刷新后继续对局，会重置剩余计时吗？').find(hit => hit.chunk.id === 'save.local')!.chunk.text
  assert.match(saved, /分别保存奖励剩余时间与被冻结的原回合剩余时间/)
  assert.match(saved, /不会重新投骰、再次发牌或把奖励时间重新补满/)
})

test('三条抽检规则保持完整条件和例外，没有被长度切断', async () => {
  const chunks = await loadKnowledge()
  assert.match(chunks.find(c => c.id === 'phase.end')!.text, /再次使用“结束”才交出行动权/)
  assert.match(chunks.find(c => c.id === 'tool.teleport')!.text, /不能是坑洞/)
  assert.match(chunks.find(c => c.id === 'terrain.danger')!.text, /经过毒气但最终未停在毒气上/)
  for (let index = 1; index < chunks.length; index++) {
    assert.ok(chunks[index - 1].sourceLines[1] < chunks[index].sourceLines[0])
  }
})

test('单规则问题检索正确，分数与命中词可检查', async () => {
  const chunks = await loadKnowledge()
  const hits = retrieve(chunks, '行动阶段按一次结束牌会立刻交出回合吗？')
  assert.equal(hits[0].chunk.id, 'phase.end')
  assert.ok(hits[0].score >= 2)
  assert.ok(hits[0].matchedTerms.includes('结束牌'))
})

test('多规则问题Top-3包含冲刺、瞬移和终点结算', async () => {
  const chunks = await loadKnowledge()
  const ids = retrieve(chunks, '3点移动牌先用冲刺变成几点？最后瞬移到终点能本回合获胜吗？').map(hit => hit.chunk.id)
  assert.deepEqual(new Set(ids), new Set(['tool.sprint', 'tool.teleport', 'result.finish']))
})

test('无依据、含糊指代、空问题和非法k不返回伪相关片段', async () => {
  const chunks = await loadKnowledge()
  for (const question of ['金币兑换现金比例和提现手续费', '这个怎么用', '这个道具怎么用？', '']) {
    assert.deepEqual(retrieve(chunks, question), [])
  }
  assert.deepEqual(retrieve(chunks, '瞬移', Number.NaN), [])
  assert.deepEqual(retrieve(chunks, '瞬移', 0), [])
})

test('知识库版本、乱码、重复编号与缺元数据会被拒绝', () => {
  assert.throws(() => splitKnowledge('## phase.roll | 投骰\n关键词: 投骰\n源码: x\n内容'), /规则版本/)
  assert.throws(() => splitKnowledge('规则版本: v1\n\uFFFD'), /乱码/)
  const block = '## phase.roll | 投骰\n关键词: 投骰\n源码: x\n完整内容\n'
  assert.throws(() => splitKnowledge('规则版本: v1\n' + block + block), /重复/)
  assert.throws(() => splitKnowledge('规则版本: v1\n## phase.roll | 投骰\n无元数据'), /缺少/)
})
