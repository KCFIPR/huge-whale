import { isPrefab } from './decision.js'
import { rankRoutes } from './routing.js'

const list = value => Array.isArray(value) ? value : []
const quantity = value => Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
const cellKey = (x, z) => `${x}:${z}`
const hasPosition = point => Number.isInteger(point?.x) && Number.isInteger(point?.z)
const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0

export function createWorld(survey, knowledge) {
  return { survey, knowledge, tiles: new Map(), visited: new Set(), resources: new Map(), sightings: new Set(),
    attempted: new Set(), seen: 0, revealed: 0, bestMissing: Infinity }
}

export function knownRecipe(game, item) {
  const recipe = Object.hasOwn(game.recipes ?? {}, item) ? game.recipes[item] : undefined
  return recipe?.kind === 'craft' && recipe.known === true ? recipe : undefined
}

export function materialDeficits(game, recipe) {
  const visible = list(game.targets).filter(target => target?.kind === 'pick' || target?.kind === 'pickup')
  return Object.entries(recipe?.ingredients ?? {}).sort(([a], [b]) => compareId(a, b)).flatMap(([item, needed]) => {
    if (!isPrefab(item) || !Number.isInteger(needed) || needed < 1) return []
    const have = quantity((recipe.available ?? game.inventory)?.[item])
    if (have >= needed) return []
    const carried = quantity(game.inventory?.[item])
    const available = quantity(game.resourceCounts?.[item] ?? visible.filter(target => target.item === item).length)
    const missing = needed - have
    return [{ item, needed, have, missing, available, targetTotal: carried + Math.min(missing, available) }]
  })
}

export function observeWorld(world, game, deficits, result, step) {
  const map = game.exploredMap
  const visited = world.visited.size
  const tiles = world.tiles.size
  if (hasPosition(map)) {
    world.visited.add(cellKey(map.x, map.z))
    for (const tile of list(map.tiles)) {
      if (hasPosition(tile)) world.tiles.set(cellKey(map.x + tile.x, map.z + tile.z), tile.kind)
    }
    for (const tile of list(map.trail)) {
      if (hasPosition(tile)) world.visited.add(cellKey(map.x + tile.x, map.z + tile.z))
    }
  }
  const seen = Number.isFinite(map?.seen) ? map.seen : world.seen
  const revealed = result ? Math.max(0, seen - world.seen) : 0
  world.revealed += revealed
  world.seen = Math.max(world.seen, seen)
  const missingItems = new Set(deficits.map(deficit => deficit.item))
  let found = false
  for (const target of list(game.targets)) {
    if (!['pick', 'pickup'].includes(target?.kind) || !isPrefab(target.item) || !isPrefab(target.prefab)) continue
    const sources = world.resources.get(target.item) ?? new Map()
    sources.set(target.prefab, { x: target.tileX, z: target.tileZ, at: game.sampledAt })
    world.resources.set(target.item, sources)
    if (!missingItems.has(target.item) || typeof target.id !== 'string' || world.sightings.has(target.id)) continue
    world.sightings.add(target.id)
    found = true
  }
  if (step?.kind === 'walk_to' && result.code !== 'stale_observation') {
    // Early watcher stops allow continuing toward this edge after observing new ground.
    if (result.outcome !== 'done' || !['entity_seen', 'new_tiles'].includes(result.event?.kind)) {
      world.attempted.add(step.target)
    }
  }
  const missing = deficits.reduce((sum, entry) => sum + entry.missing, 0)
  const stocked = missing < world.bestMissing
  world.bestMissing = Math.min(world.bestMissing, missing)
  return { newCells: world.tiles.size - tiles, visited: world.visited.size - visited, revealed, found, stocked }
}

export function exploration(world, game, scope, deficits) {
  const map = game.exploredMap
  const remaining = Math.min(scope.adaptive ? 384 : scope.walkBudget, game.walkRemaining ?? 0)
  if (!scope.explore || !hasPosition(map) || !list(game.capabilities).includes('walk_to') || remaining < 1) return undefined
  const sources = deficits.flatMap(({ item }) => [...(world.resources.get(item)?.values() ?? [])]).filter(hasPosition)
  const candidates = [...list(map.frontiers), ...list(map.waypoints)].flatMap(target => {
    if (!hasPosition(target) || typeof target.id !== 'string' || !/^[fr]:-?\d{1,6}:-?\d{1,6}$/.test(target.id)
      || world.attempted.has(target.id) || !Number.isFinite(target.distance)
      || target.distance <= 0 || target.distance > remaining) return []
    const x = map.x + target.x
    const z = map.z + target.z
    const resourceDistance = sources.length ? Math.min(...sources.map(source => Math.abs(source.x - x) + Math.abs(source.z - z))) : null
    return [{ id: target.id, x, z, visited: world.visited.has(cellKey(x, z)), terrain: target.terrain,
      recovery: target.recovery, roadSteps: quantity(target.roadSteps),
      unknownNeighbors: quantity(target.unknownNeighbors), distance: target.distance, resourceDistance }]
  })
  if (world.survey && map.survey) rankRoutes(candidates, world, game, scope, deficits.map(d => d.item), world.knowledge)
  else candidates.sort((a, b) => Number(a.visited) - Number(b.visited) || b.unknownNeighbors - a.unknownNeighbors
    || (a.resourceDistance ?? 0) - (b.resourceDistance ?? 0) || a.distance - b.distance || compareId(a.id, b.id))
  const [chosen] = candidates
  if (!chosen) return undefined
  const nearby = new Set(list(game.targets).map(target => target?.prefab))
  const prefabs = [...new Set(deficits.flatMap(({ item }) => [...(world.resources.get(item)?.keys() ?? [])]))]
    .filter(prefab => !nearby.has(prefab)).slice(0, 3)
  const watch = prefabs.map(prefab => ({ kind: 'entity_seen', prefab, radius: 12 }))
  const interval = scope.adaptive ? (chosen.recovery ? 12 : chosen.distance >= 24 ? 20 : 16) : 4
  if (Number.isFinite(map.seen)) watch.push({ kind: 'new_tiles', count: interval })
  return { chosen, candidates, watch, budget: game.explorationBudget,
    maxSeconds: Math.min(16, Math.max(4, Math.ceil(chosen.distance / 3) + 2)) }
}

export function skillState(game, item, scope, world, met) {
  const recipe = knownRecipe(game, item)
  const deficits = materialDeficits(game, recipe)
  const actions = list(game.capabilities)
  const craft = recipe?.materials === true && actions.includes('craft') && (recipe.space ?? !game.inventoryFull)
  const gatherable = recipe?.materials === false && actions.includes('gather') ? deficits.filter(entry =>
    entry.available > 0 && entry.targetTotal <= 40 && (!game.inventoryFull || game.gatherSpace?.[entry.item] === true)) : []
  const visible = gatherable[0]
  const full = gatherable.find(entry => entry.available >= entry.missing)
  const explore = !visible && recipe?.materials === false && deficits.length
    && actions.includes('gather') && !game.inventoryFull ? exploration(world, game, scope, deficits) : undefined
  return { met, recipe, deficits, craft, visible, full, explore }
}
