import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { lighting, protectionFor } from '../survival.js'
import { startBridge } from '../bridge.js'
import { parseDecision } from '../decision.js'

const command = '准备必要的道具，安全度过第一晚。'
const policy = protectionFor(command)
const base = { day: 1, phase: 'day', health: 1, hunger: .9, temperature: 26, inLight: true, secondsToNight: 300,
  actor: 'wilson', sampledAt: 1, capabilities: ['gather', 'wait', 'craft', 'fuel', 'equip', 'eat', 'place'],
  inventory: {}, equipment: {}, targets: [{ id: '91', kind: 'fuel' }], survival: { untilDay: 0 } }
const wait = { kind: 'wait', seconds: 5 }
const night = { ...base, phase: 'night', secondsToNight: 0, inventory: { log: 1, twigs: 3 },
  survival: { camp: { id: '91', distance: 2, burning: true, fuelSeconds: 34, fuelFraction: .2 },
    untilDay: 45, fuels: { log: 90, twigs: 15 } } }
const plan = opts => ({ status: 'plan', goal: '活到明天', message: '守夜', check: { kind: 'survive', days: 1 }, ...opts })

test('basic rescue applies to actionable tasks, skips questions/opt-outs, and gates overnight watch separately', () => {
  for (const text of ['怎么度过第一晚', '过夜吗？', '只回答如何过夜', '现在缺什么', '不要自救', '采树枝，禁止避险']) {
    assert.equal(protectionFor(text), undefined)
  }
  assert.ok(policy.overnight && policy.torch && policy.fuel && policy.eat)
  for (const text of ['采集树枝', '探索地图，找到合适的地方搭建一个营地', '不要过夜', '采集树枝，不需要过夜']) {
    const basic = protectionFor(text)
    assert.ok(basic && basic.torch && basic.fuel && basic.eat)
    assert.equal(basic.overnight, false)
  }
  const p = protectionFor('活到天亮，不要吃东西，不要用火把，禁止添柴，不要做工具')
  assert.ok(p.overnight && !p.torch && !p.eat && !p.fuel && !p.craft)
})

test('night watch uses the measured deficit, reserves, actual targets, heat, hunger and current recipe', () => {
  const choose = (patch, state, p = policy) => lighting({ ...night, ...patch, survival: { ...night.survival, ...state } }, p).step
  assert.deepEqual(choose(), { kind: 'fuel', item: 'twigs', target: '91' })
  assert.equal(choose({}, { untilDay: 90 }).item, 'log')
  for (const result of [choose({}, { untilDay: 30 }), choose({}, { hot: true }), choose({}, { fullMoon: true }),
    choose({ targets: [] }), choose({}, {}, { ...policy, fuel: false })]) assert.equal(result.kind, 'wait')
  assert.equal(choose({ hunger: .1, inventory: { carrot: 1 } }, { foods: { carrot: 12 } }).kind, 'eat')
  assert.equal(choose({ phase: 'dusk', secondsToNight: 6 }, { camp: undefined, spareSeconds: 40 }).kind, 'equip')
  const recipe = { known: true, materials: true, space: true }
  assert.equal(choose({ phase: 'dusk', secondsToNight: 28, recipes: { campfire: recipe } }, { camp: undefined }).kind, 'place')
  assert.equal(choose({ recipes: { torch: recipe } }, { camp: undefined }).kind, 'craft')
  const noSite = { ...base, phase: 'dusk', secondsToNight: 12, recipes: { torch: recipe, campfire: recipe } }
  assert.equal(lighting(noSite, policy, { code: 'placement_blocked' }).step.item, 'torch')
  assert.equal(choose({ inLight: false }, { camp: undefined }), undefined)
  assert.equal(lighting({ ...base, recipes: { torch: { known: true, materials: false } } }, policy).prepare, 'torch')
})

async function open(t, decide, text = command) {
  const token = 'p3-test-guard-bridge'
  const calls = [], events = []
  const bridge = await startBridge({ port: 0, token, record: r => events.push(r),
    decide(input, signal) { calls.push({ input, signal }); return decide(calls.length) } })
  t.after(() => bridge.close())
  let id = 'original'
  async function send(type, body = {}) {
    const r = await fetch('http://127.0.0.1:' + bridge.port + '/command', { method: 'POST',
      body: JSON.stringify({ version: 2, token, sessionId: 'session', commandId: id, type, ...body }) })
    return { http: r.status, ...await r.json() }
  }
  async function next() {
    for (let i = 0; i < 60; i++) {
      const r = await send('status')
      if (!['planning', 'queued', 'reviewing'].includes(r.status)) return r
      await delay(5)
    }
    assert.fail('bridge timed out')
  }
  const start = { command: text, character: { prefab: 'wilson' }, journey: true, mode: 'auto', worldId: 'world', observation: base }
  const hello = await send('start', start)
  return { hello, send, next, calls, events, resume() {
    id = 'second'
    return send('start', { ...start, resumeOf: 'original', observation: { ...base, sampledAt: 9 } })
  } }
}
const guard = { planId: 'guard.1', risk: 'fire' }
const receipt = { planId: guard.planId, outcome: 'done', code: 'stabilized', detail: '已脱险', effects: [],
  event: { kind: 'rescue', risk: 'fire', success: true, actions: ['escape'], before: { lastHit: { cause: 'fire' } } },
  observation: { ...base, sampledAt: 8, health: .7 } }

test('fire while awaiting a slow model supersedes late orders, preserves evidence and replans once', async t => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const h = await open(t, n => n === 1 ? pending : plan({ steps: [wait] }))
  assert.ok(h.hello.protection.torch)
  assert.equal((await h.send('guard', guard)).status, 'guarding')
  assert.equal(h.calls[0].signal.aborted, true)
  assert.equal((await h.send('guard', guard)).status, 'guarding')
  assert.equal((await h.send('status')).plan, undefined)
  assert.equal((await h.send('result', { ...receipt, observation: base, event: undefined })).http, 400)
  assert.equal((await h.send('result', receipt)).http, 200)
  release(plan({ steps: [{ kind: 'craft', item: 'axe' }] }))
  assert.equal((await h.send('result', receipt)).http, 200)
  assert.deepEqual((await h.next()).plan.steps, [wait])
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1].input.game.health, .7)
  assert.match(h.calls[1].input.journey.reason, /脱险/)
  assert.ok(h.calls[1].input.journey.notes.some(n => n.key === '避险 fire'))
  assert.equal((await h.send('guard', guard)).http, 409)
})

test('an interrupted batch cannot be replayed and an unsafe result waits for explicit resume', async t => {
  const h = await open(t, () => plan({ steps: [wait, { kind: 'craft', item: 'axe' }] }))
  const original = (await h.next()).plan
  assert.equal((await h.send('guard', { ...guard, previous: 'wrong' })).http, 409)
  assert.equal((await h.send('guard', { ...guard, previous: original.id })).status, 'guarding')
  assert.equal((await h.send('result', { ...receipt, planId: original.id })).http, 409)
  const stopped = await h.send('result', { ...receipt, code: 'unsafe', outcome: 'interrupted',
    event: { ...receipt.event, actions: {}, success: false } })
  assert.equal(stopped.status, 'cancelled')
  assert.ok(stopped.resumable)
  assert.equal(h.calls.length, 1)
  assert.equal((await h.resume()).http, 200)
  assert.deepEqual((await h.next()).plan.steps, [wait])
  assert.equal(h.calls.length, 2)
})

test('a new hazard during the guard acknowledgement prevents premature resumption', async t => {
  const h = await open(t, () => plan({ steps: [wait] }))
  await h.next()
  await h.send('guard', guard)
  const answer = await h.send('result', { ...receipt, observation: { ...base, sampledAt: 9, survival: { risk: 'dark' } } })
  assert.equal(answer.status, 'cancelled')
  assert.equal(answer.resumable, true)
  assert.equal(h.calls.length, 1)
})

test('non-overnight tasks keep basic rescue while still blocking survive_night and opt-out disables rescue', async t => {
  const h = await open(t, n => n === 1 ? parseDecision(JSON.stringify(plan({ skill: { kind: 'survive_night' } })))
    : plan({ steps: [wait] }), '探索地图，搭建一个营地')
  assert.equal(h.hello.protection.overnight, false)
  assert.equal(h.hello.protection.torch, true)
  assert.deepEqual((await h.next()).plan.steps, [wait])
  assert.equal(h.calls.length, 2)
  assert.match(h.calls[1].input.correction.reason, /survive_night/)
  assert.equal((await h.send('guard', { planId: 'guard.1', risk: 'dusk_light' })).status, 'guarding')

  const optedOut = await open(t, () => plan({ steps: [wait] }), '捡一根树枝，不要自救')
  assert.equal(optedOut.hello.protection, undefined)
  assert.equal((await optedOut.send('guard', guard)).http, 409)
})

test('an explicit restriction also blocks direct model orders and delegated preparations', async t => {
  const h = await open(t, n => n === 1 ? plan({ steps: [{ kind: 'eat', item: 'berries' }] })
    : n === 2 ? parseDecision(JSON.stringify(plan({ skill: { kind: 'prepare', item: 'torch' } }))) : plan({ steps: [wait] }),
    '原地活到天亮，不要吃东西，不要用火把')
  assert.equal(h.hello.protection.move, false)
  assert.deepEqual((await h.next()).plan.steps, [wait])
  assert.equal(h.calls.length, 3)
  assert.match(h.calls[2].input.correction.reason, /玩家限制/)
})

test('night watch hands control back during daytime once lighting is secured instead of waiting all day', async t => {
  const daytime = { ...base, secondsToNight: 348, inventory: { torch: 1 }, survival: { spareSeconds: 73, untilDay: 0 } }
  assert.equal(lighting(daytime, policy).done, true)
  assert.equal(lighting({ ...daytime, secondsToNight: 55 }, policy).step.kind, 'wait')

  const watch = parseDecision(JSON.stringify(plan({ skill: { kind: 'survive_night' } })))
  const h = await open(t, n => n === 1 ? plan({ steps: [wait] })
    : n === 2 ? watch : plan({ steps: [{ kind: 'gather', item: 'cutgrass', count: 2 }] }))
  const first = await h.next()
  const craftReady = { ...base, secondsToNight: 348, sampledAt: 2, recipes: { torch: { known: true, materials: true } } }
  assert.equal((await h.send('result', { outcome: 'done', planId: first.plan.id, observation: craftReady })).http, 200)
  const craft = await h.next()
  assert.equal(craft.plan.steps[0].kind, 'craft')
  const equipped = { ...craftReady, sampledAt: 4, equipment: { hands: 'torch' }, inventory: { torch: 1 },
    capabilities: [...base.capabilities, 'unequip'], survival: { torchSeconds: 73, untilDay: 0 } }
  assert.equal((await h.send('result', { outcome: 'done', planId: craft.plan.id, observation: equipped })).http, 200)
  const unequip = await h.next()
  assert.equal(unequip.plan.steps[0].kind, 'unequip')
  const stowed = { ...equipped, sampledAt: 6, equipment: {}, survival: { spareSeconds: 73, untilDay: 0 } }
  assert.equal((await h.send('result', { outcome: 'done', planId: unequip.plan.id, observation: stowed })).http, 200)
  const handedBack = await h.next()
  assert.equal(handedBack.plan.steps[0].kind, 'gather')
  assert.equal(h.calls.length, 3)
  assert.match(h.calls[2].input.journey.reason, /交还决策/)
})

test('night watch stows a freshly built torch, switches to reserve and verifies dawn from snapshots', async t => {
  const watch = parseDecision(JSON.stringify(plan({ skill: { kind: 'survive_night' } })))
  const h = await open(t, n => n === 1 ? plan({ steps: [wait] }) : watch)
  let next = await h.next()
  const apply = async observation => {
    const result = await h.send('result', { outcome: 'done', planId: next.plan.id, observation })
    assert.equal(result.http, 200)
    next = await h.next()
    return next.plan?.steps[0].kind
  }
  const ready = { ...base, sampledAt: 2, recipes: { torch: { known: true, materials: true } } }
  assert.equal(await apply(ready), 'craft')
  const equipped = { ...base, sampledAt: 4, equipment: { hands: 'torch' }, inventory: { torch: 1 },
    capabilities: [...base.capabilities, 'unequip'], survival: { torchSeconds: 75 } }
  assert.equal(await apply(equipped), 'unequip')
  const dusk = { ...equipped, equipment: {}, sampledAt: 8, phase: 'dusk', secondsToNight: 9, survival: { spareSeconds: 74 } }
  assert.equal(await apply(dusk), 'equip')
  assert.equal(await apply({ ...equipped, sampledAt: 10, phase: 'night', secondsToNight: 0, survival: { torchSeconds: 72, untilDay: 60 } }), 'wait')
  await apply({ ...base, sampledAt: 70, day: 2 })
  assert.equal(next.status, 'done')
  assert.equal(h.calls.length, 4)
})

test('mixed skill wrappers and all bounded survival triggers cause fresh decisions', async t => {
  for (const [trigger, patch] of [
    [{ kind: 'fuel_below', seconds: 40 }, { survival: night.survival }],
    [{ kind: 'light_lost' }, { phase: 'night', inLight: false }],
    [{ kind: 'health_below', fraction: .5 }, { health: .45 }],
    [{ kind: 'hunger_below', fraction: .25 }, { hunger: .18 }],
    [{ kind: 'temperature_above', degrees: 52 }, { temperature: 54 }],
  ]) {
    const decision = parseDecision(JSON.stringify(plan({ strategy: { current: '准备过夜', trigger },
      steps: [wait, { kind: 'skill', skill: { kind: 'survive_night' } }] })))
    assert.equal(decision.steps[1].skill.kind, 'survive_night')
    const h = await open(t, n => n === 1 ? decision : plan({ steps: [wait] }))
    const r = await h.next()
    await h.send('result', { outcome: 'done', planId: r.plan.id, observation: { ...base, sampledAt: 3, ...patch } })
    assert.match(h.calls[1].input.journey.reason, /策略条件触发/)
  }
  for (const trigger of [{ kind: 'fuel_below', seconds: -2 }, { kind: 'health_below', fraction: 2 }]) {
    const trace = {}
    const response = parseDecision(JSON.stringify(plan({ strategy: { current: '观察', trigger }, steps: [wait] })), trace)
    assert.equal(typeof response.strategy.trigger, 'string')
    assert.ok(trace.repairs.some(r => r.warning && r.field === 'strategy.trigger'))
    assert.deepEqual(response.steps, [wait])
  }
})
