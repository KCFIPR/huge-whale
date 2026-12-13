import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { startBridge } from '../bridge.js'
import { createKnowledge } from '../knowledge/index.js'
import { openEvidence } from '../knowledge/evidence.js'
import { interpretSkill, openSkills, parseSkill } from '../skills.js'

const token = 'isolated-autonomous-token'
const definition = {
  schemaVersion: 1, name: 'prepare_craft', parameters: ['item', 'count'], appliesTo: 'known_craft_recipe',
  rules: [
    { when: 'objective_met', return: 'done' },
    { when: 'can_craft', emit: { kind: 'craft', item: '$item' } },
    { when: 'visible_deficit', emit: { kind: 'gather', item: '$material', count: '$targetTotal' } },
    { when: 'explorable_deficit', emit: { kind: 'walk_to', target: '$frontier', stopWhen: '$watch' } },
    { when: 'otherwise', return: 'blocked' },
  ],
}
const raw = JSON.stringify(definition)
const pairing = { version: 2, token, sessionId: 'fixture-world', commandId: 'preparation' }
const torchRecipe = { kind: 'craft', known: true, materials: false, ingredients: { cutgrass: 2, twigs: 2 } }
const game = (inventory, changes = {}) => ({
  phase: 'day', day: 1, sampledAt: 10, capabilities: ['craft', 'gather'], inventory, inventoryFull: false,
  recipes: { torch: torchRecipe }, ...changes,
})
const edge = (id, x, z, distance, unknownNeighbors) => ({ id, x, z, distance, unknownNeighbors })
const map = (frontiers, fields = {}) => ({ x: 40, z: 50, frontiers, tiles: [{ x: 0, z: 0, kind: 'ground' }], ...fields })
const goal = (item, observation, explore = false) => ({
  command: '准备道具', mode: 'autonomous', character: { prefab: 'wilson' }, observation,
  objective: { kind: 'inventory_at_least', item, count: 1 },
  scope: { explore, untilPhase: 'night', walkBudget: explore ? 96 : 0, radius: explore ? 64 : 16 },
})
const craftable = (item, inventory, sampledAt) => game(inventory, { sampledAt,
  recipes: { [item]: { ...torchRecipe, materials: true, space: true,
    ingredients: item === 'torch' ? torchRecipe.ingredients : { twigs: 1, flint: 1 } } },
})
const verifiedCraft = (item, sampledAt, after = 1) =>
  ({ kind: 'craft', verified: true, item, after, phase: 'dusk', day: 1, sampledAt })

async function fixture(t, options = {}) {
  const events = []
  const requests = []
  const activeToken = options.token ?? token
  const bridge = await startBridge({ port: 0, token, record: event => events.push(event),
    ...options, async generateSkill(input, signal, trace) {
      trace.onCall()
      trace.usage = { inputTokens: 300, outputTokens: 140 }
      requests.push(input)
      return options.generateSkill ? options.generateSkill(input, signal, trace) : raw
    } })
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await bridge.close()
  }
  t.after(close)
  async function send(type, fields = {}, identity = {}) {
    const response = await fetch(`http://127.0.0.1:${bridge.port}/command`, {
      method: 'POST', headers: { connection: 'close' },
      body: JSON.stringify({ ...pairing, token: activeToken, ...identity, type, ...fields }),
    })
    return { http: response.status, ...await response.json() }
  }
  return { send, requests, events, close, port: bridge.port }
}

async function plan(send, identity) {
  for (let i = 0; i < 100; i++) {
    const state = await send('status', {}, identity)
    if (state.plan) return state.plan
    assert.ok(['queued', 'planning', 'reviewing', 'ready'].includes(state.status), JSON.stringify(state))
    await delay(10)
  }
  assert.fail('No plan delivered')
}

const receipt = (current, observation, fields = {}) =>
  ({ planId: current.id, outcome: 'done', code: 'segment_done', observation, ...fields })

const tree = { id: '70', kind: 'chop', prefab: 'twiggytree', item: 'twiggytree', workFor: 'twigs',
  distance: 1, stage: 3, workLeft: 15 }
const knowledge = createKnowledge({ resources: [
  { prefab: tree.prefab, action: tree.kind, count: 2, stage: 3, item: 'twigs', delivery: 'ground', source: 'tree:3' },
  { prefab: 'rock1', action: 'mine', count: 1, item: 'flint', delivery: 'ground', source: 'rock:1' },
] })
const withTools = (observation, item = 'torch') => {
  const request = goal(item, observation)
  request.scope.useTools = true
  return request
}

const craftKnowledge = createKnowledge({
  entities: [{ id: 'axe', prefab: 'axe', toolactions: ['CHOP'] }, { id: 'pickaxe', prefab: 'pickaxe', toolactions: ['MINE'] }],
  resources: [...knowledge.getSources('twigs'), ...knowledge.getSources('flint'),
    { prefab: 'twiggytree', action: 'chop', count: 1, stage: 2, item: 'twigs', delivery: 'ground', source: 'tree:2' }],
})
const axeRecipe = { kind: 'craft', known: true, materials: true, space: true, ingredients: { twigs: 1, flint: 1 } }
const rockSource = { kind: 'mine', prefab: 'rock1', item: 'rock1', workFor: 'flint', id: '88', workLeft: 6 }
function chainGame(overrides = {}) {
  return toolGame({ inventory: { twigs: 1, flint: 1, cutgrass: 2 }, tools: {},
    recipes: { torch: torchRecipe, axe: axeRecipe }, ...overrides })
}
function withCrafting(observation, explore = false) {
  const request = goal('torch', observation, explore)
  Object.assign(request.scope, { useTools: true, craftTools: true })
  return request
}

test('binds the reusable skill to a tool recipe, then returns to the original objective in one command', async t => {
  const { send, requests, events } = await fixture(t, { knowledge: craftKnowledge })
  const initial = chainGame({ inventory: { twigs: 1, cutgrass: 2 },
    recipes: { torch: torchRecipe, axe: { ...axeRecipe, materials: false, space: false } },
    targets: [tree, { id: '9', kind: 'pickup', item: 'flint', prefab: 'flint' }] })
  await send('start', withCrafting(initial))
  const gather = await plan(send)
  assert.equal(gather.steps[0].item, 'flint')
  assert.equal(gather.steps[0].count, 1)
  assert.equal(gather.steps[0].dependencies[0].tool, 'axe')
  assert.equal(requests[0].activeRecipe, 'axe')
  assert.equal(requests[0].goal.item, 'torch')
  assert.doesNotMatch(JSON.stringify(requests[0]), /"targets"|"target"/)
  await send('result', receipt(gather, chainGame({ sampledAt: 12 })))
  const craft = await plan(send)
  assert.equal(craft.steps[0].item, 'axe')
  assert.equal(craft.steps[0].dependencies[0].required, 2)
  await send('result', receipt(craft, toolGame({ sampledAt: 14 }), { effects: [verifiedCraft('axe', 14)] }))
  const equip = await plan(send)
  assert.equal(equip.steps[0].kind, 'equip')
  assert.equal(equip.steps[0].dependencies, undefined)
  assert.equal(requests.length, 1)
  assert.deepEqual(events.filter(r => r.type === 'plan').map(r => r.acquisition.active), ['axe', 'axe', 'torch'])
  assert.equal(events.some(r => r.type === 'finished'), false)
})

test('rejects cycles, missing unlocks, duplicate sources, poor yields and missing authorization', async t => {
  const { send, events, requests } = await fixture(t, { knowledge: craftKnowledge })
  const short = { ...tree, stage: 2 }
  const insufficient = { ...axeRecipe, materials: false }
  const scenarios = [
    [withTools(chainGame()), 'missing_tool'],
    [withCrafting(chainGame({ inventory: { cutgrass: 2 }, recipes: { torch: torchRecipe, axe: insufficient } })), 'dependency_cycle'],
    [withCrafting(chainGame({ targets: [short, short] })), 'insufficient_yield'],
    [withCrafting(chainGame({ recipes: { torch: torchRecipe, axe: { ...axeRecipe, known: false } } })), 'tool_recipe_unavailable'],
    [withCrafting(chainGame({ inventory: { twigs: 1, cutgrass: 2 }, targets: [tree, rockSource],
      recipes: { torch: torchRecipe, axe: insufficient, pickaxe: { ...insufficient, ingredients: { twigs: 2, flint: 2 } } } })), 'dependency_cycle'],
  ]
  for (const [i, [request, code]] of scenarios.entries()) {
    assert.equal((await send('start', request, { commandId: 'blocked-chain-' + i })).status, 'blocked')
    assert.equal(events.findLast(r => r.type === 'finished').code, code)
  }
  const invalid = withCrafting(chainGame())
  invalid.scope.useTools = false
  assert.equal((await send('start', invalid, { commandId: 'invalid-chain' })).http, 400)
  assert.equal(requests.length, 0)
})

test('multiple trees may repay the tool cost, but a stale plan cannot spend after a source vanishes', async t => {
  const { send, events } = await fixture(t, { knowledge: craftKnowledge })
  const short = { ...tree, stage: 2 }
  await send('start', withCrafting(chainGame({ targets: [short, { ...short, id: '71' }] })))
  const craft = await plan(send)
  assert.deepEqual(craft.steps[0].dependencies[0].targets, ['70', '71'])
  const changed = chainGame({ targets: [short], sampledAt: 21 })
  assert.equal((await send('result', receipt(craft, changed, { outcome: 'failed', code: 'stale_observation' }))).status, 'blocked')
  assert.equal(events.findLast(r => r.type === 'finished').code, 'insufficient_yield')
})

test('recursive tool recipes respect reserved seed stock and rebound to a changed character recipe', async t => {
  const { send, events } = await fixture(t, { knowledge: craftKnowledge })
  const make = ingredients => chainGame({
    inventory: { twigs: 1, cutgrass: 2, rocks: 2 }, targets: [tree, rockSource],
    recipes: { torch: torchRecipe, axe: { ...axeRecipe, materials: false },
      pickaxe: { ...axeRecipe, ingredients } },
  })
  const blocked = withCrafting(make({ rocks: 1, twigs: 1 }))
  assert.equal((await send('start', blocked)).status, 'blocked')
  assert.equal(events.findLast(r => r.type === 'finished').code, 'reserved_material')
  const identity = { commandId: 'custom-tool' }
  await send('start', withCrafting(make({ rocks: 2 })), identity)
  const craft = await plan(send, identity)
  assert.equal(craft.steps[0].item, 'pickaxe')
  assert.deepEqual(craft.steps[0].dependencies.map(d => d.tool), ['axe', 'pickaxe'])
  const equipped = make({ rocks: 2 })
  equipped.inventory = { twigs: 1, cutgrass: 2, pickaxe: 1 }
  equipped.tools = { pickaxe: { MINE: true } }
  equipped.sampledAt = 13
  await send('result', receipt(craft, equipped, { effects: [verifiedCraft('pickaxe', 13)] }), identity)
  const equip = await plan(send, identity)
  assert.equal(equip.steps[0].kind, 'equip')
  assert.deepEqual(equip.steps[0].dependencies.map(d => d.tool), ['axe'])
})

test('explores for a missing tool ingredient and switches to it when the game reports a pickup', async t => {
  const { send } = await fixture(t, { knowledge: craftKnowledge })
  const initial = chainGame({ inventory: { twigs: 1, cutgrass: 2 },
    recipes: { torch: torchRecipe, axe: { ...axeRecipe, materials: false } },
    capabilities: ['gather', 'craft', 'walk_to', 'equip', 'chop'], walkRemaining: 80,
    exploredMap: map([edge('f:41:50', 1, 0, 4, 2)], { seen: 30 }) })
  await send('start', withCrafting(initial, true))
  const travel = await plan(send)
  assert.equal(travel.steps[0].kind, 'walk_to')
  assert.ok(travel.steps[0].stopWhen.some(c => c.prefab === 'flint'))
  const found = { ...initial, targets: [tree, { id: '11', kind: 'pickup', item: 'flint', prefab: 'flint' }], sampledAt: 14 }
  await send('result', receipt(travel, found, { event: { kind: 'entity_seen', prefab: 'flint', target: '11' } }))
  const gather = await plan(send)
  assert.equal(gather.steps[0].item, 'flint')
  assert.equal(gather.steps[0].dependencies[0].tool, 'axe')
})

test('a direct source supersedes tool crafting and an unsupported intermediate receipt stops spending', async t => {
  const { send, events } = await fixture(t, { knowledge: craftKnowledge })
  await send('start', withCrafting(chainGame({ resourceCounts: { twigs: 1 } })))
  assert.deepEqual((await plan(send)).steps, [{ kind: 'gather', item: 'twigs', count: 2 }])
  const id = { commandId: 'no-evidence' }
  await send('start', withCrafting(chainGame()), id)
  const craft = await plan(send, id)
  assert.equal((await send('result', receipt(craft, chainGame({ sampledAt: 12 })), id)).status, 'blocked')
  assert.equal(events.findLast(r => r.type === 'finished').code, 'tool_unconfirmed')
})
const toolGame = (changes = {}) => game({ cutgrass: 2, axe: 1 }, {
  capabilities: ['equip', 'gather', 'craft', 'chop', 'mine'], tools: { axe: { CHOP: true } }, targets: [tree], ...changes,
})

const trialGame = (changes = {}) => toolGame({ actor: 'wilson', season: 'autumn', secondsToNight: 300,
  equipment: { hands: 'axe' }, handActions: { CHOP: true }, targets: [{ ...tree, testable: true }], ...changes })
const withTrials = (changes = {}) => {
  const request = withTools(trialGame(changes))
  request.scope.trials = true
  return request
}
async function learningProfile(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dst-trials-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const manifest = { build: '123', scriptsSha256: 'abc' }
  return async (mode = 'player_visible') => createKnowledge({ manifest, resources: knowledge.getSources('twigs') },
    { mode, evidence: await openEvidence(directory, manifest) })
}

test('trials require opt-in, tools, time, live candidates and an unmet need with no known route', async t => {
  const open = await learningProfile(t)
  let calls = 0
  const options = { skills: { current: { definition }, save() {} }, proposeSource() { calls++; return '{"candidate":1}' } }
  const { send } = await fixture(t, { knowledge: await open(), ...options })
  const invalid = withTrials()
  invalid.scope.useTools = false
  assert.equal((await send('start', invalid)).http, 400)
  assert.equal((await send('start', withTools(trialGame()))).status, 'blocked')
  for (const [i, fields] of [{ phase: 'dusk' }, { secondsToNight: 59 }, { inventoryFull: true },
    { targets: [tree] }, { tools: {}, handActions: {} }, { targets: [{ ...tree, testable: true, workLeft: 21 }] }].entries()) {
    assert.equal((await send('start', withTrials(fields), { commandId: 'gated-' + i })).status, 'blocked')
  }
  const id = { commandId: 'direct' }
  await send('start', withTrials({ resourceCounts: { twigs: 1 } }), id)
  assert.equal((await plan(send, id)).steps[0].kind, 'gather')
  const full = await fixture(t, { knowledge: await open('full'), ...options })
  await full.send('start', withTrials())
  assert.deepEqual((await plan(full.send)).steps, [{ kind: 'chop', target: tree.id, finish: true, material: 'twigs' }])
  assert.equal(calls, 0)
})

test('invalid hypotheses, declined proposals and provider failures fall back without spending tools', async t => {
  const open = await learningProfile(t)
  for (const raw of ['{"candidate":1,"target":"70"}', '{"candidate":0}', '{"candidate":2}', null]) {
    const { send, events } = await fixture(t, { knowledge: await open(), skills: { current: { definition }, save() {} },
      proposeSource(input, signal, trace) { trace.onCall(); if (!raw) throw new Error('offline'); return raw } })
    const request = withTrials({ walkRemaining: 90, exploredMap: map([edge('f:41:50', 1, 0, 4, 2)], { seen: 30 }),
      capabilities: [...trialGame().capabilities, 'walk_to'] })
    Object.assign(request.scope, { explore: true, walkBudget: 96, radius: 64 })
    await send('start', request)
    assert.equal((await plan(send)).steps[0].kind, 'walk_to')
    assert.deepEqual(events.filter(r => r.type === 'request').map(r => r.purpose), ['source_hypothesis'])
  }
})

test('reopens attributed drops, rechecks a repeated source without a call and suspends it after a counterexample', async t => {
  const open = await learningProfile(t)
  const inputs = []
  for (let round = 0; round < 4; round++) {
    const knowledge = await open()
    const { send, events, close } = await fixture(t, { knowledge, skills: { current: { definition }, save() {} },
      proposeSource(input, signal, trace) { trace.onCall(); inputs.push(input); return '{"candidate":1}' } })
    const state = await send('start', withTrials())
    if (round === 3) {
      assert.equal(state.status, 'blocked')
      const [row] = knowledge.observations(trialGame(), 'twigs')
      assert.equal(row.confidence, 'disputed')
      assert.equal(row.confirmed, 2)
      assert.equal(row.contradicted, 1)
      break
    }
    const chop = await plan(send)
    assert.deepEqual(chop.steps, [{ kind: 'chop', target: tree.id, finish: true, material: 'twigs', trial: true }])
    assert.equal(events.find(r => r.type === 'plan').trial.basis, round === 2 ? 'observed' : 'hypothesis')
    const sourceDrops = round === 2 ? { log: 2 } : { twigs: 2 }
    const after = trialGame({ sampledAt: 25, targets: [{ ...tree, id: '72', testable: true }], resourceCounts: sourceDrops })
    const cut = receipt(chop, after, { effects: [{ kind: 'chop', target: tree.id, prefab: tree.prefab,
      verified: true, finished: true, workBefore: 15, workAfter: 0, nearbyDrops: sourceDrops, sourceDrops, allDropsSeen: true }] })
    await send('result', cut)
    await send('result', cut)
    if (round < 2) assert.equal((await plan(send)).steps[0].kind, 'gather')
    else assert.equal(events.find(r => r.type === 'finished').evidence.trial.outcome, 'other_drops')
    assert.equal(events.filter(r => r.type === 'result').length, 1)
    await close()
  }
  assert.equal(inputs.length, 2)
  assert.equal(inputs[1].candidates[0].prior.confirmed, 1)
  assert.doesNotMatch(JSON.stringify(inputs), /"target"|"id"|"workFor"|"planId"/)
})

test('trial selection cannot switch targets after equipping or when the player takes over', async t => {
  const open = await learningProfile(t)
  const knowledge = await open()
  const { send, events } = await fixture(t, { knowledge, proposeSource(input, signal, trace) {
    trace.onCall()
    return '{"candidate":1}'
  } })
  await send('start', withTrials({ equipment: {}, handActions: {} }))
  const equip = await plan(send)
  assert.equal(equip.steps[0].workTarget, tree.id)
  const changed = trialGame({ sampledAt: 12, targets: [{ ...tree, testable: true, id: '71' }] })
  assert.equal((await send('result', receipt(equip, changed))).status, 'blocked')
  assert.equal(events.find(r => r.type === 'finished').evidence.trial.outcome, 'changed')
  const pending = await fixture(t, { knowledge, async proposeSource(input, signal, trace) {
    trace.onCall()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return '{"candidate":1}'
  } })
  await pending.send('start', withTrials())
  const cancelled = await pending.send('cancel', { code: 'manual_input', sampledAt: 11 })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(pending.events.some(r => r.type === 'plan'), false)
  assert.deepEqual(knowledge.observations(changed, 'twigs'), [])
})

test('a learned pick source can stop exploration in another world without enabling work trials', async t => {
  const open = await learningProfile(t)
  const knowledge = await open()
  knowledge.observe(trialGame(), { planId: 'pick', outcome: 'done', effects: [{ kind: 'gather', verified: true,
    prefab: 'modded_sapling', action: 'pick', item: 'twigs', before: 0, after: 1 }],
  observation: trialGame({ inventory: { twigs: 1 } }) })
  await knowledge.close()
  const { send } = await fixture(t, { knowledge: await open(), skills: { current: { definition }, save() {} } })
  const observation = trialGame({ targets: [], walkRemaining: 96, capabilities: ['craft', 'gather', 'walk_to'],
    exploredMap: map([edge('f:41:50', 1, 0, 4, 2)], { seen: 30 }) })
  await send('start', goal('torch', observation, true))
  assert.deepEqual((await plan(send)).steps[0].stopWhen, [
    { kind: 'entity_seen', prefab: 'modded_sapling', radius: 12 }, { kind: 'new_tiles', count: 4 },
  ])
})

test('uses owned tools, waits for observable loot and verifies inventory before crafting', async t => {
  const { send, requests, events } = await fixture(t, { knowledge })
  await send('start', withTools(toolGame()))
  const equip = await plan(send)
  assert.deepEqual(equip.steps, [{ kind: 'equip', slot: 'hands', item: 'axe', material: 'twigs', workTarget: tree.id }])
  const held = toolGame({ equipment: { hands: 'axe' }, handActions: { CHOP: true }, sampledAt: 12 })
  await send('result', receipt(equip, held, { effects: [{ kind: 'equip', item: 'axe', verified: true }] }))
  const chop = await plan(send)
  assert.deepEqual(chop.steps, [{ kind: 'chop', target: tree.id, finish: true, material: 'twigs' }])
  const ground = { ...held, sampledAt: 24, targets: [{ kind: 'pickup', id: '74', item: 'twigs', prefab: 'twigs' }],
    resourceCounts: { twigs: 2 } }
  const cut = receipt(chop, ground, { effects: [{ kind: 'chop', target: tree.id, verified: true, finished: true,
    hits: 15, workBefore: 15, workAfter: 0, nearbyDrops: { twigs: 2 } }] })
  await send('result', cut)
  await send('result', cut)
  const gather = await plan(send)
  assert.deepEqual(gather.steps, [{ kind: 'gather', item: 'twigs', count: 2 }])
  await send('result', receipt(gather, craftable('torch', { cutgrass: 2, twigs: 2 }, 28)))
  const craft = await plan(send)
  assert.equal(craft.steps[0].kind, 'craft')
  assert.equal((await send('result', receipt(craft, game({ torch: 1 }, { sampledAt: 30 }),
    { effects: [verifiedCraft('torch', 30)] }))).status, 'done')
  assert.equal(requests.length, 1)
  assert.equal(events.filter(r => r.type === 'plan' && r.source === 'work').length, 2)
  assert.equal(events.filter(r => r.type === 'result' && r.progress?.worked).length, 1)
  assert.deepEqual(events.find(r => r.type === 'finished').evidence.deficits, [])
})

test('does not spend durability outside scope or on unavailable, stale, unrelated or directly gatherable resources', async t => {
  const { send, requests } = await fixture(t, { knowledge })
  const old = goal('torch', toolGame())
  assert.equal((await send('start', old)).status, 'blocked')
  for (const [index, observation] of [
    toolGame({ tools: {} }), toolGame({ inventoryFull: true }), toolGame({ capabilities: ['gather', 'craft'] }),
    ...[{ workFor: 'flint' }, { workLeft: 0 }, { stage: 4 }, { kind: 'dig' }, { id: 'bad' }]
      .map(fields => toolGame({ targets: [{ ...tree, ...fields }] })),
  ].entries()) {
    assert.equal((await send('start', withTools(observation), { commandId: 'invalid-' + index })).status, 'blocked')
  }
  assert.equal(requests.length, 0)
  const identity = { commandId: 'direct' }
  await send('start', withTools(toolGame({ resourceCounts: { twigs: 1 } })), identity)
  assert.equal((await plan(send, identity)).steps[0].kind, 'gather')
})

test('reuses a skill for mining, rechecks a stale target and never treats a finished rock as flint', async t => {
  const { send, requests, events } = await fixture(t, { knowledge, skills: { current: { definition }, save() {} } })
  const rock = { ...tree, id: '87', prefab: 'rock1', item: 'rock1', kind: 'mine', workFor: 'flint', workLeft: 6 }
  const mining = toolGame({ inventory: { pickaxe: 1, twigs: 1 }, tools: { pickaxe: { MINE: true } },
    equipment: { hands: 'pickaxe' }, handActions: { MINE: true }, targets: [rock],
    recipes: { axe: { ...torchRecipe, ingredients: { flint: 1, twigs: 1 } } } })
  await send('start', withTools(mining, 'axe'))
  const first = await plan(send)
  assert.equal(first.steps[0].kind, 'mine')
  await send('result', receipt(first, { ...mining, sampledAt: 21 }, { outcome: 'failed', code: 'stale_observation' }))
  const retry = await plan(send)
  assert.equal(retry.sampledAt, 21)
  assert.equal((await send('result', receipt(retry, { ...mining, targets: [{ ...rock, id: '88' }], sampledAt: 25 },
    { effects: [{ kind: 'mine', target: rock.id, verified: true, workBefore: 6, workAfter: 0,
      finished: true, nearbyDrops: { flint: 1 } }] }))).status, 'blocked')
  assert.equal(requests.length, 0)
  assert.equal(events.find(r => r.type === 'finished').code, 'drop_unconfirmed')
})

test('an automatically equipped replacement resumes the same tree without a second equip effect', async t => {
  const { send, events } = await fixture(t, { knowledge, skills: { current: { definition }, save() {} } })
  const hands = { equipment: { hands: 'axe' }, handActions: { CHOP: true } }
  await send('start', withTools(toolGame({ ...hands, inventory: { axe: 2, cutgrass: 2 } })))
  const first = await plan(send)
  assert.equal(first.steps[0].kind, 'chop')
  const partial = toolGame({ targets: [{ ...tree, workLeft: 13 }], sampledAt: 12 })
  await send('result', receipt(first, partial, { outcome: 'failed', code: 'tool_broken',
    effects: [{ kind: 'chop', target: tree.id, verified: true, workBefore: 15, workAfter: 13, finished: false }] }))
  const equip = await plan(send)
  assert.equal(equip.steps[0].kind, 'equip')
  await send('result', receipt(equip, { ...partial, ...hands, sampledAt: 14 }, { effects: [] }))
  const resumed = await plan(send)
  assert.deepEqual(resumed.steps, first.steps)
  assert.equal(events.filter(r => r.type === 'plan').at(-1).work.workLeft, 13)
})

test('validates the root authorization and immediately accepts existing inventory', async t => {
  const { send, requests, events } = await fixture(t)
  const request = goal('torch', game({ torch: 1 }))
  assert.equal((await send('start', { ...request, objective: {} })).http, 400)
  assert.equal((await send('start', { ...request, scope: { ...request.scope, radius: 64 } })).http, 400)
  assert.equal((await send('start', { ...request, objective: { ...request.objective, item: 'campfire' } })).http, 400)
  assert.equal((await send('start', request)).status, 'done')
  assert.equal((await send('status')).plan, undefined)
  assert.equal(requests.length, 0)
  assert.equal(events.find(event => event.type === 'finished').evidence.batches, 0)
  assert.ok(!events.some(event => event.type === 'skill_store'))
})

test('generates once, resamples stale plans, gathers exact totals and reuses the skill in another world', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dst-autonomous-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const first = await fixture(t, { skills: await openSkills(directory) })
  const partial = game({ cutgrass: 1, twigs: 2 }, { resourceCounts: { cutgrass: 1 },
    targets: [{ id: '12', item: 'cutgrass', prefab: 'grass', kind: 'pick' }] })
  await first.send('start', goal('torch', partial))
  const stale = await plan(first.send)
  assert.equal(stale.sampledAt, 10)
  assert.equal(stale.maxAge, 10)
  await first.send('result', receipt(stale, { ...partial, sampledAt: 30 },
    { outcome: 'failed', code: 'stale_observation' }))
  const gather = await plan(first.send)
  assert.equal(gather.sampledAt, 30)
  assert.deepEqual(gather.steps, [{ kind: 'gather', item: 'cutgrass', count: 2 }])
  const gathered = receipt(gather, craftable('torch', { cutgrass: 2, twigs: 2 }, 33))
  await first.send('result', gathered)
  await first.send('result', gathered)
  const craft = await plan(first.send)
  assert.deepEqual(craft.steps, [{ kind: 'craft', item: 'torch' }])
  assert.equal((await first.send('result', receipt(craft, game({ torch: 1 }, { sampledAt: 34 }),
    { effects: [verifiedCraft('torch', 34)] }))).status, 'done')
  await first.close()
  const finished = first.events.find(event => event.type === 'finished').evidence
  assert.equal(finished.modelRequests, 1)
  assert.equal(finished.staleBatches, 1)
  assert.equal(finished.usage.outputTokens, 140)
  assert.equal(first.events.filter(event => event.type === 'result').length, 3)
  assert.equal(first.events.find(event => event.type === 'skill_store').status, 'saved')
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'skills.json'), 'utf8')).skill.definition, definition)

  const second = await fixture(t, { skills: await openSkills(directory) })
  const identity = { sessionId: 'new-world', commandId: 'axe-task' }
  await second.send('start', goal('axe', craftable('axe', { twigs: 1, flint: 1 }, 8)), identity)
  const axe = await plan(second.send, identity)
  assert.deepEqual(axe.steps, [{ kind: 'craft', item: 'axe' }])
  await second.send('result', receipt(axe, game({ axe: 1 }, { sampledAt: 9 }),
    { effects: [verifiedCraft('axe', 9)] }), identity)
  await second.close()
  const reused = second.events.find(event => event.type === 'finished').evidence
  assert.equal(second.requests.length, 0)
  assert.equal(reused.skill.version, finished.skill.version)
  assert.equal(reused.skill.source, 'reuse')
  assert.equal(reused.skill.sourceCommandId, pairing.commandId)
  assert.equal(JSON.parse(await readFile(join(directory, 'skills.json'), 'utf8')).skill.successes, 2)
})

test('explores advertised edges with no known source and resumes the same task after finding supplies', async t => {
  const { send, requests, events } = await fixture(t)
  const grass = { item: 'cutgrass', prefab: 'grass', id: '13', kind: 'pick' }
  const inventory = { cutgrass: 1, twigs: 2 }
  const initiallyMissing = game(inventory, { capabilities: ['gather', 'craft', 'walk_to'], walkRemaining: 25,
    exploredMap: map([edge('f:41:50', 1, 0, 4, 1), edge('f:40:52', 0, 2, 8, 3), edge('f:48:50', 8, 0, 30, 4)]) })
  await send('start', goal('torch', initiallyMissing, true))
  const walk = await plan(send)
  assert.equal(walk.steps[0].target, 'f:40:52')
  assert.equal(walk.steps[0].stopWhen, undefined)
  const found = receipt(walk, { ...initiallyMissing, sampledAt: 13, exploredMap: map([], { z: 52 }),
    resourceCounts: { cutgrass: 1 }, targets: [grass] },
  { effects: [{ kind: 'walk_to', distance: 7.5, verified: true }] })
  assert.notEqual((await send('result', found)).status, 'done')
  const gather = await plan(send)
  assert.deepEqual(gather.steps, [{ kind: 'gather', item: 'cutgrass', count: 2 }])
  await send('result', receipt(gather, craftable('torch', { cutgrass: 2, twigs: 2 }, 16)))
  const craft = await plan(send)
  const duskResult = receipt(craft, game({ torch: 1 }, { phase: 'night', sampledAt: 20, danger: 'dark' }),
    { effects: [verifiedCraft('torch', 19)] })
  assert.equal((await send('result', duskResult)).status, 'done')
  assert.equal(requests.length, 1)
  assert.equal(events.find(event => event.type === 'plan').exploration.candidates.length, 2)
  assert.equal(events.find(event => event.type === 'finished').evidence.walkDistance, 7.5)
})

test('uses learned source prefabs for watches, then switches candidates after a failed route', async t => {
  const { send } = await fixture(t)
  const exploredMap = map([edge('f:41:50', 1, 0, 4, 2), edge('f:40:52', 0, 2, 8, 1)], { seen: 25 })
  const start = game({ cutgrass: 2 }, { capabilities: ['gather', 'craft', 'walk_to'], exploredMap, walkRemaining: 25,
    resourceCounts: { twigs: 1 }, targets: [{ item: 'twigs', prefab: 'sapling', id: '18', kind: 'pick' }] })
  await send('start', goal('torch', start, true))
  const gather = await plan(send)
  assert.equal(gather.steps[0].count, 1)
  const missing = { ...start, inventory: { cutgrass: 2, twigs: 1 }, resourceCounts: {}, targets: [], sampledAt: 12 }
  await send('result', receipt(gather, missing))
  const walk = await plan(send)
  assert.deepEqual(walk.steps[0].stopWhen, [{ kind: 'entity_seen', prefab: 'sapling', radius: 12 }, { kind: 'new_tiles', count: 4 }])
  await send('result', receipt(walk, { ...missing, sampledAt: 15 }, { outcome: 'failed', code: 'not_reachable' }))
  const alternate = await plan(send)
  assert.notEqual(alternate.steps[0].target, walk.steps[0].target)
  await send('result', receipt(alternate, { ...missing, sampledAt: 18 }, { outcome: 'failed', code: 'not_reachable' }))
  assert.equal((await send('status')).status, 'blocked')
})

test('enforces the total batch budget even when each exploration reveals new ground', async t => {
  const { send, events, requests } = await fixture(t)
  const observation = index => game({ twigs: 2 }, { sampledAt: index + 10, capabilities: ['gather', 'craft', 'walk_to'],
    walkRemaining: 96 - 2 * index,
    exploredMap: map([edge(`f:${41 + index}:50`, 1, 0, 2, 1)], { x: 40 + index, seen: 25 + index }) })
  await send('start', goal('torch', observation(0), true))
  for (let i = 1; i <= 24; i++) {
    const walk = await plan(send)
    await send('result', receipt(walk, observation(i), { event: { kind: 'new_tiles', count: 1 } }))
  }
  const finished = events.find(event => event.type === 'finished')
  assert.equal(finished.code, 'batch_budget')
  assert.equal(finished.evidence.batches, 24)
  assert.equal(finished.evidence.newTiles, 24)
  assert.equal((await send('status')).plan, undefined)
  assert.equal(requests.length, 1)
})

test('repairs one invalid skill and rejects model-controlled targets and actions', async t => {
  const invalid = structuredClone(definition)
  invalid.rules[1].emit.item = 'torch'
  assert.match(parseSkill(JSON.stringify(invalid)).error, /emit/)
  assert.match(parseSkill(JSON.stringify({ ...definition, extra: 1 })).error, /definition/)
  assert.match(parseSkill(JSON.stringify({ ...definition, rules: definition.rules.slice(1) })).error, /objective_met/)
  const { send, requests, events } = await fixture(t, {
    generateSkill(input) { return input.correction ? raw : JSON.stringify(invalid) },
  })
  await send('start', goal('torch', craftable('torch', { cutgrass: 2, twigs: 2 }, 10)))
  await plan(send)
  assert.equal(requests.length, 2)
  assert.match(requests[1].correction, /rules\[1\].emit/)
  assert.deepEqual(events.filter(event => event.type === 'request').map(row => row.purpose), ['skill_generation', 'skill_repair'])

  const failed = await fixture(t, { generateSkill: () => 'not json' })
  const state = await failed.send('start', goal('torch', craftable('torch', {}, 10)))
  assert.ok(['planning', 'failed'].includes(state.status))
  for (let i = 0; i < 20 && (await failed.send('status')).status !== 'failed'; i++) await delay(10)
  assert.equal((await failed.send('status')).status, 'failed')
  assert.equal(failed.requests.length, 2)
  assert.ok(!failed.events.some(event => event.type === 'dispatch'))
})

test('rule order controls which available deficit is gathered', () => {
  const full = { ...definition.rules[2], when: 'visible_full_deficit' }
  const choose = (first, second) => ({ ...definition, rules: [
    ...definition.rules.slice(0, 2), first, second, ...definition.rules.slice(3),
  ] })
  const generic = definition.rules[2]
  const state = { visible: { item: 'cutgrass', targetTotal: 2 }, full: { item: 'twigs', targetTotal: 3 } }
  for (const [skill, expected] of [[choose(generic, full), 'cutgrass'], [choose(full, generic), 'twigs']]) {
    assert.ok(parseSkill(JSON.stringify(skill)).definition)
    assert.equal(interpretSkill(skill, 'torch', state).step.item, expected)
  }
})

test('blocks unavailable recipes, full inventory and unauthorized or unavailable exploration locally', async t => {
  const { send, requests, events } = await fixture(t)
  const scenarios = [
    [game({}, { recipes: {} }), false, 'recipe_unavailable'],
    [game({}, { inventoryFull: true, recipes: { torch: { ...torchRecipe, materials: true, space: false } } }), false, 'inventory_full'],
    [game({}, { capabilities: ['gather', 'craft', 'walk_to'], exploredMap: map([edge('f:41:50', 1, 0, 4, 2)]),
      walkRemaining: 96 }), false, 'no_resource_route'],
    [game({}, { capabilities: ['gather', 'craft', 'walk_to'], walkRemaining: 96 }), true, 'no_resource_route'],
  ]
  for (const [index, [gameState, explore, reason]] of scenarios.entries()) {
    const response = await send('start', goal('torch', gameState, explore), { commandId: `blocked-${index}` })
    assert.equal(response.status, 'blocked')
    assert.equal(events.filter(row => row.type === 'finished').at(-1).code, reason)
  }
  assert.equal(requests.length, 0)
})

test('requires actual incremental inventory and evidence of finishing before night', async t => {
  const { send } = await fixture(t)
  const request = goal('torch', craftable('torch', { torch: 1, twigs: 2, cutgrass: 2 }, 10))
  request.objective.kind = 'inventory_delta'
  await send('start', request)
  const craft = await plan(send)
  const changed = game({ torch: 2 }, { phase: 'night', sampledAt: 18 })
  const state = await send('result', receipt(craft, changed, { effects: [verifiedCraft('torch', 17, 2)] }))
  assert.equal(state.status, 'done')
  const afterNight = { commandId: 'too-late' }
  await send('start', request, afterNight)
  const late = await plan(send, afterNight)
  assert.equal((await send('result', receipt(late, changed), afterNight)).status, 'expired')
})

test('manual, night and danger cancellation while waiting aborts generation and drops late results', async t => {
  const { send, events } = await fixture(t, {
    async generateSkill(_input, signal) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return raw
    },
  })
  for (const code of ['manual_input', 'night', 'threat']) {
    const identity = { commandId: code }
    await send('start', goal('torch', craftable('torch', {}, 10)), identity)
    const state = await send('cancel', { reason: code, code, sampledAt: 13 }, identity)
    assert.equal(state.status, code === 'night' ? 'expired' : 'cancelled')
    assert.equal((await send('status', {}, identity)).plan, undefined)
    assert.equal((await send('result', { planId: 'late', outcome: 'done', observation: game({ torch: 1 }) }, identity)).http, 409)
    assert.equal(events.filter(event => event.commandId === code && event.type === 'finished')[0].evidence.modelRequests, 1)
  }
  assert.ok(!events.some(event => event.type === 'plan'))
})

test('rotating the bridge rejects old tokens, bridge identities and results', async t => {
  const first = await fixture(t)
  const previous = await first.send('start', goal('torch', craftable('torch', {}, 10)))
  const oldPlan = await plan(first.send)
  await first.close()
  const second = await fixture(t, { port: first.port, token: 'rotated-autonomous-token' })
  assert.equal((await second.send('status', {}, { token })).http, 403)
  assert.equal((await second.send('status', {}, { bridgeId: previous.bridgeId })).http, 409)
  assert.equal((await second.send('result', receipt(oldPlan, game({ torch: 1 })))).http, 404)
})

test('isolates skill stores and preserves damaged or incompatible storage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dst-isolated-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const reports = []
  const path = join(directory, 'skills.json')
  for (const contents of ['{malformed', '{"schemaVersion":2}']) {
    await writeFile(path, contents)
    const skills = await openSkills(directory, stage => reports.push(stage))
    assert.equal(skills.current, undefined)
    assert.equal(skills.readable, false)
    assert.equal(await skills.save({}, { status: 'done' }), 'unavailable')
    assert.equal(await readFile(path, 'utf8'), contents)
  }
  const profile = await openSkills(join(directory, 'different-profile'))
  assert.equal(profile.readable, true)
  assert.equal(profile.current, undefined)
  assert.deepEqual(reports, ['read-skills', 'read-skills'])
})
