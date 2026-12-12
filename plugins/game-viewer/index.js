import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { startViewer } from './viewer.js'

function loadSchema() {
  const name = '@deepseek-ai/schemastery'
  try {
    return createRequire(import.meta.url)(name)
  } catch (error) {
    if (!process.versions.electron || error.code !== 'MODULE_NOT_FOUND' || !error.message.startsWith(`Cannot find module '${name}'`)) throw error
    const resources = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
    return createRequire(join(resources, 'app.asar', 'dsh', 'package.json'))(name)
  }
}

export const name = 'dafeiyu-game-viewer'
const Schema = loadSchema()
export const Config = Schema.object({
  port: Schema.natural().min(1).max(65535).default(8765),
  dstDataDir: Schema.string().default(''),
  sts2DataDir: Schema.string().default(''),
  legacySts2DataDir: Schema.string().default(''),
})

export async function apply(ctx, config) {
  await ctx.effect(async function* () {
    const profile = encodeURIComponent(ctx.get('profileContext')?.name ?? 'default')
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const directory = (override, game) => override?.trim() ? resolve(override) : join(home, `dafeiyu-${game}`, `profile-${profile}`)
    const viewer = await startViewer({
      port: config.port, dst: directory(config.dstDataDir, 'dst'), sts2: directory(config.sts2DataDir, 'sts2'),
      legacySts2: config.legacySts2DataDir?.trim() ? resolve(config.legacySts2DataDir) : undefined,
    })
    ctx.logger.info('game viewer listening on %s', viewer.url)
    yield () => viewer.close()
  }, 'dafeiyu.game.viewer')
}
