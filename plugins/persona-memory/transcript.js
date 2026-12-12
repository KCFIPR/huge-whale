import { createHash } from 'node:crypto'
import { normalize } from 'node:path'

const pageSize = 128
const oneBotChat = id => /^(onebot-(?:private|group)-[0-9]+)(?:-[a-z0-9]+)?$/.exec(id)?.[1]
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const order = (a, b) => b.time - a.time || b.sessionId.localeCompare(a.sessionId) || b.seq - a.seq

function decode(token, kind, size) {
  try {
    if (typeof token !== 'string' || !/^[\w-]{1,1024}$/.test(token)) throw new Error()
    const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (Array.isArray(value) && value.length === size && value[0] === kind) return value.slice(1)
  } catch {}
  throw new Error(kind === 'ref' ? '无效的原话引用，请先使用 memory_find。' : '无效的分页游标。')
}

function integer(value, fallback, min, max) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('分页参数超出范围。')
  return value
}

function dateBound(value, fallback) {
  if (value === undefined) return fallback
  const timestamp = Date.parse(value)
  if (!/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(timestamp)) {
    throw new Error('时间需要带时区，例如 2026-11-18T09:00:00+08:00。')
  }
  return timestamp
}

function sameDirectory(a, b) {
  if (!a || !b) return false
  const path = value => process.platform === 'win32' ? normalize(value).toLowerCase() : normalize(value)
  return path(a) === path(b)
}

function canRead(current, header) {
  if (header.origin === 'subagent' || header.parentSession !== undefined || header.delegationDepth > 0) return false
  if (header.id === current.id) return true
  const chat = oneBotChat(current.id)
  return !!chat && chat === oneBotChat(header.id) && sameDirectory(current.cwd, header.cwd)
}

async function* transcript(header, events, hidden, inherited = header.seedLength ?? 0) {
  let turn
  let messages = []
  let hiddenReply = false
  for await (const event of events) {
    if (event.seq < inherited) continue
    if (event.type === 'turn/start') {
      turn = event.data.turn
      messages = []
      hiddenReply = false
    } else if (event.type === 'turn/end') {
      for (const message of messages) {
        if (!hiddenReply || message.role === 'user') yield message
      }
      turn = undefined
    } else if (turn !== undefined && event.surfaceOp === 'append') {
      const user = event.type === 'user/message'
      if (!user && event.type !== 'assistant/message') continue
      const message = user ? event.data : event.data.message
      if (user && !['user', 'plugin:dsh-onebot'].includes(message.source?.kind)) continue
      if (hidden.has(message.id)) {
        hiddenReply ||= user
        continue
      }
      const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (!content.trim()) continue
      messages.push({ sessionId: header.id, seq: event.seq, time: event.time, id: message.id, turn,
        role: user ? 'user' : 'assistant', content })
    }
  }
}

function preview(text, query) {
  const start = query ? Math.max(0, [...text.slice(0, text.indexOf(query))].length - 45) : 0
  const chars = [...text]
  return (start ? '…' : '') + chars.slice(start, start + 200).join('') + (chars.length > start + 200 ? '…' : '')
}

const fingerprint = record => digest([record.id, record.content])
const describe = record => ({
  sessionId: record.sessionId, turn: record.turn, time: new Date(record.time).toISOString(), role: record.role,
})

export function createTranscript(ctx, store) {
  const persistence = () => ctx.get('sessionPersistence')
  async function hiddenSources() {
    const { facts } = await store.refresh()
    return new Set(facts.filter(fact => fact.status !== 'active').flatMap(fact => fact.sources.map(source => source.messageId)))
  }

  async function* history(session, id, hidden, signal) {
    const storage = persistence()
    if (!storage?.open) throw new Error('宿主未启用会话存储，无法查看原话。')
    if (id === session.id) await ctx.get('sessions')?.flush(session)
    const handle = await storage.open(id, 'read', { signal })
    try {
      if (!canRead(session.header, handle.header)) return
      yield* transcript(handle.header, readEvents(handle, signal), hidden, handle.inheritedEventCount)
    } finally {
      await handle.close()
    }
  }

  return {
    async find({ query = '', from, to, limit, cursor }, { agent, signal }) {
      const session = agent.session
      if (typeof query !== 'string' || [...query].length > 120) throw new Error('关键词最多 120 字。')
      const count = integer(limit, 8, 1, 20)
      const since = dateBound(from, -Infinity)
      const until = dateBound(to, Infinity)
      if (since >= until) throw new Error('开始时间必须早于结束时间。')
      const scope = digest([session.id, query, from, to])
      let anchor
      if (cursor !== undefined) {
        const [key, time, sessionId, seq] = decode(cursor, 'cursor', 5)
        if (key !== scope || !Number.isFinite(time) || typeof sessionId !== 'string' || !Number.isSafeInteger(seq)) {
          throw new Error('请使用相同的查询条件翻页。')
        }
        anchor = { time, sessionId, seq }
      }
      const hidden = await hiddenSources()
      const sources = new Set([session.id])
      let unavailable = 0
      if (oneBotChat(session.id)) {
        try {
          const stored = await persistence()?.list({ signal })
          if (!stored) unavailable += 1
          for (const { header } of stored ?? []) if (canRead(session.header, header)) sources.add(header.id)
        } catch {
          signal?.throwIfAborted()
          unavailable += 1
        }
      }

      let matches = []
      for (const id of sources) {
        try {
          for await (const record of history(session, id, hidden, signal)) {
            signal?.throwIfAborted()
            if (record.time < since || record.time >= until || !record.content.includes(query)
              || (anchor && order(record, anchor) <= 0)) continue
            matches.push(record)
            if (matches.length === count + pageSize) matches = matches.sort(order).slice(0, count + 1)
          }
          matches = matches.sort(order).slice(0, count + 1)
        } catch (error) {
          signal?.throwIfAborted()
          if (id === session.id) throw error
          unavailable += 1
        }
      }
      signal?.throwIfAborted()
      const page = matches.slice(0, count)
      const last = page.at(-1)
      return {
        items: page.map(record => ({ ...describe(record), text: preview(record.content, query),
          ref: encode(['ref', record.sessionId, record.seq, fingerprint(record)]) })),
        ...(matches.length > count ? { nextCursor: encode(['cursor', scope, last.time, last.sessionId, last.seq]) } : {}),
        ...(unavailable ? { coverage: 'partial', unavailable } : {}),
      }
    },

    async read({ ref, offset, limit }, { agent, signal }) {
      const [id, seq, hash] = decode(ref, 'ref', 4)
      if (typeof id !== 'string' || !Number.isSafeInteger(seq) || typeof hash !== 'string') {
        throw new Error('无效的原话引用。')
      }
      const session = agent.session
      const chat = oneBotChat(session.id)
      if (id !== session.id && (!chat || chat !== oneBotChat(id))) throw new Error('该引用不在当前聊天范围内。')
      const start = integer(offset, 0, 0, Number.MAX_SAFE_INTEGER)
      const count = integer(limit, 2000, 1, 8000)
      const hidden = await hiddenSources()
      for await (const record of history(session, id, hidden, signal)) {
        signal?.throwIfAborted()
        if (record.seq !== seq) continue
        if (hash !== fingerprint(record)) throw new Error('原话已更新，请重新查询。')
        const chars = [...record.content]
        const end = Math.min(chars.length, start + count)
        return { ...describe(record), text: chars.slice(start, end).join(''),
          ...(end < chars.length ? { nextOffset: end } : {}) }
      }
      signal?.throwIfAborted()
      throw new Error('在当前聊天范围内找不到这条原话。')
    },
  }
}

async function* readEvents(handle, signal) {
  let offset = 0
  while (true) {
    signal?.throwIfAborted()
    const { events } = await handle.read(offset, pageSize, { signal })
    if (!events.length) return
    yield* events
    offset = events.at(-1).seq + 1
  }
}
