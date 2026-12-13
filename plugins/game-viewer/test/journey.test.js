import test from 'node:test'
import assert from 'node:assert/strict'
import { journeyRows } from '../public/journey.js'

test('paused tasks link earlier strategies, memory, real usage and estimates without future results', () => {
  const journey={root:'a',criteria:[{check:{kind:'survive',days:1},met:false}]}
  const events=[]
  function add(commandId,kind,detail) {
    events.push({id:'e'+events.length,kind,commandId,detail})
  }
  add('legacy','started',{})
  add('a','started',{journey})
  add('a','strategy',{journey:{...journey,strategy:{current:'找树',pending:['捡木头']},
    memoryChanges:[{key:'森林',op:'remember',text:'北面'}]},message:'找树'})
  add('a','decision',{context:{total:6000,limit:12000,parts:{system:1000,game:3500,journey:500},omitted:['tiles']},
    usage:{inputTokens:5000,outputTokens:100}})
  add('a','finished',{status:'paused',journey})
  add('other','started',{journey:{root:'other'}})
  add('other','strategy',{journey,message:'无关任务'})
  add('b','started',{journey,resumeOf:'a'})
  add('b','strategy',{journey:{...journey,reason:'找到树'},message:'转向'})
  add('b','finished',{journey:{...journey,criteria:[{check:{kind:'survive',days:1},met:true}]}})
  assert.equal(journeyRows(events,'legacy'),undefined)
  assert.equal(journeyRows(events,'a').criteria[0].status,'pending')
  const resumed=journeyRows(events,'b')
  assert.equal(resumed.criteria[0].status,'done')
  assert.deepEqual(resumed.strategies.map(s=>s.title),['找树','玩家暂停','恢复原目标','转向'])
  assert.equal(resumed.memory[0].text,'北面')
  assert.match(resumed.usage[0].title,/6000/)
  assert.match(resumed.usage[0].text,/5000/)
  assert.match(resumed.usage[0].text,/tiles/)
})

test('shows strategy conditions and automatic receipt notes beside legacy text', () => {
  const events = []
  function add(kind, detail) {
    events.push({ id: 'e' + events.length, kind, commandId: 'a', detail })
  }
  add('started', { journey: { root: 'a' } })
  for (const trigger of ['找到营地', { kind: 'seconds_to_night', seconds: 180 }, { kind: 'batches', count: 3 }]) {
    add('strategy', { message: '探索', journey: { strategy: { trigger } } })
  }
  add('memory', { changes: [{ op: 'remember', key: '设施 campfire', text: '地块 33,42' }] })
  const rows = journeyRows(events, 'a')
  assert.deepEqual(rows.strategies.map(s => s.text), ['调整条件 找到营地', '调整条件 距夜晚 ≤ 180 秒', '调整条件 执行 3 批'])
  assert.equal(rows.memory[0].text, '地块 33,42')
  assert.match(rows.memory[0].title, /设施 campfire/)
})
