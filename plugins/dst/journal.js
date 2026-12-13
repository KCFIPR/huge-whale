import { readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseCheck } from './decision.js'

// Only a live host can present the original session and command ID. Never restore an in-flight plan.
export async function openJournal(directory, log) {
  const path = directory && join(directory, 'journeys.json')
  const records = new Map()
  let readable = true, writes = Promise.resolve()
  if (path) try {
    const data = JSON.parse(await readFile(path, 'utf8'))
    if (data.schema !== 1 || !Array.isArray(data.rows)) throw new Error('Invalid journal')
    for (const r of data.rows) {
      const save = r?.saved
      if (!save?.state || !Array.isArray(save.state.signatures) || !Array.isArray(save.state.visited)
        || !Array.isArray(save.evidence) || !save.initial || !Array.isArray(save.memory?.notes)
        || !Array.isArray(save.memory?.recent) || !Array.isArray(save.memory?.archive)
        || (save.check && !parseCheck(save.check))) throw new Error('Invalid checkpoint')
      records.set(r.id, r)
    }
  } catch (e) {
    if (e.code !== 'ENOENT') { records.clear(); readable = false; log('journey-read', e) }
  }
  function flush() {
    if (!path || !readable) return
    const data = JSON.stringify({ schema: 1, rows: [...records.values()] })
    writes = writes.then(async () => {
      const tmp = path + '.' + randomUUID() + '.tmp'
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
      await rename(tmp, path)
    }).catch(e => log('journey-write', e))
  }
  return {
    save(task, keep = true) {
      if (!task.journey) return
      records.delete(task.id)
      if (keep) records.set(task.id, { id: task.id, session: task.sessionId, world: task.worldId, command: task.command,
        actor: task.observation.actor, privateContext: task.privateContext, saved: structuredClone(task.journey.save()) })
      if (records.size > 16) records.delete(records.keys().next().value)
      flush()
    },
    take(id, task) {
      const row = records.get(id)
      if (!row || !task.worldId || row.world !== task.worldId || row.session !== task.sessionId
        || row.command !== task.command || row.actor !== task.observation.actor
        || task.observation.day < row.saved.initial.day) return
      records.delete(id)
      task.privateContext ||= row.privateContext
      return row.saved
    },
    close: () => writes,
  }
}
