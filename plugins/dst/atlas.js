import { mkdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeAtomic } from './knowledge/cache.js'
import { isPrefab } from './decision.js'

const list = v => Array.isArray(v) ? v : []
const valid = p => Number.isInteger(p?.x) && Number.isInteger(p?.z) && Math.abs(p.x) < 1e6 && Math.abs(p.z) < 1e6
const key = p => p.x + ':' + p.z
const kinds = new Set(['pick', 'pickup', 'chop', 'mine', 'dig'])
const terrainOf = t => isPrefab(t.terrain) ? t.terrain : t.kind
const knownWorld = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && id !== 'world'

// Observation coordinates are absolute; the revealed tile window uses offsets.
// A truncated or inconsistent survey can give leads, never negative samples.
export function readSurvey(map) {
  const tiles = new Map(), covered = new Set(), resources = new Map()
  if (!valid(map)) return { tiles, covered, resources, complete: false }
  for (const tile of list(map.tiles)) {
    if (!valid(tile) || !isPrefab(tile.kind) || Math.max(Math.abs(tile.x), Math.abs(tile.z)) > 12) continue
    const point = { x: map.x + tile.x, z: map.z + tile.z, kind: tile.kind, terrain: terrainOf(tile) }
    tiles.set(key(point), point)
  }
  const s = map.survey
  for (const r of list(s?.resources)) {
    const tile = valid(r) && tiles.get(key(r))
    if (!tile || r.terrain !== tile.terrain || !kinds.has(r.kind) || !isPrefab(r.prefab) || !isPrefab(r.item)
      || typeof r.id !== 'string' || !/^\d{1,16}$/.test(r.id)) continue
    resources.set(r.id, { id: r.id, x: r.x, z: r.z, kind: r.kind, prefab: r.prefab, item: r.item,
      workDrop: r.workDrop === true || undefined, stage: Number.isInteger(r.stage) ? r.stage : undefined })
  }
  const complete = s?.complete === true && s.count === resources.size && list(s.resources).length === resources.size
  if (complete) for (const p of list(s.covered)) {
    const t = valid(p) && tiles.get(key(p))
    if (t && t.kind !== 'water' && t.kind !== 'blocked') covered.add(key(t))
  }
  return { tiles, covered, resources, complete }
}

function sampleKey(r) {
  return [r.kind, r.prefab, r.item, r.stage ?? ''].join(':')
}

// A sample is the first complete view of a world tile. Later visits update its
// live state, not the denominator. Rebuild the aggregate from these samples on load.
function addSample(stats, worldId, sample) {
  const group = stats.get(sample.terrain) ?? { tiles: 0, worlds: new Set(), sources: new Map() }
  group.tiles++
  group.worlds.add(worldId)
  for (const [source, amount] of Object.entries(sample.sources)) {
    const [action, prefab, item, stage] = source.split(':')
    const row = group.sources.get(source) ?? { action, prefab, item, stage: stage ? Number(stage) : undefined,
      positive: 0, entities: 0 }
    row.positive++
    row.entities += amount
    group.sources.set(source, row)
  }
  stats.set(sample.terrain, group)
}

export function estimate(group, row) {
  const n = group?.tiles ?? 0, hits = row?.positive ?? 0
  return { samples: n, hits, entities: row?.entities ?? 0, worlds: group?.worlds.size ?? 0,
    probability: (hits + 0.5) / (n + 10), confidence: n / (n + 10) }
}

export async function openAtlas(directory, manifest, log = () => {}) {
  const worlds = new Map(), stats = new Map()
  const version = manifest && createHash('sha256').update(manifest.build + ':' + manifest.scriptsSha256).digest('hex').slice(0, 16)
  const path = version && directory && join(directory, 'exploration-' + version + '.json')
  let writable = !!path, dirty = false, writes = Promise.resolve()
  if (path) try {
    const data = JSON.parse(await readFile(path, 'utf8'))
    if (data.schema !== 1 || data.version !== version || !Array.isArray(data.worlds)) throw new Error('Invalid exploration store')
    for (const [id, cells] of data.worlds) {
      if (!knownWorld(id) || !Array.isArray(cells)) throw new Error('Invalid world')
      const grid = new Map()
      for (const c of cells) {
        if (!valid(c) || !isPrefab(c.kind) || !isPrefab(c.terrain) || !Array.isArray(c.resources)
          || c.resources.some(r => !valid(r) || !kinds.has(r.kind) || !isPrefab(r.prefab) || !isPrefab(r.item))
          || grid.has(key(c))) throw new Error('Invalid tile')
        grid.set(key(c), c)
        if (c.sample) {
          if (!isPrefab(c.sample.terrain) || !c.sample.sources || Object.values(c.sample.sources)
            .some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error('Invalid terrain sample')
          addSample(stats, id, c.sample)
        }
      }
      worlds.set(id, grid)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      worlds.clear()
      stats.clear()
      writable = false
      log('read-exploration', error)
    }
  }
  function flush() {
    if (!dirty || !writable) return writes
    dirty = false
    writes = writes.then(async () => {
      await mkdir(directory, { recursive: true })
      const data = { schema: 1, version, worlds: [...worlds].map(([id, grid]) => [id, [...grid.values()]]) }
      await writeAtomic(path, JSON.stringify(data))
    }).catch(error => { dirty = true; log('write-exploration', error) })
    return writes
  }

  function bind(worldId) {
    const shared = knownWorld(worldId)
    const cells = shared && worlds.get(worldId) || new Map()
    const population = shared ? stats : new Map()
    const surveyed = new Set(), entities = new Set(), locations = new Map()
    const priorTiles = cells.size
    let incomplete = 0
    function hazard(game) {
      const p = game?.exploredMap
      const c = valid(p) && cells.get(key(p))
      if (c) { c.dangerDay = game.day; dirty ||= shared }
    }
    function observe(game, result) {
      const map = game.exploredMap
      if (!valid(map) || !map.survey) return
      const view = readSurvey(map)
      if (!view.complete) incomplete++
      if (shared) { worlds.set(worldId, cells); dirty = true }
      const seen = new Map(), updates = new Map()
      let newSamples = 0, removed = 0
      // GUIDs are only used within the current command. A server reload may
      // assign the same GUID to a different entity.
      function forget(id) {
        const at = locations.get(id)
        const cell = cells.get(at)
        if (!cell) return
        const old = cell.resources.find(r => r.id === id)
        if (old) {
          cell.resources = cell.resources.filter(r => r.id !== id)
          cell.depleted = { day: game.day, prefabs: [old.prefab] }
          removed++
        }
        locations.delete(id)
      }
      for (const effect of list(result?.effects)) {
        if (effect?.verified !== true) continue
        const id = effect.finished ? effect.target : effect.sourceId
        if (id && !view.resources.has(id)) forget(id)
      }
      for (const r of view.resources.values()) {
        if (locations.has(r.id) && locations.get(r.id) !== key(r)) forget(r.id)
        locations.set(r.id, key(r))
        entities.add(r.id)
        const group = seen.get(key(r)) ?? []
        group.push(r)
        seen.set(key(r), group)
      }
      for (const [id, tile] of view.tiles) {
        const cell = cells.get(id) ?? { resources: [] }
        Object.assign(cell, tile)
        cells.set(id, cell)
        const fresh = seen.get(id) ?? []
        if (view.covered.has(id)) {
          surveyed.add(id)
          if (!cell.sample) {
            const sources = {}
            for (const r of fresh) {
              if (r.workDrop) continue
              const k = sampleKey(r)
              sources[k] = (sources[k] ?? 0) + 1
            }
            cell.sample = { terrain: tile.terrain, sources }
            addSample(population, worldId, cell.sample)
            newSamples++
            updates.set(tile.terrain, (updates.get(tile.terrain) ?? 0) + 1)
          }
          const lost = cell.resources.filter(old => !fresh.some(r => sampleKey(r) === sampleKey(old)))
          if (lost.length) {
            removed += lost.length
            cell.depleted = { day: game.day, prefabs: [...new Set(lost.map(r => r.prefab))] }
          }
          cell.resources = fresh
          cell.checkedDay = game.day
        } else if (fresh.length) {
          // Do not erase unseen neighbours at the edge of the scan.
          cell.resources = [...cell.resources.filter(r => !view.resources.has(r.id)), ...fresh]
        }
        if (fresh.length) cell.lastSeenDay = game.day
      }
      for (const offset of [{ x: 0, z: 0 }, ...list(map.trail)]) {
        if (!valid(offset)) continue
        const cell = cells.get(key({ x: map.x + offset.x, z: map.z + offset.z }))
        if (cell) cell.visited = true
      }
      if (game.danger || result?.code === 'threat') hazard(game)
      return { complete: view.complete, reason: map.survey.reason, covered: view.covered.size,
        resources: view.resources.size, newSamples, removed, priorTiles, knownTiles: cells.size,
        terrain: [...updates].map(([terrain, added]) => {
          const group = population.get(terrain)
          const sources = [...group.sources.values()].sort((a, b) => b.positive - a.positive).slice(0, 8)
            .map(r => ({ action: r.action, prefab: r.prefab, item: r.item, stage: r.stage, ...estimate(group, r) }))
          return { terrain, added, samples: group.tiles, worlds: group.worlds.size, sources }
        }) }
    }
    return { cells, stats: population, observe, hazard,
      summary: () => ({ priorTiles, knownTiles: cells.size, covered: surveyed.size, resources: entities.size,
        incomplete, persistent: shared && writable }) }
  }
  return { bind, flush, close: flush }
}
