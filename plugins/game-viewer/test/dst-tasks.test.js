import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dstTasks } from '../public/dst-tasks.js'

function events(...rows) {
  return rows.map(({ type, commandId = 'torch', ...fields }, i) =>
    ({ id: 'e' + i, kind: type, commandId, at: i, detail: { type, ...fields } }))
}
const start = { type: 'started', command: '准备火把', scope: { trials: true } }
const plan = { type: 'plan', steps: [{ kind: 'mine', target: '8' }], actionId: 'mine',
  acquisition: { active: 'axe', root: 'torch' },
  work: { source: 'rock1', tool: 'pickaxe', item: 'flint', expected: 1 },
  knowledge: { mode: 'full', build: '123', recipe: { known: true, id: 'axe', ingredients: { flint: 1 } } } }
const result = { type: 'result', planId: 'mine', outcome: 'done',
  effects: [{ verified: true, finished: true, sourceDrops: { flint: 1 }, nearbyDrops: { flint: 2, log: 3 } }] }
const finish = { type: 'finished', status: 'done', message: '已完成', evidence: { modelRequests: 0 } }
const observation = { prefab: 'rock1', action: 'mine', item: 'flint', season: 'autumn',
  code: 'source_drop', quantity: 1, confidence: 'observed', confirmed: 1, contradicted: 0 }

test('rescue supersedes a pending plan and shows separate damage, nearby fire and remaining light', () => {
  const [task] = dstTasks(events(start, plan,
    { type: 'plan', actionId: 'guard.1', replaced: 'mine', steps: [{ kind: 'rescue', item: 'fire' }] },
    { type: 'result', planId: 'guard.1', outcome: 'done', event: { kind: 'rescue', success: true,
      before: { lastHit: { cause: 'fire', loss: 3 }, flame: { prefab: 'evergreen' }, temperature: 65 },
      actions: ['escape', 'equip torch'] }, observation: { survival: { torchSeconds: 68 } } }))
  assert.equal(task.path[0].status, 'interrupted')
  assert.equal(task.path[1].title, '紧急避险 火焰')
  assert.match(task.path[1].text, /伤害 火焰.*附近火源 evergreen.*体温 65.*远离危险.*装备 火把.*68 秒/)
})

test('repair records link to decisions and distinguish local transformations from repeated rejections', () => {
  const [task] = dstTasks(events(start,
    { type: 'decision', repairs: [{ field: 'plan', detail: '展开层级' }] },
    { type: 'decision', repairs: [{ field: 'memory[1]', warning: true, detail: '忽略一项' }] },
    { type: 'decision', failure: 'invalid_plan', problem: { field: 'steps', reason: '冲突', attempt: 2 } }))
  assert.equal(task.repairs[0].event, 'e1')
  assert.match(task.repairs[0].text, /展开层级/)
  assert.ok(task.repairs[1].warning)
  assert.equal(task.issues.length, 1)
  assert.match(task.issues[0].title, /连续 2 次/)
  assert.equal(task.issues[0].event, 'e3')
})

test('groups interleaved commands, links plans to receipts, and keeps drops separate from gains', () => {
  const [a, b] = dstTasks(events(start, plan, { type: 'dispatch', actionId: 'mine' },
    { ...start, commandId: 'axe', command: '准备斧头' }, { ...plan, commandId: 'axe' },
    { ...result, learning: [observation] }, { type: 'plan', actionId: 'pick', steps: [{ kind: 'gather', item: 'flint' }] },
    { type: 'result', planId: 'pick', changes: [{ item: 'flint', before: 0, after: 1 }], outcome: 'done' },
    finish, { type: 'skill_store', status: 'saved' }))
  assert.equal(a.path.length, 2)
  assert.equal(a.path[0].event, 'e5')
  assert.match(a.path[0].text, /先准备斧头.*预计 燧石 ×1.*确认掉落 燧石 ×1/)
  assert.doesNotMatch(a.path[0].text, /原木|×2|0 → 1/)
  assert.match(a.path[1].text, /燧石 0 → 1/)
  assert.deepEqual(a.hits.map(h => h.title), ['角色配方', '静态来源'])
  assert.equal(a.status, 'done')
  assert.equal(a.requests, 0)
  assert.equal(a.learned.length, 1)
  assert.equal(b.path[0].status, 'pending')
  assert.equal(b.learned.length, 0)
})

test('distinguishes unavailable tools and static leads from an actual experiment', () => {
  const [report] = dstTasks(events(start, { type: 'finished', status: 'blocked', code: 'dependency_cycle',
    message: '缺少燧石', acquisition: { unavailable: [{ message: '制作镐子本身还缺燧石' }] },
    knowledge: { materials: [{ item: 'flint', possible: [{ prefab: 'rock1' }], candidates: [] }] },
    evidence: { hypothesisAttempts: 0, deficits: [{ item: 'flint', missing: 1 }] } }))
  assert.equal(report.trial, '未触发试验')
  assert.equal(report.hits[0].title, '仅有静态线索')
  assert.equal(report.learned.length, 0)
  assert.deepEqual(report.issues.map(i => i.title), ['排除路线', '停止原因'])
  assert.match(report.issues[1].text, /dependency_cycle/)
})

test('shows the most recent evidence per season, preserves counterexamples and labels unreturned plans', () => {
  const [report] = dstTasks(events(start, { ...plan, work: undefined,
    trial: { ...observation, basis: 'observed', prior: { confirmed: 2 } } },
  { ...result, learning: [{ ...observation, code: 'other_drops', confidence: 'disputed', quantity: 0, contradicted: 1 },
    { ...observation, season: 'spring' }] },
  { type: 'plan', actionId: 'late', steps: [{ kind: 'walk_to' }] },
  { type: 'finished', status: 'cancelled', message: '接管', evidence: { trial: { outcome: 'other_drops' } } }))
  assert.equal(report.learned.length, 2)
  assert.equal(report.learned[0].warning, true)
  assert.match(report.learned[0].text, /暂停复用/)
  assert.equal(report.trial, '试验出现反例')
  assert.equal(report.path.at(-1).status, 'unknown')
  assert.ok(report.hits.some(hit => hit.title === '复用经验'))
})

test('older records without task IDs stay on the event timeline', () => {
  assert.deepEqual(dstTasks(events({ type: 'plan', commandId: null })), [])
  const [partial] = dstTasks(events(result))
  assert.equal(partial.path[0].event, 'e0')
  assert.equal(partial.trial, undefined)
  assert.equal(partial.learned.length, 0)
})
