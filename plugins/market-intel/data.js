import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const hour = 3_600_000
export const day = 24 * hour
export const shanghai = 'Asia/Shanghai'
export const newYork = 'America/New_York'
export const hongKong = 'Asia/Hong_Kong'
export const userAgent = 'Mozilla/5.0 (compatible; DafeiyuMarketIntel/0.1)'
const dateFormatters = new Map()

export function localClock(value, timeZone) {
  if (!dateFormatters.has(timeZone)) dateFormatters.set(timeZone, new Intl.DateTimeFormat('sv-SE', {
    timeZone, dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
  }))
  return dateFormatters.get(timeZone).format(value)
}

export function iso(value) {
  return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : null
}

export function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  return iso(Date.parse(value))?.slice(0, 10) === value ? value : null
}

export function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const result = Number(value)
  return Number.isFinite(result) ? result : null
}

export function endpoint(base, params) {
  const url = new URL(base)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.href
}

class SourceError extends Error {}

export function createRequest(fetcher) {
  return async (url, { signal, headers, encoding = 'utf-8', json = true, body } = {}) => {
    try {
      const limit = AbortSignal.timeout(6500)
      const response = await fetcher(url, {
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
        method: body ? 'POST' : 'GET', body, headers: { 'User-Agent': userAgent, ...headers },
      })
      if (!response.ok) throw new SourceError(`HTTP ${response.status}`)
      const raw = await response.arrayBuffer()
      if (raw.byteLength > 8_000_000) throw new SourceError('响应超过大小限制')
      const text = new TextDecoder(encoding).decode(raw)
      return json ? JSON.parse(text) : text
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof SourceError) throw error
      if (error.name === 'TimeoutError') throw new SourceError('请求超时')
      if (error instanceof SyntaxError) throw new SourceError('响应格式异常')
      throw new SourceError('网络不可达或响应读取失败')
    }
  }
}

export function createCache(directory, now) {
  const memory = new Map()

  async function read(key) {
    if (memory.has(key)) return memory.get(key)
    if (!directory) return null
    try {
      const saved = JSON.parse(await readFile(join(directory, `${key}.json`), 'utf8'))
      return saved.version === 1 && saved.fetchedAt && saved.value !== undefined ? saved : null
    } catch {
      return null
    }
  }

  async function save(key, record) {
    if (memory.size >= 100) memory.delete(memory.keys().next().value)
    memory.set(key, record)
    if (!directory) return
    const target = join(directory, `${key}.json`)
    const temporary = join(directory, `${key}-${randomUUID()}.tmp`)
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(temporary, JSON.stringify(record), 'utf8')
      await rename(temporary, target)
    } catch {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }

  return async ({ id, label, url, fresh = 0, fallback = 0 }, load, signal) => {
    signal?.throwIfAborted()
    const source = { id, label, url }
    const previous = await read(id)
    signal?.throwIfAborted()
    const age = previous ? now() - Date.parse(previous.fetchedAt) : Infinity
    if (age >= 0 && age < fresh) return { ...previous, source, status: 'cached', issue: null }
    try {
      const value = await load()
      signal?.throwIfAborted()
      const record = { version: 1, value, fetchedAt: iso(now()) }
      await save(id, record)
      return { ...record, source, status: 'ok', issue: null }
    } catch (error) {
      signal?.throwIfAborted()
      const issue = error instanceof Error ? error.message : '取数失败'
      if (age >= 0 && age < fallback) return { ...previous, source, status: 'stale_cache', issue }
      return { value: null, fetchedAt: null, source, status: 'unavailable', issue }
    }
  }
}

export function evidence(record, id = null) {
  return { ...record.source, ...(id ? { id } : {}), fetchedAt: record.fetchedAt, status: record.status, issue: record.issue }
}
