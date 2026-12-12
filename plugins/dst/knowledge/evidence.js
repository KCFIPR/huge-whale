import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isPrefab } from '../decision.js'
import { writeAtomic } from './cache.js'

// Inventory evidence corroborates a live observation. It cannot authorize an action or predict a drop.
export async function openEvidence(directory, manifest, log = () => {}) {
  if (!manifest) return
  const path = join(directory, 'learned-knowledge.json')
  const key = (actor, prefab, action, item) => [actor, prefab, action, item].join(':')
  const rows = new Map()
  const { build, scriptsSha256 } = manifest
  let writes = Promise.resolve()
  try {
    const old = JSON.parse(await readFile(path, 'utf8'))
    if (old.schema !== 1 || !Array.isArray(old.rows)) throw new Error('Unknown evidence format')
    if (old.build === build && old.scriptsSha256 === scriptsSha256) for (const row of old.rows) {
      rows.set(key(row.actor, row.prefab, row.action, row.item), row)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      log('read-knowledge-evidence', error)
      return
    }
  }
  return {
    lookup(actor, prefab, action, item) {
      const row = rows.get(key(actor, prefab, action, item))
      if (row) return { confirmed: row.confirmed, contradicted: row.contradicted, lastSeen: row.lastSeen }
    },
    observe(before, result) {
      const actor = before.actor
      if (!isPrefab(actor) || actor !== result.observation.actor || result.outcome !== 'done') return
      let changed = false
      for (const effect of result.effects) {
        if (effect?.kind !== 'gather' || effect.verified !== true || !['pick', 'pickup'].includes(effect.action)
          || !isPrefab(effect.prefab) || !isPrefab(effect.item) || !Number.isInteger(effect.before)
          || !Number.isInteger(effect.after) || effect.after <= effect.before
          || !(result.observation.inventory?.[effect.item] > (before.inventory?.[effect.item] ?? 0))) continue
        const { action, prefab, item } = effect
        const id = key(actor, prefab, action, item)
        const row = rows.get(id) ?? { actor, prefab, action, item, confirmed: 0, contradicted: 0 }
        for (const other of rows.values()) {
          if (other.actor === actor && other.prefab === prefab && other.action === action && other.item !== item) other.contradicted++
        }
        row.confirmed++
        row.lastSeen = new Date().toISOString()
        row.source = { planId: result.planId, sampledAt: result.observation.sampledAt }
        rows.set(id, row)
        changed = true
      }
      if (changed) writes = writes.then(async () => {
        await mkdir(directory, { recursive: true })
        await writeAtomic(path, JSON.stringify({ schema: 1, build, scriptsSha256, rows: [...rows.values()] }, null, 2) + '\n')
      }).catch(error => log('write-knowledge-evidence', error))
    },
    close: () => writes,
  }
}
