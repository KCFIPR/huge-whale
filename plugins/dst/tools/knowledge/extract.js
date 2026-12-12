import lua from 'luaparse'
import { unzipSync } from 'fflate'

// Parse literals only. No Lua VM, require(), function calls or dynamic table evaluation.
const key = field => field.key?.name ?? field.key?.value
const field = (node, name) => node?.fields?.find(entry => key(entry) === name)?.value
const member = node => node?.type === 'Identifier' ? node.name
  : node?.type === 'MemberExpression' ? member(node.base) + '.' + node.identifier.name : ''
const location = (file, node) => file.path + ':' + node.loc.start.line

function literal(node, constants = new Map()) {
  if (!node) return
  if (['StringLiteral', 'BooleanLiteral', 'NumericLiteral'].includes(node.type)) return node.value
  if (node.type === 'Identifier') return constants.get(node.name)
  if (node.type === 'UnaryExpression' && node.operator === '-') {
    const value = literal(node.argument, constants)
    if (typeof value === 'number') return -value
  }
  if (node.type === 'BinaryExpression') {
    const a = literal(node.left, constants)
    const b = literal(node.right, constants)
    if (typeof a !== 'number' || typeof b !== 'number') return
    if (node.operator === '*') return a * b
    if (node.operator === '/' && b !== 0) return a / b
    if (node.operator === '+') return a + b
    if (node.operator === '-') return a - b
  }
  if (node.type === 'TableConstructorExpression' && node.fields.every(f => f.type === 'TableValue')) {
    const values = node.fields.map(f => literal(f.value, constants))
    if (!values.includes(undefined)) return values
  }
}

function parse(path, bytes) {
  if (!bytes) throw new Error('Missing ' + path)
  const calls = [], tables = [], fields = [], locals = new Map()
  const ast = lua.parse(Buffer.from(bytes).toString('latin1'), {
    luaVersion: '5.1', encodingMode: 'pseudo-latin1', locations: true, comments: false,
    onCreateNode(node) {
      if (node.type === 'CallExpression') calls.push(node)
      if (node.type === 'TableConstructorExpression') tables.push(node)
      if (node.type === 'TableKeyString') fields.push(node)
      if (node.type === 'LocalStatement' && node.variables.length === 1) {
        locals.set(node.variables[0].name, node.init[0])
      }
    },
  })
  return { path, calls, tables, fields, locals, body: ast.body }
}

function scrapbook(file, coverage) {
  const entries = file.body.find(node => node.type === 'ReturnStatement')?.arguments[0]?.fields
  if (!entries?.length) throw new Error('Unknown scrapbook format')
  const keep = new Set(['name', 'prefab', 'type', 'subcat', 'workable', 'pickable', 'toolactions',
    'finiteuses', 'stacksize', 'healthvalue', 'hungervalue', 'sanityvalue', 'foodtype',
    'fueltype', 'fuelvalue', 'fueledmax', 'burnable'])
  const entities = []
  for (const entry of entries) {
    const source = location(file, entry)
    const entity = { id: key(entry), source }
    for (const prop of entry.value.fields ?? []) {
      const name = key(prop)
      if (!keep.has(name)) continue
      const value = literal(prop.value)
      if (value === undefined) coverage.unresolved.push({ source, field: name })
      else entity[name] = value
    }
    if (entity.id && entity.prefab) entities.push(entity)
    else coverage.unresolved.push({ source, id: entity.id, reason: 'missing_prefab_or_id' })
  }
  coverage.scrapbook = { total: entries.length, parsed: entities.length }
  return entities
}

function crafting(file, coverage) {
  const recipes = [], seen = new Set()
  const calls = file.calls.filter(call => ['Recipe', 'Recipe2'].includes(member(call.base)))
  for (const call of calls) {
    const source = location(file, call)
    const args = call.arguments
    const id = literal(args[0])
    const legacy = member(call.base) === 'Recipe'
    const tech = member(args[legacy ? 3 : 2])
    const config = legacy ? undefined : args[3]
    const ingredients = Object.create(null)
    let reason
    if (!id || typeof id !== 'string') reason = 'dynamic_id'
    else if (seen.has(id)) reason = 'alternative_definition'
    else if (!tech.startsWith('TECH.')) reason = 'dynamic_tech'
    else if (!args[1]?.fields || (config && !config.fields && config.type !== 'NilLiteral')) reason = 'dynamic_recipe'
    if (!reason) for (const { value } of args[1].fields) {
      const item = literal(value.arguments?.[0])
      const amount = literal(value.arguments?.[1])
      if (member(value.base) !== 'Ingredient' || typeof item !== 'string' || !Number.isFinite(amount) || amount <= 0) {
        reason = 'dynamic_or_special_ingredient'
        break
      }
      ingredients[item] = (ingredients[item] ?? 0) + amount
    }
    const options = {}
    for (const name of ['product', 'numtogive', 'builder_tag', 'builder_skill', 'placer', 'nounlock']) {
      const value = field(config, name)
      if (!value || value.type === 'NilLiteral') continue
      options[name] = literal(value)
      if (options[name] === undefined) reason ??= 'dynamic_' + name
    }
    if (reason) coverage.unresolved.push({ source, id, reason })
    else {
      seen.add(id)
      recipes.push({ id, ingredients, tech, ...options, source })
    }
  }
  coverage.recipes = { total: calls.length, parsed: recipes.length }
  return recipes
}

function harvest(read, entities, coverage) {
  const resources = []
  const trees = read('prefabs/evergreens')
  const stages = trees.tables.find(table => member(field(table.fields[0]?.value, 'fn')) === 'SetShort')
  for (const table of trees.tables) {
    const prefab = literal(field(table, 'prefab_name'))
    if (!prefab) continue
    for (const size of ['short', 'normal', 'tall']) {
      const node = field(table, size + '_loot')
      const loot = literal(node)
      const stage = (stages?.fields.findIndex(entry => member(field(entry.value, 'fn')).toLowerCase() === 'set' + size) ?? -1) + 1
      if (!stage || !Array.isArray(loot)) {
        coverage.unresolved.push({ prefab, size, source: location(trees, table), reason: 'unknown_growth_stage_or_loot' })
        continue
      }
      for (const item of new Set(loot)) resources.push({ prefab, item, action: 'chop', stage,
        count: loot.filter(value => value === item).length, delivery: 'ground', source: location(trees, node) })
    }
  }
  const rocks = read('prefabs/rocks')
  const used = new Set(rocks.calls.filter(c => member(c.base).endsWith('.lootdropper.SetChanceLootTable'))
    .map(c => literal(c.arguments[0])))
  for (const call of rocks.calls.filter(c => member(c.base) === 'SetSharedLootTable')) {
    const prefab = literal(call.arguments[0])
    const entries = literal(call.arguments[1])
    const source = location(rocks, call)
    if (!used.has(prefab) || !Array.isArray(entries) || prefab.startsWith('rock_petrified_tree')) {
      coverage.unresolved.push({ prefab, source, reason: 'conditional_or_unmapped_rock' })
      continue
    }
    for (const item of new Set(entries.map(pair => pair[0]))) {
      const chances = entries.filter(pair => pair[0] === item).map(pair => pair[1])
      resources.push({ prefab, item, action: 'mine', delivery: 'ground', source,
        count: chances.filter(c => c === 1).length, chances: chances.filter(c => c < 1) })
    }
  }
  // Source-specific bindings for prefabs sharing a factory. Never treat scrapbook deps as drops.
  const plants = { sapling: { twigs: ['sapling'] }, grass: { cutgrass: ['grass'] },
    carrot: { carrot: ['carrot_planted'] }, berrybush: { berries: ['berrybush', 'berrybush2'], berries_juicy: ['berrybush_juicy'] } }
  for (const [name, mapping] of Object.entries(plants)) {
    const file = read('prefabs/' + name)
    for (const call of file.calls.filter(c => member(c.base).endsWith('.pickable.SetUp'))) {
      const item = literal(call.arguments[0])
      const count = call.arguments[2] ? literal(call.arguments[2]) : 1
      const source = location(file, call)
      if (!mapping[item] || !count) coverage.unresolved.push({ item, source, reason: 'dynamic_plant' })
      else for (const prefab of mapping[item]) resources.push({ prefab, item, action: 'pick', count, source,
        delivery: item === 'berries_juicy' ? 'ground' : 'inventory' })
    }
  }
  const mushrooms = read('prefabs/mushrooms')
  for (const table of mushrooms.tables) {
    const item = literal(field(table, 'pickloot'))
    const prefab = literal(field(table, 'name'))
    if (item && prefab) resources.push({ prefab, item, action: 'pick', count: 1, delivery: 'inventory',
      source: location(mushrooms, field(table, 'pickloot')) })
  }
  for (const entity of entities) {
    if (['item', 'food'].includes(entity.type) && entity.stacksize && entity.id === entity.prefab) {
      resources.push({ prefab: entity.prefab, item: entity.prefab, action: 'pickup', delivery: 'inventory',
        condition: 'visible_pickup_only', source: entity.source, inferred: true })
    }
  }
  coverage.resources = {}
  for (const row of resources) coverage.resources[row.action] = (coverage.resources[row.action] ?? 0) + 1
  coverage.unmappedHarvest = []
  for (const e of entities) {
    const actions = e.pickable ? ['pick'] : []
    if (['CHOP', 'MINE', 'DIG'].includes(e.workable)) actions.push(e.workable.toLowerCase())
    for (const action of actions) {
      if (!resources.some(r => r.action === action && [e.name, e.prefab].includes(r.prefab))) {
        coverage.unmappedHarvest.push({ id: e.id, action, source: e.source })
      }
    }
  }
  return resources
}

function survival(read, coverage) {
  const tuning = read('tuning')
  const constants = new Map()
  for (const [name, node] of tuning.locals) {
    const value = literal(node, constants)
    if (Number.isFinite(value)) constants.set(name, value)
  }
  const mechanics = []
  // Curated explanations are version-checked against the relevant calls and constants.
  function rule(id, summary, script, calls, names, extra) {
    const file = read(script)
    const sources = [], values = {}
    for (const suffix of calls) {
      const call = file.calls.find(c => member(c.base) === suffix || member(c.base).endsWith('.' + suffix))
      if (call) sources.push(location(file, call))
    }
    for (const name of names) {
      const entry = tuning.fields.find(f => key(f) === name)
      const value = literal(entry?.value, constants)
      if (Number.isFinite(value)) {
        values[name] = value
        sources.push(location(tuning, entry))
      }
    }
    if (extra) {
      const node = file.locals.get(extra)
      const value = literal(node)
      if (value) {
        values[extra] = value
        sources.push(location(file, node))
      }
    }
    if (sources.length !== calls.length + names.length + Number(!!extra)) {
      coverage.unresolved.push({ id, source: file.path, reason: 'mechanic_anchor_missing' })
    } else mechanics.push({ id, summary, values, sources, curated: true })
  }
  rule('clock', '依次经历白天、黄昏、夜晚。各段长度可变，以世界时钟为准。', 'components/clock', [], ['TOTAL_DAY_TIME'], 'PHASE_NAMES')
  rule('darkness', '无照明且不能夜视时有黑暗伤害风险，注意当前光照和角色能力。', 'components/grue', ['IsInLight', 'CanEntitySeeInDark'], [])
  rule('hunger', '饥饿随时间消耗，耗尽可能扣血。基础速率以威尔逊为例，角色和状态会改变速率。', 'components/hunger',
    ['health.DoDelta', 'burnratemodifiers.Get'], ['WILSON_HUNGER_RATE'])
  rule('lighting', '火把需装备并有燃料才能照明，持有不等于已经点亮。', 'prefabs/torch',
    ['AttachLightTo', 'fueled.InitializeFuelLevel'], ['TORCH_FUEL'])
  return mechanics
}

export function extract(archive) {
  const files = unzipSync(archive, { filter: ({ name }) =>
    /^scripts\/(tuning|recipes|screens\/redux\/scrapbookdata|components\/(clock|grue|hunger)|prefabs\/(torch|evergreens|rocks|sapling|grass|berrybush|mushrooms|carrot))\.lua$/.test(name) })
  const read = name => {
    const path = 'scripts/' + name + '.lua'
    return parse(path, files[path])
  }
  const coverage = { unresolved: [] }
  const entities = scrapbook(read('screens/redux/scrapbookdata'), coverage)
  const recipes = crafting(read('recipes'), coverage)
  const resources = harvest(read, entities, coverage)
  const mechanics = survival(read, coverage)
  return { entities, recipes, resources, mechanics, coverage }
}
