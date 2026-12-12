import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { startBridge } from '../bridge.js'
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
