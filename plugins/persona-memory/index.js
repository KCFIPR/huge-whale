import { constants, readFileSync } from 'node:fs'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { importHost, loadSchema } from './host.js'
import { MemoryStore } from './memory.js'
import { currentSelf, validateSelf } from './cognition.js'
import { startBehavior } from './behavior.js'
import { createEmbeddingIndex } from './embeddings.js'

export const name = 'da-feiyu'
export const inject = ['agents', 'systemPrompt', 'tools', 'llm']

const Schema = loadSchema()
const presets = () => Schema.array(Schema.string().pattern(/\S/)).default([]).volatile()
export const Config = Schema.object({
  personaPresets: presets(),
  extractFromPresets: presets(),
  recallPresets: presets(),
  reflectionPresets: presets(),
  idleReflectionPresets: presets(),
  proactivePresets: presets(),
  evolutionEnabled: Schema.boolean().default(false).volatile(),
  diaryEnabled: Schema.boolean().default(false).volatile(),
  humanSources: Schema.array(Schema.string()).default(['user']),
  memoryProvider: Schema.string().default(''),
  memoryModel: Schema.string().default(''),
  idleReflectionProvider: Schema.string().default('').volatile(),
  idleReflectionModel: Schema.string().default('').volatile(),
  idleReflectionIntervalMinutes: Schema.natural().min(1).max(180).default(15),
  idleReflectionMaxChecks: Schema.natural().min(1).max(24).default(4),
  embeddingEndpoint: Schema.string().default(''),
  embeddingModel: Schema.string().default(''),
  embeddingKeyEnv: Schema.string().default(''),
  embeddingMinSimilarity: Schema.number().min(0).max(1).default(0.5),
  extractEveryTurns: Schema.natural().min(1).max(20).default(5),
  maintenanceSeconds: Schema.natural().min(1).max(300).default(30),
  reflectionTtlMinutes: Schema.natural().min(1).max(1440).default(45),
  proactiveSilenceMinutes: Schema.natural().min(0).max(1440).default(15),
  proactiveCooldownMinutes: Schema.natural().min(1).max(1440).default(60),
  proactiveDailyLimit: Schema.natural().min(1).max(24).default(2),
  proactiveStartHour: Schema.natural().min(0).max(23).default(8),
  proactiveEndHour: Schema.natural().min(1).max(24).default(22),
  timeZone: Schema.string().default(''),
  dataDir: Schema.string().default(''),
})

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function renderCore(text) {
  const core = JSON.parse(text.trim())
  if (!isText(core?.displayName) || !Array.isArray(core.aliases) || !core.aliases.every(isText)
    || !Array.isArray(core.rails) || core.rails.length !== 3 || !core.rails.every(isText)) {
    throw new Error('expected a display name, aliases and three rails')
  }
  const aliases = core.aliases.map(alias => alias.trim())
  const aliasText = aliases.length === 0 ? '' : `，也可以叫${aliases.join('、')}`
  const language = core.lang === 'zh' ? '默认用中文交流。' : ''
  return [`你叫${core.displayName.trim()}${aliasText}。${language}`, ...core.rails.map(rail => rail.trim())].join('\n')
}

async function loadDocument(ctx, dataDir, filename, seedName, parse) {
  const seed = new URL(`./data/${seedName}`, import.meta.url)
  const path = join(dataDir, filename)
  let value = parse(await readFile(seed, 'utf8'))
  let lastText
  let lastError

  function warn(error) {
    const code = error.code ?? error.name
    if (code !== lastError) ctx.logger.warn('dafeiyu: %s (%s); keeping the last valid persona text', filename, code)
    lastError = code
  }

  try {
    await copyFile(seed, path, constants.COPYFILE_EXCL)
  } catch (error) {
    if (error.code !== 'EEXIST') warn(error)
  }

  return () => {
    try {
      const text = readFileSync(path, 'utf8')
      if (text !== lastText) {
        lastText = text
        value = parse(text)
        lastError = undefined
      }
    } catch (error) {
      warn(error)
    }
    return value
  }
}

export async function apply(ctx, config) {
  if (config.timeZone) new Intl.DateTimeFormat('en', { timeZone: config.timeZone })
  const configuredDir = config.dataDir.trim()
  const dataDir = configuredDir
    ? resolve(configuredDir)
    : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dafeiyu')
  const profile = ctx.get('profileContext')?.name ?? 'default'
  const memoryDir = join(dataDir, 'profiles', `profile-${encodeURIComponent(profile)}`)
  await mkdir(memoryDir, { recursive: true })
  const [readCore, readSelf, io, llm, { defineTool }] = await Promise.all([
    loadDocument(ctx, dataDir, 'persona.core.json', 'persona.core.json', renderCore),
    loadDocument(ctx, dataDir, 'self.md', 'self.seed.md', validateSelf),
    importHost('@deepseek-ai/dsh-atomic-write'),
    importHost('@deepseek-ai/dsh-llm'),
    importHost('@deepseek-ai/dsh-tools'),
  ])
  const store = new MemoryStore(join(memoryDir, 'memory.json'), io)
  await store.refresh()
  const embeddings = createEmbeddingIndex(config, join(memoryDir, 'embeddings.json'), io,
    error => ctx.logger.warn('dafeiyu embeddings: %s', error.message))
  await embeddings?.open()
  ctx.fiber.assertActive()

  const topLevel = agent => {
    const header = agent?.session.header
    return !!header && header.origin !== 'subagent' && header.parentSession === undefined
      && (header.delegationDepth ?? 0) === 0 && ctx.agents.get(agent.id) === agent
  }
  const forSelectedPreset = read => ({ agent }) => topLevel(agent)
    && config.personaPresets.get().some(preset => preset.trim() === agent.session.header.agentPreset) ? read() : ''

  ctx.effect(function* () {
    yield ctx.systemPrompt.section({
      name: 'dafeiyu:core', order: 1, text: forSelectedPreset(readCore), interpolate: false,
    })
    yield ctx.systemPrompt.context({
      name: 'dafeiyu:self', order: 129,
      text: forSelectedPreset(() => `大肥鱼当前的自述：\n${currentSelf(store.data, readSelf())}`), interpolate: false,
    })
  }, 'dafeiyu.persona')
  startBehavior(ctx, {
    store, config, llm, defineTool, readSelf, generatedPath: join(memoryDir, 'self.generated.md'),
    writeFileAtomic: io.writeFileAtomic, topLevel, embeddings,
  })
}
