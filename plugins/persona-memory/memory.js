import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const factKinds = ['fact', 'preference', 'style', 'relationship', 'project']
export const compact = (value, limit = 400) => typeof value === 'string'
  ? [...value.trim()].slice(0, limit).join('')
  : ''
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, '')
const same = (a, b) => normalize(a) === normalize(b)
const day = 86_400_000

export function blankMemory() {
  return {
    version: 1, facts: [], audit: [], sessions: [], turns: [], diaries: [], persona: [],
    activePersona: null, evolution: null, runs: [], deliveries: [],
  }
}

export class MemoryStore {
  constructor(path, io) {
    this.path = path
    this.io = io
    this.data = blankMemory()
  }

  async read() {
    let text
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return blankMemory()
      throw error
    }
    const data = JSON.parse(text)
    if (data?.version !== 1 || Object.entries(blankMemory()).some(([key, value]) =>
      Array.isArray(value) && !Array.isArray(data[key]))) throw new Error('Unsupported or invalid dafeiyu memory file')
    return data
  }

  async refresh() {
    // Readers share the lock so an older read cannot replace a freshly committed snapshot.
    return this.io.withFileLock(this.path, async () => {
      this.data = await this.read()
      return this.data
    })
  }

  change(update) {
    return this.io.withFileLock(this.path, async () => {
      const data = await this.read()
      const before = JSON.stringify(data)
      const result = update(data)
      const after = JSON.stringify(data)
      if (before !== after) await this.io.writeFileAtomic(this.path, after + '\n', { mode: 0o600 })
      this.data = data
      return structuredClone(result)
    })
  }
}

function audit(data, op, id, at) {
  data.audit.push({ op, id, at })
  if (data.audit.length > 500) data.audit.shift()
}

export function putFact(data, input, source, now = Date.now()) {
  const text = compact(input.text)
  if (!normalize(text)) throw new Error('Memory text is required')
  const kind = factKinds.includes(input.kind) ? input.kind : 'fact'
  const previous = input.replaces && data.facts.find(fact => fact.id === input.replaces)
  const matches = data.facts.filter(fact => same(fact.text, text))
  const active = matches.find(fact => fact.status === 'active')
  if (input.replaces && previous?.status !== 'active') {
    if (previous?.status === 'superseded' && active?.id === previous.replacedBy) return active
    throw new Error('The memory to correct is no longer active')
  }
  if (source.type === 'auto' && (matches.some(fact => fact.status !== 'active')
    || data.facts.some(fact => fact.status !== 'active'
      && fact.sources.some(old => old.messageId && old.messageId === source.messageId)))) return null

  const fact = active ?? { id: randomUUID(), text, kind, status: 'active', sources: [], createdAt: now }
  if (!fact.sources.some(old => old.messageId === source.messageId && old.sessionId === source.sessionId
    && old.type === source.type)) fact.sources = [...fact.sources.slice(-11), source]
  fact.updatedAt = now
  if (!active) {
    data.facts.push(fact)
    audit(data, 'remember', fact.id, now)
  }
  if (previous && previous.id !== fact.id) {
    previous.status = 'superseded'
    previous.replacedBy = fact.id
    audit(data, 'correct', previous.id, now)
  }
  return fact
}

export function forgetFact(data, id, now = Date.now()) {
  const fact = data.facts.find(item => item.id === id && item.status === 'active')
  if (!fact) return false
  fact.status = 'forgotten'
  audit(data, 'forget', id, now)
  return true
}

function terms(text) {
  const tokens = text.normalize('NFKC').toLowerCase()
    .match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []
  return tokens.flatMap((token, index) => {
    const following = tokens[index + 1]
    return /^\p{Script=Han}$/u.test(token) && /^\p{Script=Han}$/u.test(following ?? '')
      ? [token, token + following] : [token]
  })
}

export function recall(data, query, limit = 5, automatic = false) {
  const words = [...new Set(terms(compact(query, 400)).filter(word => !automatic || word.length > 1))]
  if (!words.length) return []
  const documents = data.facts.filter(fact => fact.status === 'active').map(fact => ({ fact, words: terms(fact.text) }))
  const average = documents.reduce((sum, item) => sum + item.words.length, 0) / documents.length || 1
  const frequencies = words.map(word => documents.filter(item => item.words.includes(word)).length)
  return documents.map(({ fact, words: tokens }) => {
    const score = words.reduce((total, word, i) => {
      const count = tokens.filter(token => token === word).length
      const idf = Math.log(1 + (documents.length - frequencies[i] + 0.5) / (frequencies[i] + 0.5))
      return total + idf * (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * tokens.length / average))
    }, 0)
    return { fact, score }
  }).filter(item => item.score > (automatic ? 0.3 : 0))
    .sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt)
    .slice(0, Math.max(1, Math.min(10, limit)))
    .map(({ fact }) => fact)
}

export function canUseSource(data, messageId) {
  return !data.facts.some(fact => fact.status !== 'active' && fact.sources.some(source => source.messageId === messageId))
}

export function saveGameEvent(data, event, now = Date.now()) {
  if (!['started', 'decision', 'ended'].includes(event?.type)) throw new Error('Unknown game event')
  const streamId = compact(event.streamId, 120)
  const runId = compact(event.runId, 120)
  if (!streamId || !runId) throw new Error('streamId and runId are required')
  const at = event.at ?? now
  if (!Number.isFinite(at) || at < 0 || at > now + 5 * 60_000) throw new Error('Invalid game timestamp')
  let run = data.runs.find(item => item.streamId === streamId && item.runId === runId)
  if (event.type === 'started') {
    if (run) return { run, accepted: false }
    run = { streamId, runId, startedAt: at, decisions: [] }
    data.runs.push(run)
    return { run, accepted: true }
  }
  if (!run || at < run.startedAt) throw new Error('Game run has not started at this timestamp')
  if (event.type === 'decision') {
    const actionId = compact(event.actionId, 120)
    const action = compact(event.action, 240)
    if (!actionId || !action) throw new Error('actionId and action are required')
    if (run.decisions.some(item => item.actionId === actionId)) return { run, accepted: false }
    if (run.endedAt !== undefined) throw new Error('Game run has already ended')
    run.decisions.push({
      actionId, at, action, encounterId: compact(event.encounterId, 120), state: compact(event.state, 350),
      reason: compact(event.reason, 250), result: compact(event.result, 250),
    })
  } else {
    if (run.endedAt !== undefined) return { run, accepted: false }
    if (run.decisions.some(decision => decision.at > at)) throw new Error('End precedes a recorded decision')
    run.endedAt = at
    run.result = compact(event.result, 300)
    run.replySessionId = compact(event.replySessionId, 120)
  }
  return { run, accepted: true }
}

export function recallGame(data, query) {
  const streamId = compact(query.streamId, 120)
  if (!streamId) throw new Error('streamId is required')
  const asOf = query.asOf ?? Date.now()
  if (!Number.isFinite(asOf)) throw new Error('Invalid query timestamp')
  const runs = data.runs.filter(run => run.streamId === streamId && run.startedAt <= asOf)
  const run = query.runId ? runs.find(run => run.runId === query.runId)
    : runs.filter(run => run.endedAt !== undefined && run.endedAt <= asOf)
      .sort((a, b) => b.endedAt - a.endedAt)[0]
  if (!run) return null
  const decisions = run.decisions.filter(item => item.at <= asOf
    && (!query.actionId || item.actionId === query.actionId)
    && (!query.encounterId || item.encounterId === query.encounterId))
  const result = run.endedAt <= asOf ? run.result : ''
  return { streamId, runId: run.runId, result, endedAt: run.endedAt <= asOf ? run.endedAt : null,
    decisions: decisions.slice(-8) }
}

export function calendarDay(time, timeZone, offset = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(time)
  const read = key => Number(parts.find(part => part.type === key).value)
  return new Date(Date.UTC(read('year'), read('month') - 1, read('day')) + offset * day).toISOString().slice(0, 10)
}
