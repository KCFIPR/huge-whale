import { estimate } from './atlas.js'

const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
const round = n => Math.round(n * 1000) / 1000
const direct = action => action === 'pick' || action === 'pickup'

// A nearby boulder has no immediate value for flint without a usable pickaxe.
// No predicted source grants an action or spends material on an unverified tool.
function matcher(items, scope, game, knowledge) {
  const work = new Map()
  if (scope.useTools && knowledge) {
    for (const item of items) {
      const observations = scope.trials ? knowledge.observations(game, item).filter(r => r.confidence !== 'disputed') : []
      for (const r of [...knowledge.getSources(item), ...observations]) {
        if (!['chop', 'mine'].includes(r.action) || !game.capabilities.includes(r.action)
          || !knowledge.getToolsFor(r.action, game).some(t => t.equipped || game.capabilities.includes('equip'))) continue
        work.set([r.action, r.prefab, r.stage].join(':'), item)
      }
    }
  }
  return source => {
    const action = source.action ?? source.kind
    if (direct(action)) return items.has(source.item) ? source.item : undefined
    return work.get([action, source.prefab, source.stage].join(':')) ?? work.get([action, source.prefab, ''].join(':'))
  }
}

export function rankRoutes(candidates, world, game, scope, items, knowledge) {
  const { cells, stats } = world.survey
  const here = game.exploredMap
  const match = matcher(new Set(items), scope, game, knowledge)
  const leads = [], hazards = [], terrainScores = new Map()
  for (const cell of cells.values()) {
    if (cell.dangerDay != null && game.day - cell.dangerDay < 2) hazards.push(cell)
    const age = Math.max(0, game.day - cell.lastSeenDay)
    if (!(age <= 4)) continue
    for (const r of cell.resources) {
      const item = match(r)
      if (item && distance(here, cell) > 3) leads.push({ x: cell.x, z: cell.z, item, prefab: r.prefab, age })
    }
  }
  for (const [terrain, group] of stats) {
    const sources = []
    for (const row of group.sources.values()) {
      const item = match(row)
      if (!item) continue
      const e = estimate(group, row)
      const value = e.probability * e.confidence * (direct(row.action) ? 1 : .6)
      sources.push({ terrain, item, prefab: row.prefab, action: row.action, ...e, value })
    }
    // Keep source types separate; overlapping sources do not sum to a probability.
    sources.sort((a, b) => b.value - a.value)
    terrainScores.set(terrain, sources[0] ?? { terrain, ...estimate(group), value: 0 })
  }
  for (const c of candidates) {
    delete c.lead
    const current = cells.get(c.x + ':' + c.z)
    c.terrain = current?.terrain ?? c.terrain
    let best = terrainScores.get(c.terrain)
    let known = 0, uncovered = 0
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      const cell = cells.get((c.x + dx) + ':' + (c.z + dz))
      if (!cell) continue
      known++
      if (!cell.sample) uncovered++
      const info = terrainScores.get(cell.terrain)
      if (info && info.value > (best?.value ?? 0)) best = info
    }
    let memory = 0
    for (const lead of leads) {
      const away = distance(c, lead)
      const gain = distance(here, lead) - away
      const value = Math.max(0, Math.min(1, gain / 4)) * 16 / (1 + away / 6 + lead.age)
      if (value > memory) { c.lead = lead; memory = value }
    }
    let risk = 0
    for (const p of hazards) {
      if (distance(c, p) <= 4) risk = 24
      else if (distance(c, p) <= 7) risk = Math.max(risk, 6)
    }
    const uncertainty = 1 - (best?.confidence ?? 0)
    c.estimate = best
    c.weights = { terrain: round(24 * (best?.value ?? 0)), memory: round(memory),
      discovery: round(2 * c.unknownNeighbors + 2 * uncovered / Math.max(known, 1) + uncertainty),
      road: round(Math.min(2, c.roadSteps * .3)), distance: -round(c.distance / 12),
      revisit: c.visited ? -5 : current?.visited ? -2 : 0, risk: -risk,
      recovery: c.recovery === 'return' ? -3 : 0 }
    c.score = round(Object.values(c.weights).reduce((n, v) => n + v, 0))
  }
  candidates.sort((a, b) => b.score - a.score || a.distance - b.distance || a.id.localeCompare(b.id))
}
