import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startBridge } from '../bridge.js'
import { parseDecision, goalMet } from '../decision.js'
import { tokens, workingMemory, budgetPrompt } from '../working-memory.js'
import { createJourney, requiredChecks } from '../journey.js'

const command = '收集火堆必要的材料和食物，顺利度过第一晚'
const base = { day: 1, phase: 'day', health: 1, sampledAt: 1, actor: 'wx78', inventory: {}, equipment: {},
  capabilities: ['gather','wait','craft','place','walk_to'], inLight: true, targets: [], walkRemaining: 96,
  exploredMap: { x: 200, z: 236, seen: 129, tiles: [], frontiers: [{ id:'f:195:233', x:-5, z:-3, distance:33 }] } }
const seed = { kind:'gather', item:'seeds', count:1 }
const wait = { kind:'wait', seconds:3 }
const placed = { kind:'placed', item:'campfire' }
const plan = fields => ({ status:'plan', goal:'任务', message:'继续', check:placed, ...fields })
const done = { status:'done', message:'完成' }
const start = { journey:true, command, worldId:'w', mode:'auto', character:{ prefab:'wx78' }, observation:base }

async function open(t, replies, journalDir) {
  const calls = [], events = []
  const token = 'fixture-p27-token'
  const bridge = await startBridge({ port:0, token, journalDir, record:e => events.push(e), decide:async (input, signal, trace) => {
    calls.push(input)
    const next = replies.shift()
    if (!next) return { status:'blocked', message:'no response' }
    const d = parseDecision(JSON.stringify(next), trace)
    if (!d) trace.failure = 'invalid_plan'
    return d
  } })
  let closed = false
  const close = async () => { if (!closed) { closed = true; await bridge.close() } }
  t.after(close)
  let id = 'a'
  async function send(type, fields = {}) {
    const response = await fetch('http://127.0.0.1:' + bridge.port + '/command', {method:'POST',
      body: JSON.stringify({version:2,token,sessionId:'s',commandId:id,type,...fields})})
    return {http:response.status,...await response.json()}
  }
  async function next() {
    for (let i=0;i<80;i++) {
      const r=await send('status')
      if (!['reviewing','planning','ready','queued'].includes(r.status)) return r
      await delay(5)
    }
    assert.fail('timeout')
  }
  return { calls, events, send, next, close, setId(value) { id=value },
    async result(r, observation, fields={}) {
      const ack=await send('result',{planId:r.plan.id,observation, effects:[],code:'segment_done',outcome:'done',...fields})
      assert.equal(ack.http,200)
      return next()
    } }
}

test('real campfire request keeps survival and food after placing, fixes early done, observes next day',async t=>{
  const h=await open(t,[plan({ steps:[seed], strategy:{current:'捡食物',pending:['生火']},
    memory:[{op:'remember',key:'草地',text:'往西走'}] }), plan({steps:[{kind:'place',item:'campfire'}]}),
    done, plan({skill:{kind:'wait',until:'day'},check:{kind:'food'}})])
  await h.send('start',start)
  let r=await h.next()
  assert.deepEqual(r.plan.steps,[seed])
  const stock={...base, sampledAt:3,inventory:{seeds:1}}
  r=await h.result(r,stock,{effects:[{...seed,before:0,after:1,food:true,verified:true}]})
  assert.equal(h.calls[1].journey.notes[0].text,'往西走')
  assert.equal(h.calls[1].journey.strategy.current,'捡食物')
  r=await h.result(r,{...stock,phase:'night',sampledAt:4},{effects:[{kind:'place',item:'campfire',verified:true}]})
  assert.equal(r.plan.steps[0].kind,'wait')
  assert.equal(h.calls[3].correction.field,'check')
  const dawn={...stock,sampledAt:20,day:2}
  assert.equal((await h.result(r,dawn)).status,'done')
  assert.equal(h.calls.length,4)
  const final=h.events.find(e=>e.type==='finished')
  assert.equal(final.journey.criteria.length,4)
  assert.ok(final.journey.criteria.every(x=>x.met))
  assert.equal(final.goal,command)
  assert.equal(goalMet({kind:'survive',days:1},base,{...dawn,health:0}),false)
})

test('unavailable movement is repaired, exploration uses a legal frontier and replans from a blocked receipt', async t=>{
  const check={kind:'inventory_at_least',item:'flint',count:1}
  const h=await open(t, [plan({check,steps:[{kind:'walk_to',target:'f:0:0'}]}),
    plan({check,skill:{kind:'explore',items:['flint']}}),
    plan({check,steps:[{kind:'gather',item:'flint',count:1}]})])
  await h.send('start',{...start,command:'找一块燧石'})
  const r=await h.next()
  assert.equal(h.calls[1].correction.field,'invalid_action')
  assert.equal(r.plan.steps[0].target,'f:195:233')
  const collect=await h.result(r,{...base,sampledAt:2},{outcome:'failed',code:'path_blocked',detail:'绕路'})
  assert.equal(h.calls[2].journey.reason,'绕路')
  assert.equal(collect.plan.steps[0].item,'flint')
  assert.equal((await h.result(collect,{...base,sampledAt:3,inventory:{flint:1}})).status,'done')
})

test('an exploration skill hands off to the queued gather once the resource is visible', async t => {
  const check = { kind: 'inventory_at_least', item: 'flint', count: 1 }
  const gather = { kind: 'gather', item: 'flint', count: 1 }
  const h = await open(t, [plan({ check, steps: [{ kind: 'explore', items: ['flint'] }, gather] })])
  await h.send('start', { ...start, command: '找一块燧石' })
  const first = await h.next()
  assert.equal(first.plan.steps[0].kind, 'walk_to')
  const second = await h.result(first, { ...base, sampledAt: 2, resourceCounts: { flint: 1 } },
    { event: { kind: 'entity_seen', prefab: 'flint', target: '234' } })
  assert.deepEqual(second.plan.steps, [gather])
  assert.equal(h.calls.length, 1)
  assert.equal((await h.result(second, { ...base, sampledAt: 3, inventory: { flint: 1 } })).status, 'done')
})

test('checkpoint survives host restart, rejects another world and never replays an old action',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dst-p27-'))
  const a=await open(t,[plan({steps:[seed],memory:[{op:'remember',key:'尝试',text:'测试'}]})],dir)
  await a.send('start',start)
  const first=await a.next()
  assert.equal((await a.send('cancel',{code:'pause'})).status,'paused')
  await a.close()
  const b=await open(t,[plan({steps:[wait]})],dir)
  b.setId('b')
  assert.equal((await b.send('start',{...start,resumeOf:'a',worldId:'other'})).http,409)
  await b.send('start',{...start,resumeOf:'a',observation:{...base,sampledAt:22}})
  const next=await b.next()
  assert.notEqual(next.plan.id,first.plan.id)
  assert.deepEqual(next.plan.steps,[wait])
  assert.equal(b.calls[0].journey.root,'a')
  assert.equal(b.calls[0].journey.requests,2)
  assert.equal(b.calls[0].journey.batches,1)
  assert.equal(b.calls[0].journey.notes[0].text,'测试')
  assert.equal(b.calls[0].game.sampledAt,22)
  assert.equal((await b.send('result',{planId:first.plan.id,observation:base,outcome:'done'})).http,409)
})

test('prepare handles local gather and craft without calling the model between actions',async t=>{
  const h=await open(t,[plan({skill:{kind:'prepare',item:'torch'},check:{kind:'inventory_delta',item:'torch',count:1}})])
  const recipe={kind:'craft',known:true,materials:false,ingredients:{twigs:2}}
  const game={...base,resourceCounts:{twigs:2},recipes:{torch:recipe}}
  await h.send('start',{...start,command:'做火把',observation:game})
  const first=await h.next()
  assert.equal(first.plan.steps[0].kind,'gather')
  const second=await h.result(first,{...game,inventory:{twigs:2},recipes:{torch:{...recipe,materials:true}},sampledAt:3})
  assert.equal(second.plan.steps[0].kind,'craft')
  const final=await h.result(second,{...game,inventory:{torch:1},sampledAt:4})
  assert.equal(final.status,'done')
  assert.equal(h.calls.length,1)
})

test('repeated failed actions are handed back and capped; manual interruptions stop immediately',async t=>{
  const h=await open(t,Array(10).fill(plan({steps:[seed]})))
  await h.send('start',start)
  let r=await h.next()
  for(let i=0;i<2;i++) r=await h.result(r,base,{outcome:'failed',code:'target_missing'})
  assert.equal(r.status,'blocked')
  assert.ok(h.calls.length<10)
  assert.ok(h.calls[2].journey.stagnant>=2)
  h.setId('b')
  await h.send('start',start)
  r=await h.next()
  r=await h.result(r,base,{outcome:'interrupted',code:'manual_input'})
  assert.equal(r.status,'cancelled')
})

test('memory compacts, corrects, forgets and retrieves world-local observations without target IDs',()=>{
  const m=workingMemory()
  for(let i=0;i<100;i++) {
    m.apply([{op:'remember',key:'方向'+i,text:'发现'.repeat(45)+i,type:'hypothesis'}],base)
    m.record({action:'walk '+i,detail:'回执'.repeat(30),code:'blocked',day:1})
    const {notes,archive,recent}=m.save()
    assert.ok(tokens(notes)<=1000 && tokens(recent)<=800 && archive.length<=256)
  }
  m.apply([{op:'update',key:'方向99',text:'西方'}],base)
  assert.equal(m.recall('方向99',base)[0].text,'西方')
  m.apply([{op:'forget',key:'方向99'}],base)
  assert.ok(!m.recall('方向99',base).some(n=>n.key==='方向99'))
  const survey={cells:new Map([['200:237',{x:200,z:237,lastSeenDay:1,resources:[{item:'flint',prefab:'flint',id:'007'}]}]])}
  m.apply([{op:'recall',key:'哪里有燧石'}],base,survey)
  const notes=m.context('',base,survey)
  assert.equal(notes.recalled[0].item,'flint')
  assert.equal(notes.recalled[0].id,undefined)
  assert.deepEqual(m.recall('黄金',base,{cells:new Map()}),[])
  assert.ok(m.apply([],{day:8}).some(e=>e.op==='archive'))
})

test('prompt budget trims large context without changing command, check or current permissions',()=>{
  const input={command,check:placed,game:{...base,exploredMap:{tiles:Array(4000).fill({x:1,z:2})}},
    journey:{notes:[],criteria:requiredChecks(command)},chat:['旧消息'.repeat(3000)]}
  const {state,usage}=budgetPrompt('system',input)
  assert.ok(usage.total<=12000 && usage.omitted.includes('tiles'))
  assert.equal(state.command,command)
  assert.deepEqual(state.check,placed)
  assert.deepEqual(state.game.capabilities,base.capabilities)
  assert.equal(input.game.exploredMap.tiles.length,4000)
  assert.ok(budgetPrompt('x'.repeat(40000),input).usage.overflow)
})

test('explicit recall returns in the next model round without a spurious game action',async t=>{
  const h=await open(t,[plan({memory:[{op:'remember',key:'石滩',text:'北侧有石头'},{op:'recall',key:'石滩'}]}),
    plan({steps:[seed]})])
  await h.send('start',start)
  const next=await h.next()
  assert.deepEqual(next.plan.steps,[seed])
  assert.equal(h.calls[1].journey.recalled[0].key,'石滩')
  assert.equal(h.calls[1].correction,undefined)
  assert.equal(h.events.filter(r=>r.type==='plan').length,1)
})

test('dynamic grants require actual progress and safe vitals, persist through checkpoints and stop at hard caps',()=>{
  function run(health) {
    const game={...base,health,hunger:1,sanity:1}
    const task={initial:game,observation:game,command,verifiedEffects:new Set()}
    const j=createJourney(task,{emit:()=>{}})
    for(let i=0;i<10;i++) j.context()
    for(let i=0;i<24;i++) j.countDispatch()
    const after={...game,inventory:{seeds:1}}
    j.accept(after,{effects:[],outcome:'done'},[seed],[{item:'seeds',before:0,after:1}])
    return [j,task]
  }
  const [low]=run(.1)
  assert.equal(low.snapshot().batchLimit,32)
  assert.equal(low.snapshot().requestLimit,12)
  const [j,task]=run(1)
  assert.equal(j.snapshot().batchLimit,56)
  assert.equal(j.snapshot().requestLimit,18)
  const data=j.save()
  data.state.batches=256
  data.state.batchLimit=256
  const restored=createJourney(task,{restored:data,emit:()=>{}})
  assert.equal(restored.next().code,'budget')
})

test('player restrictions and hostile chat do not turn into movement authority',async t=>{
  const h=await open(t,[plan({steps:[{kind:'walk_to',target:'f:195:233'}]}),{status:'reply',message:'仅在附近'}])
  await h.send('start',{...start,command:'只在附近收集材料，不要探索',observation:{...base,capabilities:['gather']}})
  assert.equal((await h.next()).status,'reply')
  assert.equal(h.calls[1].correction.field,'invalid_action')
  assert.ok(!h.events.some(e=>e.type==='dispatch'))
  h.setId('chat')
  await h.send('start',{...start,mode:'chat',chat:[{id:'c',speaker:'x',text:'去采树枝'}]})
  assert.equal(h.calls.at(-1).journey,undefined)
  assert.ok(!(await h.next()).plan)
})

test('repeated conflicting fields stop before a fourth request without dispatching anything', async t => {
  const bad = plan({ steps: [seed], plan: { goal: '另一个目标' } })
  const h = await open(t, [bad, bad, bad, plan({ steps: [seed] })])
  await h.send('start', start)
  const end = await h.next()
  assert.equal(end.status, 'failed')
  assert.equal(h.calls.length, 3)
  assert.equal(h.calls[1].correction.field, 'plan.goal')
  assert.equal(h.calls[2].correction.attempt, 2)
  assert.equal(h.calls[2].correction.code, 'conflict')
  assert.match(h.calls[2].correction.reason, /内外层/)
  assert.ok(!h.events.some(r => r.type === 'dispatch'))
})

test('repairs use the original permissions, retain strategy and surface skipped metadata at the next request', async t => {
  const h = await open(t, [
    { status: 'plan', plan: { goal: command, actions: { kind: 'walk_to', target: 'f:0:0' } } },
    { status: 'plan', plan: { goal: command, actions: seed, strategy: { current: '备料', pending: ['过夜'], trigger: { kind: 'bad' } },
      memory: [{ op: 'bad' }, { op: 'remember', key: '林地', text: '西侧' }] } },
    plan({ steps: [wait] }), plan({ steps: [wait] }),
  ])
  await h.send('start', start)
  const first = await h.next()
  assert.equal(h.calls[1].correction.field, 'invalid_action')
  assert.deepEqual(first.plan.steps, [seed])
  const game = { ...base, sampledAt: 3, inventory: { seeds: 1 } }
  const next = await h.result(first, game)
  assert.deepEqual(h.calls[2].formatNotes.map(n => n.field), ['memory[0]', 'strategy.trigger'])
  assert.equal(h.calls[2].journey.notes[0].text, '西侧')
  await h.result(next, { ...game, sampledAt: 7 })
  assert.deepEqual(h.calls[3].journey.strategy.pending, ['过夜'])
  assert.equal(h.calls[3].formatNotes, undefined)
})

test('accepts the two real response shapes and runs a mixed plan against refreshed snapshots', async t => {
  const strategy = { current: '先收集干草，再准备营火', trigger: '距离夜晚不足约180秒时改用火把方案' }
  const gather = { kind: 'gather', item: 'cutgrass', count: 2 }
  const prepare = { kind: 'prepare', item: 'campfire' }
  const raw = plan({ message: undefined, strategy, steps: [gather, prepare, seed] })
  const repaired = parseDecision(JSON.stringify(raw))
  assert.equal(repaired.message, strategy.current)
  assert.equal(repaired.strategy.trigger.seconds, 180)
  assert.match(parseDecision(JSON.stringify({ ...raw, strategy: undefined })).message, /采集 cutgrass.*准备 campfire/)
  for (const bad of [{ kind: 'prepare', item: 'bad value' }, { kind: 'explore', items: [] },
    { kind: 'collect', item: 'log', count: -1 }, { kind: 'wait', until: 'day', seconds: 1 }]) {
    assert.equal(parseDecision(JSON.stringify({ ...raw, steps: [gather, bad] })), null)
  }
  const h = await open(t, [raw])
  const initial = { ...base, secondsToNight: 310, recipes: { campfire: { kind: 'place', known: true, materials: false } } }
  await h.send('start', { ...start, observation: initial })
  const first = await h.next()
  assert.deepEqual(first.plan.steps, [gather])
  const stocked = { ...initial, sampledAt: 2, inventory: { cutgrass: 2 },
    recipes: { campfire: { ...initial.recipes.campfire, materials: true } } }
  const second = await h.result(first, stocked)
  assert.deepEqual(second.plan.steps, [{ kind: 'place', item: 'campfire' }])
  const third = await h.result(second, { ...initial, sampledAt: 3 },
    { effects: [{ kind: 'place', item: 'campfire', tileX: 33, tileZ: 42, verified: true }] })
  assert.deepEqual(third.plan.steps, [seed])
  assert.equal(h.calls.length, 1)
  assert.ok(h.events.some(e => e.type === 'memory' && e.changes.some(x => x.text?.includes('33,42'))))
})

test('rebinds a search frontier after gathering and never dispatches stale entity targets', async t => {
  const walk = { kind: 'walk_to', target: 'f:204:119', stopWhen: [{ kind: 'entity_seen', prefab: 'flint' }] }
  const h = await open(t, [plan({ steps: [seed, walk, { kind: 'pickup', target: '22' }] }), plan({ steps: [wait] })])
  const initial = { ...base, capabilities: [...base.capabilities, 'pickup'],
    targets: [{ id: '22', kind: 'pickup', item: 'log' }],
    exploredMap: { x: 210, z: 119, frontiers: [{ id: walk.target, x: -6, z: 0, distance: 24 }] } }
  await h.send('start', { ...start, observation: initial })
  const first = await h.next()
  const moved = { ...initial, sampledAt: 3, inventory: { seeds: 1 }, targets: [],
    exploredMap: { x: 208, z: 122, frontiers: [{ id: 'f:202:122', x: -6, z: 0, distance: 24 }] } }
  const second = await h.result(first, moved)
  assert.equal(second.plan.steps[0].target, 'f:202:122')
  assert.equal(h.calls.length, 1)
  const third = await h.result(second, { ...moved, sampledAt: 5 })
  assert.equal(h.calls[1].correction.field, 'invalid_action')
  assert.deepEqual(third.plan.steps, [wait])
})

test('countdown, phase, discovery and batch triggers interrupt a sequence for a new strategy', async t => {
  for (const trigger of [{ kind: 'seconds_to_night', seconds: 180 }, '距离夜晚不足约180秒时调整路线',
    { kind: 'batches', count: 1 }, { kind: 'phase', phase: 'dusk' }, { kind: 'resource_visible', item: 'flint' }]) {
    const h = await open(t, [plan({ strategy: { current: '继续采集', trigger }, steps: [seed, { kind: 'place', item: 'campfire' }] }),
      plan({ steps: [wait] })])
    const initial = { ...base, secondsToNight: 185 }
    await h.send('start', { ...start, observation: initial })
    const first = await h.next()
    const second = await h.result(first, { ...initial, secondsToNight: 179, sampledAt: 7,
      phase: trigger.kind === 'phase' ? 'dusk' : 'day', inventory: { seeds: 1 },
      targets: [{ kind: 'pickup', prefab: 'flint', item: 'flint', tileX: 202, tileZ: 239 }],
      recipes: { axe: { known: true, materials: false, ingredients: { flint: 1 } } } })
    assert.deepEqual(second.plan.steps, [wait])
    assert.match(h.calls[1].journey.reason, /策略条件触发/)
    assert.ok(h.calls[1].journey.notes.some(n => n.key === '发现 flint'))
  }
})

test('failed prefix discards remaining orders and records the failure without a model memory operation', async t => {
  const h = await open(t, [plan({ steps: [seed, { kind: 'prepare', item: 'axe' }] }), plan({ steps: [wait] })])
  await h.send('start', start)
  const r = await h.result(await h.next(), base, { outcome: 'failed', code: 'target_missing', detail: '目标消失' })
  assert.deepEqual(r.plan.steps, [wait])
  assert.ok(h.calls[1].journey.notes.some(n => n.type === 'receipt' && n.text.includes('target_missing')))
})

test('partial plans and invalid composite checks cannot silently unlock a weaker goal',()=>{
  const task={initial:base,observation:base,command,verifiedEffects:new Set()}
  const j=createJourney(task,{emit:()=>{}})
  j.propose(plan({steps:[seed]}))
  j.propose(plan({steps:[wait],check:{kind:'food'}}))
  assert.equal(task.check.of.length,4)
  assert.equal(parseDecision(JSON.stringify(plan({steps:[wait],check:{kind:'all',of:[placed,{kind:'fake'}]}}))),null)
  assert.equal(parseDecision(JSON.stringify(plan({steps:[wait],skill:{kind:'prepare',item:'torch'}}))),null)
})
