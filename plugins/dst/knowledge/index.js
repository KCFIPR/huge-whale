import { isPrefab } from '../decision.js'
import { materialDeficits } from '../world.js'
export { loadDefinitions } from './cache.js'

function indexBy(rows, key) {
  const index = new Map()
  for (const row of rows) {
    const values = index.get(row[key]) ?? []
    values.push(row)
    index.set(row[key], values)
  }
  return index
}

const list = value => Array.isArray(value) ? value : []
const aliases = { torch: /火把|火炬/, axe: /斧/, pickaxe: /镐/, shovel: /铲/, campfire: /营火|篝火|生火|(?<!石头)火堆/,
  firepit: /石头火坑|石头火堆/, researchlab: /科学机器|一本/, backpack: /背包/, twigs: /树枝|枝条/,
  cutgrass: /草/, log: /木头|原木|砍树/, flint: /燧石/, rocks: /石头|石块/, berries: /浆果/, carrot: /胡萝卜/ }

export function createKnowledge(data = {}, { mode = 'full', evidence } = {}) {
  const visibleOnly = mode === 'player_visible'
  const { entities = [], resources = [], recipes = [], mechanics = [] } = visibleOnly ? {} : data
  const byEntity = new Map()
  for (const e of entities) {
    for (const k of [e.name, e.prefab, e.id]) if (k && (!byEntity.has(k) || k === e.id)) byEntity.set(k, e)
  }
  const byRecipe = new Map(recipes.map(r => [r.id, r]))
  const byItem = indexBy(resources, 'item')
  const byPrefab = indexBy(resources, 'prefab')
  const tools = entities.filter(e => list(e.toolactions).length)
  const getMechanic = id => mechanics.find(m => m.id === id)
  const observations = (game, item) => evidence?.sources?.(game, item) ?? []

  function getRecipe(id, game) {
    const base = byRecipe.get(id)
    if (!Object.hasOwn(game?.recipes ?? {}, id)) return base
    const live = game.recipes[id]
    if (!live || (visibleOnly && !live.known)) return
    return { id, tech: base?.tech, definition: base?.source, source: 'snapshot.recipes',
      known: live.known, kind: live.kind, materials: live.materials, space: live.space,
      ingredients: live.ingredients, available: live.available }
  }

  function getToolsFor(action, game) {
    const verb = action.toUpperCase()
    const held = game?.equipment?.hands
    const result = game?.tools ? Object.entries(game.tools)
      .filter(([id, actions]) => id !== held && isPrefab(id) && game.inventory?.[id] > 0 && actions?.[verb] === true)
      .map(([prefab]) => ({ prefab, source: 'snapshot.tools', equipped: false }))
      : tools.filter(e => e.toolactions.includes(verb) && (!game || game.inventory?.[e.prefab] > 0 || held === e.prefab))
      .filter(e => e.prefab !== held || !game?.handActions)
      .map(e => ({ prefab: e.prefab, source: e.source, equipped: e.prefab === held }))
    if (held && game.handActions?.[verb] === true) result.unshift({ prefab: held, source: 'snapshot.handActions', equipped: true })
    return result
  }

  // A static relation never makes a target visible. A live product overrides the plant binding.
  function getSources(item, game) {
    const definitions = byItem.get(item) ?? []
    if (!game) return definitions
    const rows = []
    const allowed = list(game.capabilities)
    for (const t of list(game.targets)) {
      if (!isPrefab(t?.prefab)) continue
      const direct = t.kind === 'pick' || t.kind === 'pickup'
      if (direct && t.item !== item) continue
      const matches = definitions.filter(r => r.prefab === t.prefab && r.action === t.kind
        && (r.stage === undefined || t.stage == null || r.stage === t.stage))
      if (!direct && !matches.length) continue
      const unknownStage = t.stage == null && matches.some(r => r.stage)
      const tool = !direct && getToolsFor(t.kind, game).find(e => e.equipped)
      const definition = matches[0]
      const authorized = allowed.includes(t.kind) || (direct && allowed.includes('gather'))
      const prior = evidence?.lookup(game.actor, t.prefab, t.kind, item, direct ? undefined : t.stage, direct ? undefined : game.season)
      rows.push({ target: t.id, prefab: t.prefab, action: t.kind, distance: t.distance, authorized,
        stage: unknownStage ? 'unknown' : t.stage, count: unknownStage ? undefined : definition?.count,
        chances: definition?.chances?.length ? definition.chances : undefined,
        delivery: direct ? t.delivery ?? definition?.delivery : definition.delivery,
        source: direct ? 'snapshot.targets' : matches.map(r => r.source),
        ...(direct ? { definition: definition?.source, prior } : {
          requires: t.kind.toUpperCase(), equippedTool: tool?.prefab, toolSource: tool?.source,
          workLeft: t.workLeft, prior,
        }) })
    }
    return rows.sort((a, b) => Number(b.authorized) - Number(a.authorized) || a.distance - b.distance)
  }

  function context(game, { item, command = '', deficits } = {}) {
    const words = command.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? []
    const mentioned = [...new Set([...words, ...Object.keys(aliases).filter(k => aliases[k].test(command))])]
    const goal = item ?? mentioned.find(id => byRecipe.has(id) || Object.hasOwn(game.recipes ?? {}, id))
    const recipe = goal && getRecipe(goal, game)
    const missing = deficits ?? materialDeficits(game, recipe)
    const wanted = new Set([...missing.map(d => d.item), ...mentioned.filter(k => byItem.has(k)
      || list(game.targets).some(t => t?.item === k))])
    if (/吃|食物|饥饿|饿了/.test(command)) for (const target of list(game.targets)) {
      if (byEntity.get(target?.item)?.type === 'food') wanted.add(target.item)
    }
    const materials = [...wanted].filter(isPrefab).slice(0, 4).map(id => {
      const candidates = getSources(id, game).slice(0, 3).map(({ target, ...facts }) => facts)
      const possible = []
      for (const r of getSources(id)) {
        if (r.action === 'pickup' || possible.some(p => p.prefab === r.prefab) || candidates.some(c => c.prefab === r.prefab)) continue
        possible.push({ prefab: r.prefab, action: r.action, source: r.source })
        if (possible.length >= 3) break
      }
      const observed = observations(game, id).slice(0, 4)
      return { item: id, missing: missing.find(d => d.item === id)?.missing, candidates, possible,
        ...(observed.length ? { observed } : {}) }
    })
    const rules = []
    if (goal === 'torch' || /天黑|夜|第一晚|天亮|黄昏|照明|光源|火把/.test(command) || game.phase === 'night') {
      rules.push('clock', 'darkness', 'lighting')
    }
    if (/吃|食物|饥饿|饿了/.test(command) || game.hunger < 0.25) rules.push('hunger')
    const toolActions = []
    for (const [action, pattern] of [['CHOP', /砍|伐木|斧/], ['MINE', /挖矿|采矿|镐/], ['DIG', /挖掘|铲/]]) {
      if (!pattern.test(command) && !materials.some(m => m.candidates.some(c => c.requires === action))) continue
      const available = getToolsFor(action, game)
      toolActions.push({ action, available: available.slice(0, 3),
        examples: available.length ? undefined : getToolsFor(action).slice(0, 2) })
    }
    const result = { mode: visibleOnly ? mode : data.manifest ? 'full' : 'snapshot_only',
      build: data.manifest?.build, actor: game.actor, sampledAt: game.sampledAt,
      recipe, materials, toolActions, mechanics: rules.map(getMechanic).filter(Boolean) }
    // Bound even modded recipes and unusually large snapshots. Never truncate JSON text.
    if (JSON.stringify(result).length > 4800) {
      result.mechanics = []
      for (const m of materials) { m.candidates = m.candidates.slice(0, 1); m.possible = [] }
      if (JSON.stringify(result).length > 4800) return { mode: result.mode, build: result.build, omitted: 'size' }
    }
    return result
  }

  return { build: data.manifest?.build, coverage: data.coverage, getEntity: id => byEntity.get(id),
    getRecipe, getSources, getToolsFor, getProducts: prefab => byPrefab.get(prefab) ?? [],
    getRecipesUsing: item => recipes.filter(r => Object.hasOwn(r.ingredients, item)), getMechanic, context,
    observations, canLearn: !!evidence?.sources, observe: evidence?.observe, close: evidence?.close }
}
