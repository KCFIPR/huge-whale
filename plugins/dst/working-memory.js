import { compact } from './decision.js'

// Estimates are deliberately model-independent. Provider billing is recorded separately.
export function tokens(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  const ascii = s.replace(/[^\x00-\x7f]/gu, '').length
  return Math.ceil(ascii / 2.5 + (s.length - ascii) * 1.6)
}
const list = x => Array.isArray(x) ? x : []
const normalize = s => s.toLowerCase().replace(/[\s，。,.]/g, '')
const aliases = { 黄金: 'goldnugget rock2', 燧石: 'flint rock1 rock2', 石头: 'rocks rock1 rock2', 草: 'grass cutgrass',
  树枝: 'twigs sapling', 木头: 'log evergreen', 食物: 'berries carrot seeds', 火把: 'torch', 斧头: 'axe', 营火: 'campfire' }
function terms(query) {
  const words = new Set(normalize(query).match(/[a-z0-9_]+|[\u4e00-\u9fff]+/g) ?? [])
  for (const [word, values] of Object.entries(aliases)) if (query.includes(word)) {
    words.add(word)
    for (const v of values.split(' ')) words.add(v)
  }
  for (const w of [...words]) if (/^[\u4e00-\u9fff]+$/.test(w)) for (let i = 1; i < w.length; i++) words.add(w.slice(i - 1, i + 1))
  return [...words]
}
function fit(rows, limit) {
  const chosen = []
  for (const r of rows) if (tokens([...chosen, r]) <= limit) chosen.push(r)
  return chosen
}

export function workingMemory(saved = {}) {
  let notes = saved.notes ?? [], archive = saved.archive ?? [], recent = saved.recent ?? []
  let retrieval = []
  function recall(query, game, survey) {
    const keywords = terms(query)
    const hits = []
    const score = s => keywords.reduce((n, w) => n + (s.includes(w) ? w.length : 0), 0)
    for (const note of [...notes, ...archive].reverse()) {
      const n = score(normalize(note.key + ' ' + note.text))
      if (n) hits.push({ n, note: { ...note, historical: !notes.includes(note) } })
    }
    const here = game.exploredMap
    if (here && survey) for (const cell of survey.cells.values()) {
      for (const r of cell.resources) {
        const n = score([r.item, r.prefab].join(' '))
        if (!n) continue
        const distanceTiles = Math.round(Math.hypot(cell.x - here.x, cell.z - here.z))
        hits.push({ n: n + 1 / (1 + distanceTiles), note: { x: cell.x, z: cell.z, terrain: cell.terrain,
          item: r.item, prefab: r.prefab, day: cell.lastSeenDay, distanceTiles, historical: true } })
      }
    }
    return fit(hits.sort((a, b) => b.n - a.n).slice(0, 5).map(h => h.note), 350)
  }
  function apply(changes, game, survey) {
    const events = []
    if (list(changes).some(c => c.type !== 'receipt')) retrieval = []
    for (const change of list(changes)) {
      const { op, key, text, type } = change
      const same = r => normalize(r.key) === normalize(key)
      if (op === 'recall') {
        const hits = recall(key, game, survey)
        retrieval = fit([...retrieval, ...hits], 350)
        events.push({ op, key, hits: hits.length })
        continue
      }
      const existing = notes.some(same) || archive.some(same)
      if (op === 'update' && !existing) { events.push({ op: 'missing', key }); continue }
      notes = notes.filter(r => !same(r))
      archive = archive.filter(r => !same(r))
      if (op !== 'forget') {
        notes = notes.filter(r => normalize(r.text) !== normalize(text))
        notes.push({ key, text, type, day: game.day })
      }
      events.push({ op: existing && op === 'remember' ? 'update' : op, key, text })
    }
    // Expire guesses before observations. Archive summaries remain searchable but never grant actions.
    const compacting = tokens(notes) >= 800
    for (const note of [...notes]) {
      if (game.day - note.day > (note.type === 'hypothesis' ? 1 : 4) || (compacting && tokens(notes) > 700 && notes.length > 1)) {
        notes.splice(notes.indexOf(note), 1)
        archive.push(note)
        events.push({ op: 'archive', key: note.key })
      }
    }
    while (tokens(notes) > 1000) archive.push(notes.shift())
    archive = archive.slice(-256)
    return events
  }
  // Store only evidence, not executable target IDs or the whole snapshot. Do not re-add
  // a depleted entity as a discovery just because the player is standing on its tile.
  function observe(before, game, result, step, survey) {
    const changes = []
    function note(key, text) {
      if (!notes.some(n => n.key === key && n.text === text)) {
        changes.push({ op: 'remember', type: 'receipt', key, text: compact(text, 140) })
      }
    }
    if (result.event?.kind === 'rescue') {
      const { risk, actions, before: hazard } = result.event
      const hit = hazard?.hits > 0 && hazard.lastHit
      const at = Number.isInteger(hazard?.x) && Number.isInteger(hazard.z) && ('地块 ' + hazard.x + ',' + hazard.z)
      note('避险 ' + risk, [at, result.detail, actions.join(' → '),
        hit && ('近期受伤 ' + hit.cause + (hit.source ? ' / ' + hit.source : ''))].filter(Boolean).join(' '))
    }
    const added = result.effects.find(e => e?.kind === 'fuel' && e.verified && e.fuelAfter > e.fuelBefore)
    if (added) note('营火维护', '已添加 ' + added.item + '，再次添柴前复查当前燃烧状态和剩余夜长。')
    if (result.outcome !== 'done') {
      const action = compact([step.kind, step.item ?? step.target].filter(Boolean).join(' '), 36)
      note('失败 ' + action, compact(result.code, 48) + ' ' + compact(result.detail, 86))
    }
    for (const e of list(result.effects)) {
      if (e?.verified && e.kind === 'place') {
        const at = Number.isInteger(e.tileX) && Number.isInteger(e.tileZ) ? '，地块 ' + e.tileX + ',' + e.tileZ : ''
        note('设施 ' + e.item, '已建造 ' + e.item + at + '，再次使用前需确认状态。')
      }
    }
    const previous = new Set(list(before.targets).map(t => t.item))
    const needed = new Set()
    for (const recipe of Object.values(game.recipes ?? {})) {
      if (recipe?.known && !recipe.materials) for (const k of Object.keys(recipe.ingredients ?? {})) needed.add(k)
    }
    const found = new Set()
    for (const t of list(game.targets)) {
      if (found.size >= 2 || !['pick', 'pickup'].includes(t.kind) || previous.has(t.item) || found.has(t.item)
        || (!needed.has(t.item) && t.prefab !== result.event?.prefab)
        || !Number.isInteger(t.tileX) || !Number.isInteger(t.tileZ)) continue
      found.add(t.item)
      note('发现 ' + t.item, '曾在地块 ' + t.tileX + ',' + t.tileZ + ' 看到 ' + t.item + '，余量待复查。')
    }
    return changes.length ? apply(changes, game, survey) : []
  }
  function record(entry) {
    const last = recent.at(-1)
    if (last && entry.code === last.code && entry.action === last.action && !entry.changes?.length) {
      recent.pop()
      entry = { ...entry, repeats: (last.repeats ?? 1) + 1 }
    }
    recent.push(entry)
    while (recent.length && (tokens(recent) > 800 || recent.length > 8)) {
      const old = recent.shift()
      archive.push({ key: '历史 ' + old.action, text: compact([old.code, old.detail, JSON.stringify(old.changes)].join(' '), 140),
        day: old.day, type: 'receipt' })
    }
    archive = archive.slice(-256)
  }
  return {
    apply, record, recall, observe,
    save: () => ({ notes, archive, recent }),
    context(query, game, survey) {
      const recalled = retrieval.length ? retrieval : recall(query, game, survey).filter(r => r.historical)
      retrieval = []
      return { notes: notes.slice(), recent: recent.slice(), recalled, archived: archive.length }
    },
  }
}

// Rebuild every prompt. Never cut a serialized JSON string or drop the root, safety state or correction.
export function budgetPrompt(system, input, limit = 12000) {
  const state = structuredClone(input)
  const game = state.game
  const omitted = []
  const size = () => tokens(system) + tokens(state)
  const remove = (object, field) => {
    if (size() > limit && object?.[field] !== undefined) { delete object[field]; omitted.push(field) }
  }
  if (state.journey) {
    // Keep root and player constraints verbatim; thin older entries before dropping any recent discoveries.
    const dynamic = () => tokens(state.journey)
    for (const field of ['recent', 'notes', 'recalled']) {
      const rows = state.journey[field]
      if (!Array.isArray(rows)) continue
      const length = rows.length
      while (dynamic() > 2600 && rows.length > (field === 'recalled' ? 1 : 0)) {
        if (field === 'recalled') rows.pop()
        else rows.shift()
      }
      if (rows.length < length) omitted.push('journey.' + field)
    }
  }
  for (const field of ['tiles', 'trail']) remove(game?.exploredMap, field)
  for (const field of ['previous', 'chat', 'knowledge']) remove(state, field)
  for (const field of ['recalled', 'recent']) remove(state.journey, field)
  for (const field of ['items', 'resourceCounts']) remove(game, field)
  for (const field of ['targets', 'frontiers', 'waypoints']) {
    const parent = field === 'targets' ? game : game?.exploredMap
    while (size() > limit && list(parent?.[field]).length > 1) {
      parent[field] = parent[field].slice(0, Math.ceil(parent[field].length / 2))
      if (!omitted.includes(field)) omitted.push(field)
    }
  }
  const parts = { system: tokens(system) }
  for (const [k, v] of Object.entries(state)) if (v !== undefined) parts[k] = tokens(v)
  const total = size()
  return { state, usage: { parts, total, limit, omitted, overflow: total > limit } }
}
