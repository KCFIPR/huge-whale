import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAtlas, readSurvey, estimate } from '../atlas.js'
import { autonomousStart, createAgent } from '../agent.js'
import { createWorld, exploration, observeWorld } from '../world.js'
import { createKnowledge } from '../knowledge/index.js'
import { startBridge } from '../bridge.js'

const manifest = { build: '765779', scriptsSha256: 'sample' }
const here = { x: 20, z: 20 }
const flint = { kind: 'pickup', item: 'flint', prefab: 'flint', id: '12', terrain: 'rocky', x: 21, z: 20 }
const rock = { ...flint, kind: 'mine', id: '13', prefab: 'rock1', item: 'rock1' }
const tile = (x, kind, z = 0) => ({ x, z, kind })
function view(resources = [], patch = {}) {
  return { ...here, tiles: [tile(0, 'grass'), { ...tile(1, 'road'), terrain: 'rocky' }, tile(2, 'water')],
    survey: { radius: 16, complete: true, resources, count: resources.length, covered: [here, flint], ...patch } }
}
const game = (map, extra = {}) => ({ actor: 'wx78', day: 1, phase: 'day', sampledAt: 10, inventory: { twigs: 1 },
  capabilities: ['walk_to', 'gather', 'craft', 'mine', 'equip'], walkRemaining: 96, exploredMap: map, ...extra })
const scope = { explore: true, adaptive: true, useTools: true, untilPhase: 'night', radius: 64, walkBudget: 96 }
const check = { kind: 'inventory_at_least', item: 'axe', count: 1 }
const knowledge = createKnowledge({ resources: [{ action: 'mine', item: 'flint', prefab: 'rock1', count: 1 }] })

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), 'dst-map-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('absolute coordinates retain base terrain under roads and never promote partial or hidden tiles', () => {
  const complete = readSurvey(view([flint], { covered: [here, here, { x: 22, z: 20 }, { x: 23, z: 20 }] }))
  assert.equal(complete.tiles.get('21:20').terrain, 'rocky')
  assert.equal(complete.tiles.get('21:20').kind, 'road')
  assert.deepEqual([...complete.covered], ['20:20'])
  assert.equal(complete.resources.get('12').x, 21)
  for (const m of [view([flint, flint]), view([flint], { count: 12 }), view([flint], { complete: false }),
    view([{ ...flint, terrain: 'forest' }]), view([{ ...flint, x: 40 }]), { ...here }]) {
    assert.equal(readSurvey(m).covered.size, 0)
  }
  const w = createWorld()
  observeWorld(w, game(view(), { targets: [{ ...flint, tileX: 21, tileZ: 20 }] }), [{ item: 'flint' }])
  assert.equal(w.resources.get('flint').get('flint').x, 21)
})

test('persistent map deduplicates repeated observations, records depletion and keeps coordinates world-local', async t => {
  const path = await temp(t)
  const db = await openAtlas(path, manifest)
  const one = db.bind('one')
  const seen = game(view([flint, { ...flint, id: '15' }]))
  assert.equal(one.observe(seen).newSamples, 2)
  assert.equal(one.observe(seen).newSamples, 0)
  one.hazard(seen)
  assert.equal(one.summary().resources, 2)
  assert.equal(one.cells.get('20:20').visited, true)
  await db.close()
  const reopened = await openAtlas(path, manifest)
  const again = reopened.bind('one')
  assert.equal(again.summary().priorTiles, 3)
  assert.equal(again.cells.get('20:20').dangerDay, 1)
  assert.equal(again.cells.get('21:20').resources.length, 2)
  again.observe(game(view([], { complete: false, reason: 'resource_limit' })))
  assert.equal(again.cells.get('21:20').resources.length, 2)
  assert.equal(again.observe(game(view())).removed, 2)
  assert.equal(again.cells.get('21:20').resources.length, 0)
  assert.deepEqual(again.cells.get('21:20').depleted.prefabs, ['flint'])
  const two = reopened.bind('two')
  assert.equal(two.cells.size, 0)
  two.observe(game(view()))
  const group = two.stats.get('rocky')
  const row = [...group.sources.values()][0]
  assert.deepEqual(estimate(group, row), { samples: 2, hits: 1, entities: 2, worlds: 2, confidence: 2/12, probability: 1.5/12 })
  assert.equal(reopened.bind(undefined).stats.size, 0)
  assert.equal(reopened.bind('world').cells.size, 0)
  await reopened.close()
  assert.equal((await openAtlas(path, { ...manifest, scriptsSha256: 'new' })).bind('one').cells.size, 0)
  const file = join(path, (await readdir(path))[0])
  await writeFile(file, 'broken')
  const bad = await openAtlas(path, manifest)
  bad.bind('one').observe(seen)
  await bad.close()
  assert.equal(await readFile(file, 'utf8'), 'broken')
})

const edge = x => ({ id: 'f:' + (20 + x) + ':20', x, z: 0, distance: Math.abs(x) * 4, unknownNeighbors: 2 })
function choices(survey, extra = {}, patch = {}) {
  const map = { ...here, seen: 100, survey: {}, tiles: [], frontiers: [edge(-6), edge(6)], ...patch }
  return exploration(createWorld(survey, knowledge), game(map, extra), scope, [{ item: 'flint' }])
}
function feed(survey, x, kind, source) {
  const cell = { x, z: 20 }
  const resources = source ? [{ ...source, ...cell, terrain: kind, id: String(x + 500) }] : []
  survey.observe(game({ ...cell, tiles: [tile(0, kind)], survey: { resources, count: resources.length,
    covered: [cell], complete: true } }))
}
test('terrain probability affects ranking only when the source is usable, and hazard can override it', async () => {
  const db = await openAtlas()
  const prior = db.bind('training')
  for (let i = 0; i < 50; i++) {
    feed(prior, i, 'rocky', rock)
    feed(prior, i + 50, 'grass')
  }
  const survey = db.bind('play')
  feed(survey, 14, 'grass')
  feed(survey, 26, 'rocky')
  const held = { equipment: { hands: 'pickaxe' }, handActions: { MINE: true } }
  const bare = choices(survey)
  assert.ok(bare.candidates.every(c => c.weights.terrain === 0))
  const ready = choices(survey, held)
  assert.equal(ready.chosen.x, 26)
  assert.equal(ready.chosen.estimate.hits, 50)
  assert.equal(ready.watch.at(-1).count, 20)
  survey.cells.get('26:20').dangerDay = 1
  assert.equal(choices(survey, held).chosen.x, 14)
  assert.equal(choices(survey, { ...held, day: 4 }).chosen.x, 26)
})

test('same-world leads, road cost, failed targets and short prefixes guide recovery', async () => {
  const survey = (await openAtlas()).bind('play')
  feed(survey, 27, 'grass', flint)
  const options = choices(survey)
  assert.equal(options.chosen.lead.item, 'flint')
  assert.ok(options.chosen.weights.memory > 0)
  const partial = { ...edge(2), recovery: 'partial', roadSteps: 2 }
  const option = choices(survey, { walkRemaining: 9 }, { frontiers: [edge(-6), partial] })
  assert.equal(option.chosen.recovery, 'partial')
  assert.equal(option.watch.at(-1).count, 12)
  assert.ok(option.chosen.weights.road > 0)
  const w = createWorld(survey, knowledge)
  w.attempted.add(partial.id)
  const sample = game({ ...here, survey: {}, frontiers: [partial, { ...edge(-3), recovery: 'return' }] })
  assert.equal(exploration(w, sample, scope, [{ item: 'flint' }]).chosen.recovery, 'return')
  assert.equal(exploration(w, sample, { ...scope, explore: false }, [{ item: 'flint' }]), undefined)
})

test('adaptive budgets are opt-in, still capped, and never prevent an already reachable craft', () => {
  assert.ok(autonomousStart(check, scope))
  for (const invalid of [{ radius: 192 }, { walkBudget: 384 }, { explore: false }, { adaptive: 'true' }]) {
    assert.equal(autonomousStart(check, { ...scope, ...invalid }), undefined)
  }
  const initial = game(view(), { walkRemaining: 0, explorationBudget: { allocated: 384, remaining: 0 },
    recipes: { axe: { known: true, kind: 'craft', materials: false, ingredients: { flint: 1 } } } })
  const agent = createAgent({ initial, scope, check, knowledge })
  assert.equal(agent.next(initial).code, 'walk_limit')
  const ready = { ...initial, recipes: { axe: { ...initial.recipes.axe, materials: true, space: true } } }
  assert.ok(agent.next(ready).generate)
  assert.equal(agent.evidence().batchLimit, 64)
  for (let i = 0; i < 64; i++) agent.countDispatch()
  assert.equal(agent.next(initial).code, 'batch_budget')
})

test('only receipts enter the survey, while raw survey IDs stay out of model action inputs', async t => {
  const atlas = await openAtlas()
  const events = []
  let prompt
  const token = 'test-bridge-atlas-data'
  const server = await startBridge({ port: 0, token, atlas, record: e => events.push(e),
    async decide(input) { prompt = input; return { status: 'reply', message: 'ok' } } })
  t.after(() => server.close())
  const body = { type: 'start', mode: 'auto', command: '看一下', character: {}, token, version: 2, sessionId: 'wx',
    worldId: 'abc', commandId: 'test', observation: game(view([rock])) }
  const post = async data => fetch('http://127.0.0.1:' + server.port + '/command', { method: 'POST', body: JSON.stringify(data) })
  assert.equal((await post(body)).status, 200)
  assert.equal(prompt.game.exploredMap.survey, undefined)
  assert.equal(events.find(e => e.type === 'request').input.game.exploredMap.survey.count, 1)
  assert.equal(atlas.bind('abc').cells.get('21:20').resources.length, 1)
  assert.equal((await post({ ...body, type: 'result', planId: 'invalid', outcome: 'done', observation: game(view()) })).status, 409)
  assert.equal(atlas.bind('abc').cells.get('21:20').resources.length, 1)
})
