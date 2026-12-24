import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { startBridge } from '../bridge.js'
import { parseDecision } from '../decision.js'

const token = 'isolated-dst-test-token'
const observation = inventory => ({ phase: 'day', inventory, equipment: {} })
const command = { command: '采草后做一支火把', mode: 'execute', observation: observation({}),
  character: { prefab: 'test_wilson', name: 'Wilson', mod: { description: '测试模组', link: 'https://example.com' } },
  chat: [{ id: 'line-1', speaker: '队友', text: '入夜前需要火把', channel: 'public' }] }
const goal = { goal: '背包新增一支火把', check: { kind: 'inventory_delta', item: 'torch', count: 1 } }
const gather = { status: 'plan', message: '先采草。', ...goal, steps: [{ kind: 'gather', item: 'cutgrass', count: 2 }] }
const craft = { status: 'plan', message: '材料已齐，制作火把。', steps: [{ kind: 'craft', item: 'torch' }], ...goal }
const done = { status: 'done', message: '已制作火把。' }

async function start(t, decide) {
  const events = []
  const bridge = await startBridge({ port: 0, token, record: event => events.push(event), decide })
  t.after(() => bridge.close())
  const request = async (type, fields = {}, commandId = 'command-1') => {
    const response = await fetch(`http://127.0.0.1:${bridge.port}/command`, {
      method: 'POST', body: JSON.stringify({ token, version: 2, sessionId: 'surface', commandId, type, ...fields }),
    })
    return { http: response.status, ...await response.json() }
  }
  return { request, events }
}

async function until(probe, predicate) {
  for (let i = 0; i < 100; i++) {
    const value = await probe()
    if (predicate(value)) return value
    await delay(10)
  }
  assert.fail('Timed out waiting for command state')
}

function receipt(plan, inventory, effects = []) {
  return { planId: plan.id, outcome: 'done', detail: '阶段已完成', code: 'segment_done',
    effects, observation: observation(inventory), chat: command.chat }
}

test('validates supported actions and separates public message from game action', () => {
  assert.deepEqual(parseDecision(JSON.stringify({ ...craft, channelReply: '先准备火把' })), { ...craft, channelReply: '先准备火把' })
  assert.equal(parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'explore' }] })), null)
  assert.equal(parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'mine', target: 'abc' }] })), null)
  assert.deepEqual(parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'mine', target: '22' }] })).steps, [{ kind: 'mine', target: '22' }])
  assert.deepEqual(parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'equip', item: 'axe', slot: 'hand' }] })).steps,
    [{ kind: 'equip', item: 'axe', slot: 'hands' }])
  assert.equal(parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'walk', direction: 'left', distance: 90 }] })), null)
})

test('only explicit start and deduplicated result events call the model', async t => {
  const calls = []
  const deferred = Promise.withResolvers()
  const { request, events } = await start(t, async (input, signal) => {
    calls.push(input)
    if (calls.length === 1) return Promise.race([
      deferred.promise, new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })),
    ])
    if (calls.length === 2) return craft
    return done
  })
  assert.equal((await request('status')).http, 404)
  assert.equal((await request('start', { ...command, token: 'invalid' })).http, 403)
  assert.equal(calls.length, 0)
  assert.equal((await request('start', command)).status, 'planning')
  for (let i = 0; i < 12; i++) {
    assert.equal((await request('status')).status, 'planning')
  }
  assert.equal((await request('start', command)).status, 'planning')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].character, command.character)
  assert.deepEqual(calls[0].chat, command.chat)
  deferred.resolve(gather)
  const first = (await until(() => request('status'), output => !!output.plan)).plan
  assert.equal((await request('status')).plan.id, first.id)
  const progress = receipt(first, { cutgrass: 2, twigs: 2 }, [{ kind: 'gather', verified: true }])
  await request('result', progress)
  await request('result', progress)
  const second = (await until(() => request('status'), output => !!output.plan)).plan
  assert.deepEqual(calls[1].game.inventory, progress.observation.inventory)
  assert.equal(calls[1].result.outcome, 'done')
  assert.equal(calls[1].goal, goal.goal)
  assert.equal(calls.length, 2)
  await request('result', receipt(second, { torch: 1 }, [{ kind: 'craft', verified: true }]))
  const final = await until(() => request('status'), output => output.status === 'done')
  assert.equal(final.plan, undefined)
  assert.equal(calls.length, 3)
  assert.equal(events.filter(event => event.type === 'result').length, 2)
  assert.equal(events.filter(event => event.type === 'finished').length, 1)
})

test('a cancellation tombstone and late model response never deliver an action', async t => {
  let calls = 0
  const { request } = await start(t, async (_input, signal) => {
    calls++
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return gather
  })
  assert.equal((await request('cancel')).status, 'cancelled')
  assert.equal((await request('start', command)).status, 'cancelled')
  assert.equal(calls, 0)
  await request('start', command, 'command-2')
  await request('cancel', {}, 'command-2')
  const state = await request('status', {}, 'command-2')
  assert.equal(state.status, 'cancelled')
  assert.equal(state.plan, undefined)
})

test('an unsupported success report is blocked and remembered for the next explicit command', async t => {
  const calls = []
  const { request } = await start(t, input => {
    calls.push(input)
    return calls.length === 1 ? craft : done
  })
  await request('start', command)
  const { plan } = await until(() => request('status'), value => !!value.plan)
  await request('result', receipt(plan, {}, []))
  assert.equal((await until(() => request('status'), value => value.status === 'blocked')).plan, undefined)
  await request('start', { ...command, mode: 'chat', command: '刚才怎么了？' }, 'command-2')
  assert.equal(calls.at(-1).previous[0].status, 'blocked')
})

test('channel-only triggers do not return an executable plan and private chat stays out of public replies', async t => {
  let calls = 0
  const { request, events } = await start(t, () => ++calls === 1 ? { ...craft, channelReply: '我先做火把' }
    : { status: 'reply', message: '需要火把。', channelReply: '注意准备火把。' })
  await request('start', { ...command, mode: 'chat' })
  const final = await until(() => request('status'), value => value.status === 'clarify')
  assert.equal(final.plan, undefined)
  assert.equal(final.say, undefined)
  await request('start', { ...command, mode: 'chat' }, 'command-2')
  const answer = await until(() => request('status', {}, 'command-2'), value => value.status === 'reply')
  await request('channel', { messageId: answer.say.id, sent: true }, 'command-2')
  await request('channel', { messageId: answer.say.id, sent: true }, 'command-2')
  assert.equal(events.filter(event => event.type === 'channel').length, 1)
  await request('start', { ...command, mode: 'chat', chat: [...command.chat,
    { id: 'line-2', channel: 'whisper', speaker: '队友', text: '悄悄话' }] }, 'command-3')
  const privateWindow = await until(() => request('status', {}, 'command-3'), value => value.status === 'reply')
  assert.equal(privateWindow.say, undefined)
})

test('plans cannot forge a target absent from the snapshot', async t => {
  const { request } = await start(t, () => ({ ...gather, steps: [{ kind: 'pickup', target: '123' }] }))
  await request('start', command)
  const status = await until(() => request('status'), value => value.status === 'blocked')
  assert.equal(status.plan, undefined)
})

test('continuous work validates the exact action and target, separately from inventory gains', async t => {
  const action = { kind: 'dig', target: '123', finish: true }
  const check = { kind: 'work_finished', action: 'dig', target: '123' }
  const plan = { ...gather, steps: [action], check }
  assert.deepEqual(parseDecision(JSON.stringify(plan)).steps, [action])
  assert.equal(parseDecision(JSON.stringify({ ...plan, steps: [{ ...action, finish: 1 }] })), null)
  assert.equal(parseDecision(JSON.stringify({ ...plan, steps: [{ ...action, kind: 'pickup' }] })), null)
  const verified = { kind: 'dig', target: '123', verified: true, finished: true, workBefore: 1, workAfter: 0 }
  const { request } = await start(t, input => input.result ? done
    : { ...plan, check: input.command === 'pickup' ? { kind: 'inventory_delta', item: 'log', count: 1 } : undefined })
  for (const [index, [effect, expected]] of [
    [verified, 'done'], [{ ...verified, target: '124' }, 'blocked'], [{ ...verified, finished: false }, 'blocked'],
    [{ ...verified, workAfter: 1 }, 'blocked'], [{ ...verified, nearbyDrops: { log: 1 } }, 'blocked'],
  ].entries()) {
    const send = (method, fields) => request(method, fields, 'dig-' + index)
    await send('start', { ...command, command: index === 4 ? 'pickup' : 'dig',
      observation: { ...observation({}), targets: [{ id: '123', kind: 'dig' }] } })
    const status = await until(() => send('status'), value => !!value.plan)
    await send('result', receipt(status.plan, {}, [effect]))
    assert.equal((await until(() => send('status'), value => ['done', 'blocked'].includes(value.status))).status, expected)
  }
})

test('an already satisfied quantity can finish without taking over the character', async t => {
  const { request, events } = await start(t, () => ({
    ...done, check: { kind: 'inventory_at_least', item: 'torch', count: 1 },
  }))
  await request('start', { ...command, command: '准备一支火把', observation: observation({ torch: 1 }) })
  const status = await until(() => request('status'), value => value.status === 'done')
  assert.equal(status.plan, undefined)
  assert.ok(!events.some(event => event.type === 'dispatch'))
})

test('the same message entry can answer a question and then deliver an explicit action', async t => {
  const { request } = await start(t, input => input.command.includes('怎么')
    ? { status: 'reply', message: '扫描器要部署到地面。' } : craft)
  await request('start', { ...command, mode: 'auto', command: '怎么使用扫描器？' })
  const answer = await until(() => request('status'), value => value.status === 'reply')
  assert.equal(answer.plan, undefined)
  await request('start', { ...command, mode: 'auto', command: '帮我做一支火把。' }, 'command-2')
  assert.ok((await until(() => request('status', {}, 'command-2'), value => !!value.plan)).plan.id)
})

test('vague gathering accepts the verified available amount', async t => {
  const { request } = await start(t, input => input.result ? { status: 'blocked', message: '附近已没有更多树枝。' } : {
    ...craft, goal: '采到一些树枝', check: { kind: 'inventory_delta', item: 'twigs', count: 3 },
    steps: [{ kind: 'gather', item: 'twigs', count: 3, bestEffort: true }],
  })
  await request('start', { ...command, mode: 'auto', command: '采集一些树枝' })
  const { plan } = await until(() => request('status'), value => !!value.plan)
  assert.equal(plan.steps[0].bestEffort, true)
  await request('result', { ...receipt(plan, { twigs: 1 }, [{ kind: 'gather', verified: true }]), code: 'available_gathered' })
  await until(() => request('status'), value => value.status === 'done')
})

test('walking requires the permitted direction and uses the shoreline evidence', async t => {
  const { request } = await start(t, input => input.result ? done : {
    ...craft, goal: '走到水边', check: { kind: 'near_water' },
    steps: [{ kind: 'walk', direction: 'left', distance: 8, stopAt: 'water' }],
  })
  await request('start', { ...command, mode: 'auto', command: '往左走到水边',
    observation: { ...command.observation, capabilities: ['walk'], walkDirections: ['right'] } })
  await until(() => request('status'), value => value.status === 'blocked')
  await request('start', { ...command, mode: 'auto', command: '往左走到水边',
    observation: { ...command.observation, capabilities: ['walk'], walkDirections: ['left'] } }, 'command-2')
  const { plan } = await until(() => request('status', {}, 'command-2'), value => !!value.plan)
  await request('result', receipt(plan, {}, [{ kind: 'walk', distance: 8, verified: true }]), 'command-2')
  await until(() => request('status', {}, 'command-2'), value => value.status === 'blocked')
})

test('moving to a scan target alone does not verify the scan', async t => {
  const { request } = await start(t, input => input.result ? done : {
    ...craft, goal: '扫描蝴蝶', check: { kind: 'scanned', target: '30' },
    steps: [{ kind: 'approach', target: '30' }],
  })
  await request('start', { ...command, mode: 'auto', command: '扫描蝴蝶',
    observation: { ...command.observation, capabilities: ['scan', 'approach'], targets: [{ id: '30', kind: 'scan', item: 'butterfly' }] } })
  const { plan } = await until(() => request('status'), value => !!value.plan)
  await request('result', receipt(plan, {}, [{ kind: 'approach', target: '30', verified: true }]))
  await until(() => request('status'), value => value.status === 'blocked')
})

test('movement conditions use bounded typed values', () => {
  const movement = { kind: 'walk_to', target: 'f:18:20', maxSeconds: 12,
    stopWhen: { kind: 'entity_seen', prefab: 'flint' } }
  const outcome = parseDecision(JSON.stringify({ ...craft, steps: [movement] }))
  assert.deepEqual(outcome.steps, [{ ...movement, stopWhen: [{ kind: 'entity_seen', prefab: 'flint', radius: 10 }] }])
  for (const invalid of [
    { ...movement, target: 'another-place' },
    { ...movement, maxSeconds: 90 },
    { ...movement, stopWhen: { kind: 'entity_seen', prefab: 'flint', radius: 40 } },
    { ...movement, stopWhen: { kind: 'new_tiles', count: 0 } },
    { ...movement, stopWhen: [{ kind: 'custom_callback' }] },
  ]) {
    assert.equal(parseDecision(JSON.stringify({ ...craft, steps: [invalid] })), null)
  }
})

test('the tile watcher accepts a misplaced goal-check name without changing the root check', () => {
  const check = { kind: 'explored_tiles', count: 80 }
  const watch = [{ kind: 'entity_seen', prefab: 'flint', radius: 8 }, { kind: 'explored_tiles', count: 6 }]
  for (const travel of [{ kind: 'walk', direction: 'survey', distance: 6 }, { kind: 'walk_to', target: 'f:18:20' }]) {
    const raw = { ...craft, check, steps: [{ ...travel, stopWhen: watch }] }
    const decision = parseDecision(JSON.stringify(raw))
    assert.deepEqual(decision.check, check)
    assert.deepEqual(decision.steps[0].stopWhen, [watch[0], { kind: 'new_tiles', count: 6 }])
    const trace = {}
    const invalid = { ...raw, steps: [{ ...travel, stopWhen: [watch[0], { ...watch[1], count: 80 }] }] }
    assert.equal(parseDecision(JSON.stringify(invalid), trace), null)
    assert.equal(trace.validation, 'steps[0].stopWhen[1].count')
  }
})

test('one format repair uses the same observation, and a later failure reports the field', async t => {
  const inputs = []
  const { request, events } = await start(t, (input, _signal, trace) => {
    inputs.push(input)
    if (input.correction) return gather
    return parseDecision(JSON.stringify({ ...craft, steps: [{ kind: 'walk_to', target: 'f:18:20',
      stopWhen: { kind: 'unsupported_watcher' } }] }), trace)
  })
  await request('start', { ...command, mode: 'auto' })
  const { plan } = await until(() => request('status'), value => !!value.plan)
  assert.deepEqual(plan.steps, gather.steps)
  assert.equal(inputs.length, 2)
  assert.equal(inputs[1].correction.field, 'steps[0].stopWhen[0].kind')
  assert.match(inputs[1].correction.reason, /entity_seen/)
  assert.equal(inputs[1].correction.attempt, 1)
  assert.deepEqual(inputs[1].game, inputs[0].game)
  assert.equal(events.filter(event => event.type === 'request' && event.purpose === 'plan_repair').length, 1)
  await request('result', receipt(plan, { cutgrass: 2 }))
  const terminal = await until(() => request('status'), value => value.status === 'failed')
  assert.match(terminal.message, /steps\[0\]\.stopWhen\[0\]\.kind/)
  assert.equal(inputs.length, 3)
  assert.equal(inputs[2].correction, undefined)
})

test('exploration can only move to a revealed frontier advertised by Lua', async t => {
  const { request } = await start(t, () => ({ ...craft, steps: [{ kind: 'walk_to', target: 'f:17:20' }] }))
  await request('start', { ...command, mode: 'auto', command: '开局探图',
    observation: { ...command.observation, capabilities: ['walk_to'], exploredMap: { frontiers: [{ id: 'f:18:20' }] } } })
  const response = await until(() => request('status'), value => value.status === 'blocked')
  assert.equal(response.plan, undefined)
})

test('road waypoints remain available in revealed areas while tile watches require a reveal count', async t => {
  const { request } = await start(t, input => ({
    ...craft,
    steps: [{ kind: 'walk_to', target: 'r:18:20',
      ...(input.command.includes('新地块') ? { stopWhen: [{ kind: 'new_tiles', count: 1 }] } : {}) }],
  }))
  const game = { ...command.observation, capabilities: ['walk_to'], exploredMap: {
    frontiers: [], waypoints: [{ id: 'r:18:20' }],
  } }
  await request('start', { ...command, mode: 'auto', command: '沿路找燧石', observation: game })
  const first = await until(() => request('status'), value => !!value.plan)
  assert.equal(first.plan.steps[0].target, 'r:18:20')
  await request('start', { ...command, mode: 'auto', command: '沿路走到发现新地块', observation: game }, 'command-2')
  const second = await until(() => request('status', {}, 'command-2'), value => value.status === 'blocked')
  assert.equal(second.plan, undefined)
})

test('a sighting stops a movement batch and lets the model complete a find-only request', async t => {
  const inputs = []
  const { request, events } = await start(t, input => {
    inputs.push(input)
    return input.result ? { status: 'done', message: '发现燧石。' } : {
      ...craft, goal: '发现燧石', check: { kind: 'entity_seen', prefab: 'flint' },
      steps: [{ kind: 'walk_to', target: 'f:18:20', stopWhen: [{ kind: 'entity_seen', prefab: 'flint', radius: 10 }] }],
    }
  })
  const game = { ...command.observation, capabilities: ['walk_to'], exploredMap: { frontiers: [{ id: 'f:18:20' }] } }
  await request('start', { ...command, mode: 'auto', command: '沿路找找有没有燧石', observation: game })
  const { plan } = await until(() => request('status'), value => !!value.plan)
  const sighting = { kind: 'entity_seen', prefab: 'flint', target: '55', distance: 4, relativeAngle: 12 }
  await request('result', { ...receipt(plan, {}, []), code: 'entity_seen', event: sighting, observation: game })
  await until(() => request('status'), value => value.status === 'done')
  assert.deepEqual(inputs[1].result.event, sighting)
  assert.deepEqual(events.find(event => event.type === 'result').event, sighting)
})

test('exploration review uses accumulated revealed tiles and honors the requested dusk stop', async t => {
  const { request } = await start(t, input => input.result ? { status: 'done', message: '探图完成。' } : {
    ...craft, goal: '揭开 8 格', check: { kind: 'explored_tiles', count: 8 },
    steps: [{ kind: 'walk_to', target: 'f:18:20' }],
  })
  const game = { ...command.observation, capabilities: ['walk_to'], exploredMap: { frontiers: [{ id: 'f:18:20' }], newTiles: 0 } }
  await request('start', { ...command, mode: 'auto', command: '开局探图，黄昏前停', observation: game })
  const { plan } = await until(() => request('status'), value => !!value.plan)
  await request('result', { ...receipt(plan, {}, []), code: 'dusk', event: { kind: 'dusk' },
    observation: { ...game, travelStopped: 'dusk', exploredMap: { ...game.exploredMap, newTiles: 5 } } })
  const terminal = await until(() => request('status'), value => value.status === 'blocked')
  assert.equal(terminal.plan, undefined)
})

test('exploration plans the following segment from the new frontier snapshot', async t => {
  const calls = []
  const { request } = await start(t, input => {
    calls.push(input)
    if (input.game.exploredMap.newTiles >= 8) return { status: 'done', message: '已揭开 8 格。' }
    const frontier = input.game.exploredMap.frontiers[0]
    return { ...craft, goal: '揭开 8 格新地图', check: { kind: 'explored_tiles', count: 8 },
      steps: [{ kind: 'walk_to', target: frontier.id, maxSeconds: 12 }] }
  })
  const snapshot = (id, newTiles) => ({
    ...command.observation, capabilities: ['walk_to'], exploredMap: { frontiers: [{ id }], newTiles },
  })
  await request('start', { ...command, mode: 'auto', command: '开局探图，揭开 8 格后停', observation: snapshot('f:18:20', 0) })
  const first = (await until(() => request('status'), value => !!value.plan)).plan
  await request('result', { ...receipt(first, {}, []), code: 'new_tiles', event: { kind: 'new_tiles', count: 4 },
    observation: snapshot('f:20:21', 4) })
  const second = (await until(() => request('status'), value => !!value.plan)).plan
  assert.equal(second.steps[0].target, 'f:20:21')
  await request('result', { ...receipt(second, {}, []), code: 'new_tiles', event: { kind: 'new_tiles', count: 4 },
    observation: snapshot('f:22:22', 8) })
  await until(() => request('status'), value => value.status === 'done')
  assert.equal(calls.length, 3)
})
