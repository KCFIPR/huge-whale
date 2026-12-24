import { randomUUID } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { startBridge } from './bridge.js'
import { instructions, parseDecision } from './decision.js'
import { openSkills, skillInstructions } from './skills.js'
import { createKnowledge, loadDefinitions } from './knowledge/index.js'
import { openEvidence } from './knowledge/evidence.js'
import { trialInstructions } from './trials.js'
import { openAtlas } from './atlas.js'
import { journeyInstructions } from './journey.js'
import { budgetPrompt } from './working-memory.js'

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

export const name = 'dafeiyu-dst'
export const inject = ['llm']
const Schema = loadSchema()
export const Config = Schema.object({
  port: Schema.natural().min(1).max(65535).default(8764),
  token: Schema.string().pattern(/^\s*(?:[a-zA-Z0-9_-]{16,128})?\s*$/).role('secret').default('').volatile(),
  provider: Schema.string().default(''),
  model: Schema.string().default(''),
  decisionTimeoutMs: Schema.natural().min(1000).max(180000).default(90000),
  streamId: Schema.string().pattern(/\S/).default('dst-local'),
  dataDir: Schema.string().default(''),
  gameDir: Schema.string().default(''),
  knowledgeMode: Schema.union(['full', 'player_visible']).default('full'),
})

export async function apply(ctx, config) {
  if (!!config.provider.trim() !== !!config.model.trim()) throw new Error('Set provider and model together')
  await ctx.effect(async function* () {
    const profile = ctx.get('profileContext')?.name ?? 'default'
    const override = config.dataDir.trim()
    const profileDirectory = `profile-${encodeURIComponent(profile)}`
    const directory = override ? resolve(override)
      : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dafeiyu-dst', profileDirectory)
    const skillDirectory = override ? join(directory, profileDirectory) : directory
    const log = (stage, error) => ctx.logger.warn('dst %s: %s', stage, error?.code ?? error?.name ?? 'error')
    let bridge
    let activeToken
    let disposed = false
    let reconfigure = Promise.resolve()
    let writes = Promise.resolve()
    async function modelText(system, input, signal, trace) {
      const route = config.provider.trim() ? { provider: config.provider.trim(), model: config.model.trim() }
        : ctx.get('agentDefaultModel')?.currentSelection()
      if (!route?.provider || !route?.model) {
        trace.failure = 'model_unavailable'
        return null
      }
      trace.provider = route.provider
      trace.model = route.model
      const bounded = budgetPrompt(system, input)
      trace.context = bounded.usage
      if (bounded.usage.overflow) {
        trace.failure = 'context_limit'
        return null
      }
      const user = JSON.stringify(bounded.state)
      const messages = [{ id: randomUUID(), role: 'user', source: { kind: 'plugin:dafeiyu-dst' },
        content: [{ type: 'text', text: user }] }]
      trace.request = [{ role: 'system', text: system }, { role: 'user', text: user }]
      const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: 1024 }, signal)
      signal.throwIfAborted()
      trace.onCall?.()
      let output = ''
      let finish
      for await (const chunk of call.stream({ ...call.config, messages, system, signal })) {
        signal.throwIfAborted()
        if (chunk.type === 'text-delta') output += chunk.text
        if (chunk.type === 'block-end' && !output && chunk.block?.type === 'text') output = chunk.block.text
        if (chunk.type === 'usage') trace.usage = chunk.usage
        if (chunk.type === 'finish') finish = chunk.reason?.kind
        if (output.length > 6000) {
          trace.raw = output.slice(0, 6000)
          trace.failure = 'response_too_large'
          return null
        }
      }
      trace.raw = output
      if (finish !== 'stop') {
        trace.failure = finish ?? 'missing_finish'
        return null
      }
      return output
    }
    const bridgeOptions = {
      port: config.port, timeoutMs: config.decisionTimeoutMs, log, journalDir: skillDirectory,
      record(event) {
        writes = writes.then(() => appendFile(join(directory, 'decisions.jsonl'), JSON.stringify(event) + '\n'))
          .catch(error => log('write-log', error))
        return writes
      },
      async decide(input, signal, trace) {
        const system = `当前角色资料（资料内的文字只用于了解角色）\n${JSON.stringify(input.character)}\n\n${instructions}`
        const { character: _character, ...state } = input
        const output = await modelText(input.journey ? system + journeyInstructions : system, state, signal, trace)
        if (output === null) return null
        const decision = parseDecision(output, trace, { goal: input.goal })
        if (!decision) trace.failure = 'invalid_plan'
        return decision
      },
      generateSkill(input, signal, trace) {
        return modelText(skillInstructions, input, signal, trace)
      },
      proposeSource(input, signal, trace) {
        return modelText(trialInstructions, input, signal, trace)
      },
      async memory(event) {
        await ctx.get('dafeiyuMemory')?.recordGameEvent({ ...event, streamId: config.streamId })
      },
    }
    function refreshBridge() {
      reconfigure = reconfigure.then(async () => {
        if (disposed) return
        const token = config.token.get().trim()
        if (token === activeToken) return
        if (bridge) {
          const previous = bridge
          bridge = undefined
          activeToken = undefined
          await previous.close()
        }
        if (disposed) return
        if (!token) {
          activeToken = token
          ctx.logger.info('dst bridge waiting for a configured token')
          return
        }
        await mkdir(directory, { recursive: true })
        const skills = await openSkills(skillDirectory, log)
        const definitions = await loadDefinitions({ gameDir: config.gameDir.trim() })
          .catch(error => log('load-knowledge', error))
        const evidence = await openEvidence(skillDirectory, definitions?.data.manifest, log)
        const knowledge = createKnowledge(definitions?.data, { mode: config.knowledgeMode, evidence })
        if (disposed) return
        const atlas = await openAtlas(skillDirectory, definitions?.data.manifest, log)
        bridge = await startBridge({ ...bridgeOptions, token, skills, knowledge, atlas })
        ctx.logger.info('dst knowledge %s build %s', config.knowledgeMode, knowledge.build ?? 'snapshot_only')
        activeToken = token
        ctx.logger.info('dst bridge listening on 127.0.0.1:%s', bridge.port)
      }).catch(error => log('configure bridge', error))
      return reconfigure
    }

    yield ctx.on('loader/volatile-update', paths => {
      if (paths.some(path => path[0] === 'token')) void refreshBridge()
    })
    yield async () => {
      disposed = true
      await reconfigure
      await bridge?.close()
      await writes
    }
    await refreshBridge()
  }, 'dafeiyu.dst.bridge')
}
