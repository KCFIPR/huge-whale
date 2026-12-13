import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isPrefab } from '../decision.js'
import { writeAtomic } from './cache.js'

const workActions = new Set(['chop', 'mine', 'dig'])
const list = value => Array.isArray(value) ? value : []

// Keep direct inventory observations separate from source-attributed ground drops.
export async function openEvidence(directory, manifest, log = () => {}) {
  if (!manifest) return
  const path = join(directory, 'learned-knowledge.json')
  const key = (actor, prefab, action, item, stage, season) => [actor, prefab, action, item, stage, season].join(':')
  const rows = new Map()
  const { build, scriptsSha256 } = manifest
  let writes = Promise.resolve()
  try {
    const old = JSON.parse(await readFile(path, 'utf8'))
    if (old.schema !== 1 || !Array.isArray(old.rows)) throw new Error('Unknown evidence format')
    if (old.build === build && old.scriptsSha256 === scriptsSha256) for (const row of old.rows) {
      if (![row.actor, row.prefab, row.item].every(isPrefab) || !Number.isSafeInteger(row.confirmed)
        || !Number.isSafeInteger(row.contradicted)) throw new Error('Invalid evidence row')
      rows.set(key(row.actor, row.prefab, row.action, row.item, row.stage, row.season), row)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      log('read-knowledge-evidence', error)
      return
    }
  }
  function summary(row) {
    return { confirmed: row.confirmed, contradicted: row.contradicted, lastSeen: row.lastSeen,
      confidence: row.streak === 0 ? 'disputed' : (row.streak ?? row.confirmed) >= 2 ? 'repeated' : 'observed' }
  }
  return {
    lookup(actor, prefab, action, item, stage, season) {
      const row = rows.get(key(actor, prefab, action, item, stage, season))
      if (row) return summary(row)
    },
    sources(game, item) {
      return [...rows.values()].filter(r => r.actor === game.actor && r.item === item
        && (!workActions.has(r.action) || r.season === game.season))
        .map(r => ({ prefab: r.prefab, action: r.action, item, stage: r.stage, ...summary(r) }))
    },
    observe(before, result, steps = []) {
      const actor = before.actor
      if (!isPrefab(actor) || actor !== result.observation.actor || result.outcome !== 'done') return
      const updates = []
      function record(prefab, action, item, stage, season, quantity, code) {
        const id = key(actor, prefab, action, item, stage, season)
        const row = rows.get(id) ?? { actor, prefab, action, item, stage, season, confirmed: 0, contradicted: 0 }
        if (row.source?.planId === result.planId) return
        if (quantity > 0) {
          row.streak = (row.streak ?? row.confirmed) + 1
          row.confirmed++
        } else {
          row.contradicted++
          row.streak = 0
        }
        row.lastSeen = new Date().toISOString()
        row.source = { planId: result.planId, sampledAt: result.observation.sampledAt, code, quantity }
        rows.set(id, row)
        updates.push({ prefab, action, item, stage, season, code, quantity, ...summary(row) })
      }
      for (const effect of result.effects) {
        if (effect?.verified !== true) continue
        if (workActions.has(effect.kind)) {
          const action = effect.kind
          const step = steps.find(s => s.kind === action && s.target === effect.target)
          const t = list(before.targets).find(t => t?.id === effect.target && t.kind === action && t.prefab === effect.prefab)
          if (!step || !t || !isPrefab(t.prefab) || effect.finished !== true || effect.workAfter !== 0 || !(effect.workBefore > 0)
            || before.season !== result.observation.season) continue
          const drops = Object.entries(effect.sourceDrops ?? {})
          const matched = drops.filter(([item, n]) =>
            isPrefab(item) && Number.isSafeInteger(n) && n > 0 && n <= effect.nearbyDrops?.[item])
          for (const [item, n] of matched) record(t.prefab, action, item, t.stage, before.season, n, 'source_drop')
          if (effect.allDropsSeen === true && matched.length && matched.length === drops.length && isPrefab(step.material)
            && !matched.some(([item]) => item === step.material)) {
            record(t.prefab, action, step.material, t.stage, before.season, 0, 'other_drops')
          }
          continue
        }
        if (!['gather', 'pick', 'pickup'].includes(effect.kind) || !['pick', 'pickup'].includes(effect.action)
          || !isPrefab(effect.prefab) || !isPrefab(effect.item) || !Number.isInteger(effect.before)
          || !Number.isInteger(effect.after) || effect.after <= effect.before
          || !(result.observation.inventory?.[effect.item] > (before.inventory?.[effect.item] ?? 0))) continue
        const { action, prefab, item } = effect
        for (const other of rows.values()) {
          if (other.actor === actor && other.prefab === prefab && other.action === action && other.item !== item) {
            record(prefab, action, other.item, undefined, undefined, 0, 'other_product')
          }
        }
        record(prefab, action, item, undefined, undefined, effect.after - effect.before, 'inventory_gain')
      }
      if (updates.length) writes = writes.then(async () => {
        await mkdir(directory, { recursive: true })
        await writeAtomic(path, JSON.stringify({ schema: 1, build, scriptsSha256, rows: [...rows.values()] }, null, 2) + '\n')
      }).catch(error => log('write-knowledge-evidence', error))
      return updates.length ? updates : undefined
    },
    close: () => writes,
  }
}
