import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { defaultModelTimeoutMs, startBridge } from './bridge.js'
import { decisionMessages, inspectPiles, instructions } from './decision.js'
import { openStats } from './stats.js'
import { reviewInstructions, validateReview } from './strategy.js'

function loadSchema() {
  const name = '@deepseek-ai/schemastery'
  try {
    return createRequire(import.meta.url)(name)
  } catch (error) {
    if (!process.versions.electron || error.code !== 'MODULE_NOT_FOUND'
      || !error.message.startsWith(`Cannot find module '${name}'`)) throw error
    const resources = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
    return createRequire(join(resources, 'app.asar', 'dsh', 'package.json'))(name)
  }
}

export const name = 'dafeiyu-sts2'
export const inject = ['llm']

const Schema = loadSchema()
export const Config = Schema.object({
  port: Schema.natural().min(1).max(65535).default(8753),
  provider: Schema.string().default(''),
  model: Schema.string().default(''),
  decisionTimeoutMs: Schema.natural().min(200).max(300000).default(defaultModelTimeoutMs),
  combatTimeoutMs: Schema.natural().min(200).max(300000).default(defaultModelTimeoutMs),
  streamId: Schema.string().pattern(/\S/).default('sts2-local'),
  replySessionId: Schema.string().default(''),
  dataDir: Schema.string().default(''),
})

export async function apply(ctx, config) {
  if (!!config.provider.trim() !== !!config.model.trim()) throw new Error('Set provider and model together')
  await ctx.effect(async function* () {
    const log = (stage, error) => ctx.logger.warn('sts2 %s: %s', stage, error?.code ?? error?.name ?? 'error')
    const profile = ctx.get('profileContext')?.name ?? 'default'
    const directory = config.dataDir.trim() ? resolve(config.dataDir.trim())
      : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dafeiyu-sts2', `profile-${encodeURIComponent(profile)}`)
    const stats = await openStats(directory, log)
    const lifetime = new AbortController()
    let reviews
    const routeModel = () => config.provider.trim() ? { provider: config.provider.trim(), model: config.model.trim() }
      : ctx.get('agentDefaultModel')?.currentSelection()

    function reviewRuns() {
      if (reviews || lifetime.signal.aborted) return
      reviews = (async () => {
        const attempted = new Set()
        while (!lifetime.signal.aborted) {
          const job = stats.pendingReviews().find(item => !attempted.has(item.session))
          if (!job) break
          attempted.add(job.session)
          const route = routeModel()
          if (!route?.provider || !route?.model) break
          const previous = stats.priorLessons(job.evidence.result.character)
          const knownLessons = previous.map(({ phase, pressure, mechanic, advice, support, against }) => ({
            phase, pressure, mechanic, advice, support: support.length, against: against.length,
          }))
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(config.combatTimeoutMs)])
          try {
            const reply = await requestJson(ctx, route, reviewInstructions,
              [{ role: 'user', content: JSON.stringify({ ...job.evidence, knownLessons }) }], signal, {})
            const review = validateReview(reply, job.evidence, knownLessons)
            if (review && !signal.aborted) stats.completeReview(job, review)
            else if (!lifetime.signal.aborted) ctx.logger.warn('sts2 run review pending for %s', job.session)
          } catch (error) {
            if (!lifetime.signal.aborted) log('run-review', error)
          }
        }
      })().finally(() => { reviews = undefined })
    }

    const bridge = await startBridge({
      port: config.port, streamId: config.streamId.trim(), replySessionId: config.replySessionId.trim(),
      decisionTimeoutMs: config.decisionTimeoutMs, combatTimeoutMs: config.combatTimeoutMs,
      log, stats, onRunResult: reviewRuns,
      record: async event => ctx.get('dafeiyuMemory')?.recordGameEvent(event),
      async decide(observation, signal, trace) {
        const route = routeModel()
        if (!route?.provider || !route?.model) {
          trace.failure = 'model_unavailable'
          return null
        }
        const strategy = stats.strategyContext(observation)
        const toolResults = []
        const queried = new Set()
        for (;;) {
          const reply = await requestJson(ctx, route, instructions, decisionMessages(observation, strategy, toolResults), signal, trace)
          if (reply?.tool !== 'inspect_piles') return reply
          if (toolResults.length >= 2) {
            trace.failure = 'pile_tool_limit'
            return null
          }
          const inspected = inspectPiles(observation, reply.piles)
          if (!inspected) {
            trace.failure = 'invalid_pile_tool_query'
            return null
          }
          const piles = Object.fromEntries(Object.entries(inspected.piles).filter(([pile]) => !queried.has(pile)))
          Object.keys(piles).forEach(pile => queried.add(pile))
          toolResults.push({ ...inspected, piles,
            ...(Object.keys(piles).length ? {} : { note: '这些牌堆已查询，请使用已有结果。' }) })
          trace.tool_results = toolResults
        }
      },
    })
    reviewRuns()
    yield async () => {
      lifetime.abort()
      await bridge.close()
    }
    ctx.logger.info('sts2 decision bridge listening on 127.0.0.1:%s', bridge.port)
  }, 'dafeiyu.sts2.bridge')
}

async function requestJson(ctx, route, system, parts, signal, trace) {
  trace.provider = route.provider
  trace.model = route.model
  const messages = parts.map(part => ({
    id: randomUUID(), role: part.role, source: { kind: 'plugin:dafeiyu-sts2' },
    content: [{ type: 'text', text: part.content }],
  }))
  const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: 4096 }, signal)
  trace.request = [{ role: 'system', content: system }, ...parts]
  let text = ''
  let finish
  for await (const chunk of call.stream({ ...call.config, messages, system, signal })) {
    if (signal.aborted) break
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'block-end' && !text && chunk.block?.type === 'text') text = chunk.block.text
    if (chunk.type === 'finish') finish = chunk.reason?.kind
    trace.raw = text.slice(0, 16000)
    if (text.length > 16000) {
      trace.failure = 'response_too_large'
      trace.rawTruncated = true
      return null
    }
  }
  if (finish !== 'stop' || signal.aborted) {
    trace.failure = finish ? `finish_${finish}` : 'missing_finish'
    return null
  }
  try {
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
  } catch {
    trace.failure = 'invalid_json'
    return null
  }
}
