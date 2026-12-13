import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { createAgent } from '../agent.js'
import { createKnowledge, loadDefinitions } from '../knowledge/index.js'
import { openEvidence } from '../knowledge/evidence.js'

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'dst-knowledge-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

async function fixture(t) {
  const gameDir = await directory(t)
  const root = join(gameDir, 'knowledge')
  const files = {
    'screens/redux/scrapbookdata': 'return {hatchet={prefab="hatchet",toolactions={"CHOP"}},bad={name="bad"}}',
    recipes: 'error("never execute")\nRecipe2("lamp",{Ingredient("fiber",3)},TECH.ONE,{builder_tag="tester"})\nRecipe2(name(),{},TECH.NONE)',
    'prefabs/evergreens': 'local sizes={{fn=SetShort},{fn=SetNormal},{fn=SetTall}}\nlocal t={prefab_name="tree",short_loot={"fiber"},normal_loot={},tall_loot={"fiber","fiber"}}',
    'prefabs/rocks': 'SetSharedLootTable("stone",{{"chip",1},{"chip",0.4}})\nx.lootdropper:SetChanceLootTable("stone")',
    'prefabs/grass': 'plant.pickable:SetUp("cutgrass",1)',
    'components/clock': 'local PHASE_NAMES={"day","night"}',
    tuning: 'local unit=12\nlocal config={TOTAL_DAY_TIME=unit*5}',
  }
  for (const path of ['components/grue','components/hunger','prefabs/torch','prefabs/berrybush',
    'prefabs/sapling','prefabs/carrot','prefabs/mushrooms']) files[path] = ''
  const bytes = zipSync(Object.fromEntries(Object.entries(files).map(([id, s]) => ['scripts/' + id + '.lua', strToU8(s)])))
  await mkdir(join(gameDir, 'data/databundles'), { recursive: true })
  await writeFile(join(gameDir, 'data/databundles/scripts.zip'), bytes)
  await writeFile(join(gameDir, 'version.txt'), '101')
  return { gameDir, root }
}

test('statically extracts definitions, reports gaps and refreshes damaged or outdated caches', async t => {
  const options = await fixture(t)
  const { data, directory, rebuilt } = await loadDefinitions(options)
  assert.ok(rebuilt)
  const k = createKnowledge(data)
  assert.deepEqual(k.coverage.scrapbook, { total: 2, parsed: 1 })
  assert.deepEqual(k.coverage.recipes, { total: 2, parsed: 1 })
  assert.ok(k.coverage.unresolved.some(r => r.source === 'scripts/recipes.lua:3' && r.reason === 'dynamic_id'))
  assert.equal(k.getEntity('hatchet').prefab, 'hatchet')
  assert.equal(k.getToolsFor('chop')[0].prefab, 'hatchet')
  assert.equal(k.getRecipe('lamp').ingredients.fiber, 3)
  assert.equal(k.getRecipesUsing('fiber')[0].tech, 'TECH.ONE')
  assert.equal(k.getRecipe('lamp').builder_tag, 'tester')
  assert.deepEqual(k.getProducts('tree').map(r => [r.stage, r.count]), [[1, 1], [3, 2]])
  assert.deepEqual(k.getSources('chip')[0].chances, [0.4])
  assert.equal(k.getSources('chip')[0].count, 1)
  assert.equal(k.getSources('cutgrass')[0].prefab, 'grass')
  assert.equal(k.getMechanic('clock').values.TOTAL_DAY_TIME, 60)
  assert.equal(k.getMechanic('lighting'), undefined)
  assert.equal((await loadDefinitions(options)).rebuilt, false)
  await writeFile(join(directory, 'recipes.json'), '[]')
  assert.equal((await loadDefinitions(options)).rebuilt, true)
  await writeFile(join(options.gameDir, 'version.txt'), '102')
  const next = await loadDefinitions(options)
  assert.notEqual(next.directory, directory)
  assert.equal(next.data.manifest.build, '102')
})

const archive = {
  manifest: { build: '101', scriptsSha256: 'test' },
  entities: [{ id: 'axe', prefab: 'axe', toolactions: ['CHOP'], source: 'tools:1' }],
  recipes: [{ id: 'torch', ingredients: { twigs: 2, cutgrass: 2 }, source: 'recipes:1' }],
  resources: [1, 2, 3].map(stage => ({ prefab: 'twiggytree', item: 'twigs', stage,
    count: stage === 3 ? 2 : 1, action: 'chop', delivery: 'ground', source: 'tree:' + stage })),
}
const tree = { kind: 'chop', prefab: 'twiggytree', item: 'twiggytree', distance: 0.8, id: '12' }
const game = { actor: 'wx78', day: 1, phase: 'day', sampledAt: 10, inventory: { cutgrass: 2, axe: 1 },
  equipment: { hands: 'axe' }, capabilities: ['gather', 'craft'], targets: [tree],
  recipes: { torch: { kind: 'craft', known: true, ingredients: { cutgrass: 2, twigs: 2 }, materials: false } } }
const options = { check: { kind: 'inventory_at_least', item: 'torch', count: 1 },
  scope: { explore: true, walkBudget: 96 }, initial: game, knowledge: createKnowledge(archive) }

test('a visible twiggy tree explains a blocked route without granting chop or inventing a yield', () => {
  const next = createAgent(options).next(game)
  assert.equal(next.code, 'no_resource_route')
  assert.match(next.message, /枝条树.*未授权砍伐.*树枝 ×2/)
  const [twigs] = next.diagnostics.knowledge.materials
  assert.equal(twigs.missing, 2)
  const [candidate] = twigs.candidates
  assert.equal(candidate.authorized, false)
  assert.equal(candidate.equippedTool, 'axe')
  assert.equal(candidate.requires, 'CHOP')
  assert.equal(candidate.count, undefined)
  assert.equal(candidate.stage, 'unknown')
  assert.equal(candidate.delivery, 'ground')
  const live = { ...game, handActions: { CHOP: false }, targets: [{ ...tree, stage: 3 }], capabilities: ['chop'] }
  const [tall] = options.knowledge.getSources('twigs', live)
  assert.equal(tall.authorized, true)
  assert.equal(tall.count, 2)
  assert.equal(tall.equippedTool, undefined)
  assert.deepEqual(options.knowledge.getSources('twigs', { ...live, targets: [{ ...tree, stage: 4 }] }), [])
  assert.deepEqual(options.knowledge.getSources('twigs', { ...live, targets: [{ ...tree, kind: 'dig' }] }), [])
})

test('live recipe and pick products override defaults and reach skill generation without target IDs', () => {
  const live = { ...game, recipes: { torch: { ...game.recipes.torch, ingredients: { twigs: 1 } } },
    targets: [{ prefab: 'customplant', id: 'secret', kind: 'pick', item: 'twigs' }, tree] }
  const next = createAgent({ ...options, initial: live }).next(live)
  assert.ok(next.generate)
  assert.equal(next.input.deficits[0].item, 'twigs')
  const facts = next.input.knowledge
  assert.equal(facts.recipe.ingredients.twigs, 1)
  assert.equal(facts.materials[0].candidates[0].prefab, 'customplant')
  assert.doesNotMatch(JSON.stringify(facts), /secret/)
  const limited = createKnowledge(archive, { mode: 'player_visible' })
  assert.equal(limited.getRecipe('torch'), undefined)
  assert.equal(limited.getRecipe('torch', { recipes: { torch: { known: false } } }), undefined)
  assert.equal(limited.context(live, { command: '做火把' }).materials[0].candidates.length, 1)
  assert.equal(createKnowledge().context(live, { item: 'torch' }).mode, 'snapshot_only')
})

test('verified gather evidence survives reopening within build and actor, ignores failures and protects bad files', async t => {
  const dir = await directory(t)
  const store = await openEvidence(dir, archive.manifest)
  const effect = { kind: 'gather', verified: true, action: 'pick', prefab: 'sapling', item: 'twigs', before: 0, after: 1 }
  const receipt = { planId: 'p', outcome: 'done', effects: [effect], observation: { actor: game.actor, inventory: { twigs: 1 } } }
  store.observe(game, { ...receipt, outcome: 'failed' })
  store.observe(game, { ...receipt, observation: game })
  store.observe(game, receipt)
  await store.close()
  const loaded = await openEvidence(dir, archive.manifest)
  const args = ['sapling', 'pick', 'twigs']
  assert.equal(loaded.lookup(game.actor, ...args).confirmed, 1)
  assert.equal(loaded.lookup('wilson', ...args), undefined)
  assert.equal((await openEvidence(dir, { ...archive.manifest, build: '102' })).lookup(game.actor, ...args), undefined)
  const path = join(dir, 'learned-knowledge.json')
  await writeFile(path, 'broken')
  assert.equal(await openEvidence(dir, archive.manifest), undefined)
  assert.equal(await readFile(path, 'utf8'), 'broken')
})

test('work evidence needs matched completed work and attributable drops, scoped to stage, actor and season', async t => {
  const store = await openEvidence(await directory(t), archive.manifest)
  const before = { ...game, season: 'autumn', targets: [{ ...tree, stage: 3 }] }
  const step = { kind: 'chop', target: tree.id, material: 'twigs', trial: true }
  const effect = { kind: 'chop', target: tree.id, prefab: tree.prefab, verified: true, finished: true,
    workBefore: 15, workAfter: 0, nearbyDrops: { twigs: 3, log: 1 }, sourceDrops: { twigs: 2 }, allDropsSeen: true }
  const result = { planId: 'first', outcome: 'done', effects: [effect], observation: before }
  const learn = (fields, change) => store.observe(before, { ...result, ...fields, effects: [{ ...effect, ...change }] }, [step])
  assert.equal(store.observe(before, result, [{ ...step, target: 'other' }]), undefined)
  for (const fields of [{ outcome: 'failed' }, { observation: { ...before, season: 'winter' } },
    { observation: { ...before, actor: 'wilson' } }]) assert.equal(learn(fields), undefined)
  for (const change of [{ verified: false }, { finished: false }, { workAfter: 1 }, { prefab: 'another' },
    { sourceDrops: undefined }, { sourceDrops: { twigs: 4 } }, { nearbyDrops: {} }]) assert.equal(learn({}, change), undefined)
  const partial = learn({ planId: 'partial' }, { sourceDrops: { log: 1 }, allDropsSeen: false })
  assert.equal(partial[0].item, 'log')
  assert.deepEqual(store.sources(before, 'twigs'), [])
  assert.equal(learn({})[0].quantity, 2)
  assert.equal(learn({}), undefined)
  assert.equal(store.lookup(game.actor, tree.prefab, 'chop', 'twigs', 3, 'autumn').confirmed, 1)
  assert.equal(store.lookup(game.actor, tree.prefab, 'chop', 'twigs', 1, 'autumn'), undefined)
  assert.deepEqual(store.sources({ ...before, season: 'winter' }, 'twigs'), [])
  assert.deepEqual(store.sources({ ...before, actor: 'wilson' }, 'twigs'), [])
  await store.close()
})
