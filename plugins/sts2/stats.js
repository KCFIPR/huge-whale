import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildSignature, cardSynergies, relevantLessons, reviewEvidence, strategyPhases } from './strategy.js'

const list = value => Array.isArray(value) ? value : []
const numeric = value => Number.isFinite(value) ? value : 0
const key = value => typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,120}$/u.test(value)
  && !['__proto__', 'constructor', 'prototype'].includes(value) ? value : undefined

const sensorTypes = {
  card_offered: ['cards', 'offered'], card_taken: ['cards', 'taken'],
  card_skipped: ['cards', 'skipped'], card_playable_unplayed: ['cards', 'playable_unplayed_turns'],
  card_stuck: ['cards', 'stuck_to_energy_turns'], relic_obtained: ['relics', 'obtained'],
  encounter_result: ['enemies', 'encounters'], event_choice_result: ['events', 'picks'],
  shop_purchase: ['goods', 'bought'],
}

async function readJson(path, empty) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return empty
    throw error
  }
}

async function writeJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function openStats(directory, log) {
  await mkdir(directory, { recursive: true })
  const statsPath = join(directory, 'stats.json')
  const journalPath = join(directory, 'decision_history.json')
  const saved = await readJson(statsPath, { characters: {}, completed: [] })
  const seeds = await readJson(join(directory, '_seeds.json'), {})
  const journal = await readJson(journalPath, { decisions: [] })
  const strategyPath = join(directory, 'strategy.json')
  const strategy = await readJson(strategyPath, { builds: [], lessons: [], reviews: [], pending: [] })
  const reviewDirectory = join(directory, 'reviews')
  await mkdir(reviewDirectory, { recursive: true })
  const runs = new Map()
  let writes = Promise.resolve()

  function persist(path, value) {
    const snapshot = structuredClone(value)
    writes = writes.then(() => writeJson(path, snapshot)).catch(error => log('stats-write', error))
  }

  function character(frame) {
    return key(frame.character?.toUpperCase?.()) ?? runs.get(frame.session) ?? 'UNKNOWN'
  }

  function row(frame) {
    return saved.characters[character(frame)] ??= {
      run_count: 0, wins: 0, cards: {}, relics: {}, events: {}, enemies: {}, goods: {},
    }
  }

  return {
    receive(frame) {
      if (frame.type === 'state_reset') {
        runs.set(frame.session, character(frame))
        if (runs.size > 256) runs.delete(runs.keys().next().value)
        return
      }
      if (frame.type === 'sensor') {
        let changed = false
        for (const event of list(frame.events)) {
          const id = key(event?.id)
          const type = Object.hasOwn(sensorTypes, event?.kind) ? sensorTypes[event.kind] : undefined
          if (!id || !type) continue
          const [bucket, field] = type
          const stats = row(frame)
          const rec = stats[bucket][id] ??= {}
          rec[field] = numeric(rec[field]) + Math.max(1, Math.min(100, numeric(event.detail?.count)))
          rec.last_seen_run = stats.run_count
          if (bucket === 'enemies') {
            rec.wins = numeric(rec.wins) + Number(event.win === true)
            rec.sum_hp_loss = numeric(rec.sum_hp_loss) + Math.abs(numeric(event.hp_delta))
          } else if (bucket === 'events') {
            const options = rec.options ??= {}
            const opt = options[Number.isSafeInteger(event.opt_index) ? event.opt_index : 0] ??= {}
            opt.picks = numeric(opt.picks) + 1
            opt.sum_hp_delta = numeric(opt.sum_hp_delta) + numeric(event.hp_delta)
            opt.sum_gold_delta = numeric(opt.sum_gold_delta) + numeric(event.gold_delta)
          } else if (bucket === 'goods') {
            rec.sum_price_paid = numeric(rec.sum_price_paid) + numeric(event.price_paid)
          }
          changed = true
        }
        if (changed) persist(statsPath, saved)
        return
      }
      if (frame.type !== 'run_result' || saved.completed.includes(frame.session)) return
      const stats = row(frame)
      const win = frame.result === 'victory'
      stats.run_count += 1
      stats.wins += Number(win)
      for (const [bucket, ids] of [['cards', frame.final_deck_ids], ['relics', frame.final_relic_ids]]) {
        for (const id of new Set(list(ids).map(key).filter(Boolean))) {
          const rec = stats[bucket][id] ??= {}
          rec.runs_with = numeric(rec.runs_with) + 1
          rec.wins_with = numeric(rec.wins_with) + Number(win)
          rec.sum_floor_with = numeric(rec.sum_floor_with) + numeric(frame.floor)
          rec.last_seen_run = stats.run_count
        }
      }
      for (const bucket of ['cards', 'relics', 'events', 'enemies', 'goods']) {
        const entries = Object.entries(stats[bucket])
        const score = rec => Math.log2(1 + numeric(rec.runs_with) + numeric(rec.encounters)
          + numeric(rec.offered) + numeric(rec.picks) + numeric(rec.bought))
          * 0.5 ** (Math.max(0, stats.run_count - numeric(rec.last_seen_run)) / 30)
        if (entries.length > 500) {
          entries.sort((a, b) => score(b[1]) - score(a[1]))
          stats[bucket] = Object.fromEntries(entries.slice(0, 500))
        }
      }
      saved.completed = [...saved.completed.slice(-1023), frame.session]
      runs.delete(frame.session)
      strategy.builds = strategy.builds.filter(build => build.session !== frame.session)
      if (!strategy.reviews.includes(frame.session) && !strategy.pending.some(job => job.session === frame.session)) {
        const result = { session: frame.session, character: character(frame), result: frame.result, floor: frame.floor,
          killed_by: frame.killed_by, final_deck_ids: frame.final_deck_ids, final_relic_ids: frame.final_relic_ids }
        const evidence = reviewEvidence(result, journal.decisions.filter(entry => entry.session === frame.session))
        strategy.pending.push({ session: frame.session, evidence })
      }
      persist(strategyPath, strategy)
      persist(statsPath, saved)
    },
    strategyContext(frame) {
      if (!strategyPhases.includes(frame.phase)) return {}
      const existing = strategy.builds.find(build => build.session === frame.session)
      const signature = buildSignature(frame.player)
      return { strategy: {
        build: { idea: existing?.idea ?? '', review_due: signature !== null && signature !== existing?.signature },
        synergies: cardSynergies(frame),
        experience: relevantLessons(strategy.lessons, { ...frame, character: character(frame) }),
      } }
    },
    rememberBuild(frame, idea) {
      const signature = buildSignature(frame.player)
      if (signature === null || typeof idea !== 'string'
        || !strategyPhases.includes(frame.phase)) return
      const value = idea.trim().replace(/\s+/g, ' ').slice(0, 200)
      if (!value) return
      const prior = strategy.builds.find(build => build.session === frame.session)
      if (prior?.signature === signature && prior.idea === value) return
      strategy.builds = strategy.builds.filter(build => build.session !== frame.session).slice(-15)
      strategy.builds.push({ session: frame.session, signature, idea: value })
      persist(strategyPath, strategy)
    },
    pendingReviews: () => strategy.pending.slice(),
    priorLessons: character => strategy.lessons.filter(lesson => lesson.character === character).slice(-24),
    completeReview(job, review) {
      if (!strategy.pending.some(item => item.session === job.session)) return
      const character = job.evidence.result.character
      for (const { verdict, seq, ...lesson } of review.lessons) {
        const signature = ({ phase, pressure, mechanic, advice }) =>
          JSON.stringify([phase, pressure, mechanic, advice.toLowerCase().replace(/[\s，。,.!?！？]/g, '')])
        let known = strategy.lessons.find(item => item.character === character && signature(item) === signature(lesson))
        if (!known) {
          known = { ...lesson, character, support: [], against: [] }
          strategy.lessons.push(known)
        }
        if ([...known.support, ...known.against].some(item => item.session === job.session)) continue
        known[verdict].push({ session: job.session, seq })
        if (known[verdict].length > 100) known[verdict].shift()
        known.updated = Date.now()
      }
      strategy.lessons.sort((a, b) => a.updated - b.updated)
      strategy.lessons = strategy.lessons.slice(-200)
      strategy.pending = strategy.pending.filter(item => item.session !== job.session)
      strategy.reviews = [...strategy.reviews.slice(-1023), job.session]
      const name = encodeURIComponent(job.session).replace(/\*/g, '%2A') + '.json'
      persist(join(reviewDirectory, name), { result: job.evidence.result, ...review })
      persist(strategyPath, strategy)
    },
    context(frame) {
      const name = character(frame)
      const stats = saved.characters[name]
      const options = list(frame.options)
      const groups = {
        cards: [...list(frame.hand), ...options.filter(item => item?.kind === 'card')],
        relics: [...list(frame.player?.relics), ...options.filter(item => item?.kind === 'relic')],
        enemies: list(frame.enemies),
        events: options.filter(item => item?.kind === 'event_option'),
        goods: options.filter(item => item?.kind === 'purchase'),
      }
      const entities = []
      for (const [bucket, items] of Object.entries(groups)) {
        for (const id of new Set(items.map(item => key(item?.id)).filter(Boolean))) {
          const rec = stats?.[bucket]?.[id]
          const note = seeds[name]?.[bucket]?.[id] ?? seeds['*']?.[bucket]?.[id]
          const sample = Math.max(numeric(rec?.runs_with), numeric(rec?.offered), numeric(rec?.encounters),
            numeric(rec?.picks), numeric(rec?.bought))
          if (sample >= 3 || typeof note === 'string')
            entities.push({ bucket, id, stats: sample >= 3 ? rec : undefined, note })
        }
      }
      return { completedRuns: stats?.run_count ?? 0, wins: stats?.wins ?? 0, entities: entities.slice(0, 30) }
    },
    runHistory(session) {
      return journal.decisions.filter(entry => entry.session === session).map(entry => ({
        seq: entry.seq, floor: entry.obs?.extras?.floor, turn: entry.obs?.extras?.turn,
        state: entry.state ?? entry.phase, action: entry.brief, reason: entry.reason ?? entry.raw, source: entry.source,
      }))
    },
    decision(frame, action, meta, at) {
      const ts = new Date().toISOString()
      const entry = {
        seq: frame.seq, session: frame.session, phase: frame.phase, character: character(frame), ts,
        latency_ms: Date.now() - at, source: meta.source, brief: meta.summary, reason: meta.reason,
        raw: meta.raw, raw_truncated: meta.rawTruncated, request: meta.request, tool_results: meta.tool_results,
        provider: meta.provider, model: meta.model, failure: meta.failure, attempts: meta.attempts, state: meta.state,
        options: frame.options ?? [], actions: action.actions, choose_index: action.choose_index,
        obs: Object.fromEntries(Object.entries(frame).filter(([field]) => field !== 'card_pool')),
      }
      if (journal.session !== frame.session)
        journal.decisions = journal.decisions.filter(item => item.session !== frame.session).slice(-100)
          .concat(journal.decisions.filter(item => item.session === frame.session))
      journal.session = frame.session
      journal.decisions.push(entry)
      persist(journalPath, { updated: ts, epoch: Date.now() / 1000, session: frame.session,
        character: entry.character, count: journal.decisions.length, decisions: journal.decisions })
    },
    close: () => writes,
  }
}
