import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { compact, recall } from './memory.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const batchSize = 16
const rankConstant = 60

function unitVector(values) {
  if (!Array.isArray(values) || values.length < 2 || values.length > 8192
    || !values.every(Number.isFinite)) return undefined
  const norm = Math.hypot(...values)
  return Number.isFinite(norm) && norm > 0 ? values.map(value => value / norm) : undefined
}

function dot(left, right) {
  let score = 0
  for (let i = 0; i < left.length; i++) score += left[i] * right[i]
  return score
}

function activeFacts(data) {
  return data.facts.filter(fact => fact.status === 'active')
}

export function createEmbeddingIndex(config, path, io, warn) {
  const endpoint = config.embeddingEndpoint.trim()
  const model = config.embeddingModel.trim()
  if (!endpoint && !model) return undefined
  if (!endpoint || !model) throw new Error('Set embeddingEndpoint and embeddingModel together')
  const url = new URL(endpoint)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('embeddingEndpoint must be an HTTP(S) URL without credentials, query or fragment')
  }
  return new EmbeddingIndex({
    url, model, path, io, warn, minSimilarity: config.embeddingMinSimilarity,
    keyEnv: config.embeddingKeyEnv.trim(),
  })
}

class EmbeddingIndex {
  constructor({ url, model, path, io, warn, minSimilarity, keyEnv }) {
    Object.assign(this, { url, model, path, io, warn, minSimilarity, keyEnv })
    this.signature = hash(JSON.stringify([url.href, model]))
    this.entries = new Map()
    this.retryAt = 0
    this.queryRetryAt = 0
  }

  async read() {
    let raw
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return new Map()
    }
    try {
      const document = JSON.parse(raw)
      if (document.signature !== this.signature || !Array.isArray(document.entries)) return new Map()
      return new Map(document.entries.flatMap(entry => {
        const vector = unitVector(entry?.vector)
        return vector && typeof entry.id === 'string' && typeof entry.digest === 'string'
          ? [[entry.id, { digest: entry.digest, vector }]] : []
      }))
    } catch {
      // This index is derived from the facts and can be rebuilt.
      return new Map()
    }
  }

  async open() {
    try {
      this.entries = await this.read()
    } catch (error) {
      this.warn(error)
    }
  }

  async embed(input, timeoutMs, signal) {
    const headers = { 'Content-Type': 'application/json' }
    if (this.keyEnv) {
      const secret = process.env[this.keyEnv]
      if (!secret) throw new Error('Embedding credential environment variable is unset')
      headers.Authorization = `Bearer ${secret}`
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await fetch(this.url, {
      method: 'POST', headers, body: JSON.stringify({ model: this.model, input, encoding_format: 'float' }),
      redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) throw new Error(`Embedding endpoint returned HTTP ${response.status}`)
    const { data } = await response.json()
    if (!Array.isArray(data) || data.length !== input.length) throw new Error('Invalid embeddings response length')
    const vectors = Array.from({ length: input.length })
    for (const item of data) {
      const index = item?.index
      const vector = unitVector(item?.embedding)
      if (!Number.isInteger(index) || index < 0 || index >= input.length || vectors[index] || !vector) {
        throw new Error('Invalid embedding index or vector')
      }
      vectors[index] = vector
    }
    if (vectors.some(vector => vector.length !== vectors[0].length)) throw new Error('Embedding dimensions differ within one batch')
    return vectors
  }

  matching(facts) {
    return facts.flatMap(fact => {
      const entry = this.entries.get(fact.id)
      return entry?.digest === hash(fact.text) ? [{ fact, vector: entry.vector }] : []
    })
  }

  async query(data, text, timeoutMs, signal) {
    const query = compact(text)
    if (!query || signal?.aborted || Date.now() < this.queryRetryAt
      || !this.matching(activeFacts(data)).length) return undefined
    try {
      const [vector] = await this.embed([query], timeoutMs, signal)
      if (![...this.entries.values()].some(entry => entry.vector.length === vector.length)) {
        this.rebuildDimension = vector.length
      }
      return vector
    } catch {
      if (!signal?.aborted) this.queryRetryAt = Date.now() + 10_000
      return undefined
    }
  }

  search(data, query, vector, limit, automatic = false) {
    const lexical = recall(data, query, vector ? 10 : limit, automatic)
    if (!vector) return lexical
    const semantic = this.matching(activeFacts(data))
      .filter(entry => entry.vector.length === vector.length)
      .map(({ fact, vector: candidate }) => ({ fact, score: dot(candidate, vector) }))
      .filter(item => item.score >= this.minSimilarity)
      .sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt)
      .slice(0, 10).map(item => item.fact)
    const ranks = new Map()
    for (const results of [lexical, semantic]) {
      results.forEach((fact, index) => {
        const previous = ranks.get(fact.id)?.score ?? 0
        ranks.set(fact.id, { fact, score: previous + 1 / (rankConstant + index + 1) })
      })
    }
    return [...ranks.values()].sort((a, b) => b.score - a.score)
      .slice(0, limit).map(item => item.fact)
  }

  schedule(readData, signal) {
    if (this.running || signal.aborted || Date.now() < this.retryAt) return
    this.running = this.update(readData, signal).catch(error => {
      if (!signal.aborted) {
        this.retryAt = Date.now() + 60_000
        this.warn(error)
      }
    }).finally(() => { this.running = undefined })
  }

  async update(readData, signal) {
    const disk = await this.read()
    const rebuildDimension = this.rebuildDimension
    const facts = activeFacts(readData())
    const valid = new Map(this.filterEntries(disk, facts, rebuildDimension))
    const missing = facts.filter(fact => !valid.has(fact.id))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, batchSize)
    if (!missing.length && valid.size === disk.size) {
      this.entries = valid
      return
    }
    let failure
    let vectors = []
    try {
      if (missing.length) vectors = await this.embed(missing.map(fact => fact.text), 12_000, signal)
    } catch (error) {
      failure = error
      if (valid.size === disk.size) throw error
    }
    signal.throwIfAborted()
    await this.io.withFileLock(this.path, async () => {
      signal.throwIfAborted()
      const current = activeFacts(readData())
      const dimension = vectors[0]?.length ?? rebuildDimension
      const entries = new Map(this.filterEntries(await this.read(), current, dimension))
      const currentById = new Map(current.map(fact => [fact.id, fact.text]))
      missing.forEach((fact, index) => {
        if (vectors[index] && currentById.get(fact.id) === fact.text) {
          entries.set(fact.id, { digest: hash(fact.text), vector: vectors[index] })
        }
      })
      const document = { signature: this.signature, entries: [...entries].map(([id, entry]) => ({ id, ...entry })) }
      await this.io.writeFileAtomic(this.path, JSON.stringify(document) + '\n', { mode: 0o600 })
      this.entries = entries
      if (this.rebuildDimension === rebuildDimension) this.rebuildDimension = undefined
    }, { signal })
    if (failure) throw failure
  }

  filterEntries(entries, facts, dimension) {
    return facts.flatMap(fact => {
      const entry = entries.get(fact.id)
      return entry?.digest === hash(fact.text) && (!dimension || entry.vector.length === dimension)
        ? [[fact.id, entry]] : []
    })
  }
}
