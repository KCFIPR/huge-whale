import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const schema = 2
const sections = ['entities', 'recipes', 'resources', 'mechanics', 'coverage']
const sha256 = data => createHash('sha256').update(data).digest('hex')
export const defaultRoot = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dafeiyu-dst', 'knowledge')

async function installation(gameDir) {
  const specified = gameDir || process.env.DST_GAME_DIR
  const candidates = specified ? [specified] : ['D:/SteamLibrary', 'C:/Program Files (x86)/Steam', 'C:/SteamLibrary', 'E:/SteamLibrary']
    .map(base => join(base, "steamapps/common/Don't Starve Together"))
  for (const path of candidates) {
    try {
      const build = (await readFile(join(path, 'version.txt'), 'utf8')).trim()
      if (!/^\d+$/.test(build)) throw new Error('Invalid DST version.txt')
      const bytes = await readFile(join(path, 'data/databundles/scripts.zip'))
      return { build, bytes }
    } catch (error) {
      if (specified || error.code !== 'ENOENT') throw error
    }
  }
  throw Object.assign(new Error('Set DST_GAME_DIR to the game directory'), { code: 'DST_NOT_FOUND' })
}

export async function writeAtomic(path, contents) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, contents, 'utf8')
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

async function cached(directory, build, digest) {
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  if (manifest?.schema !== schema || manifest.build !== build || manifest.scriptsSha256 !== digest || !manifest.hashes) return
  const data = { manifest }
  for (const section of sections) {
    const raw = await readFile(join(directory, section + '.json'), 'utf8')
    if (sha256(raw) !== manifest.hashes[section]) return
    data[section] = JSON.parse(raw)
  }
  return data
}

export async function loadDefinitions({ gameDir, root = defaultRoot(), force = false } = {}) {
  const { build, bytes } = await installation(gameDir)
  const directory = resolve(root, build)
  const scriptsSha256 = sha256(bytes)
  if (!force) {
    try {
      const data = await cached(directory, build, scriptsSha256)
      if (data) return { data, directory, rebuilt: false }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
  }
  const { extract } = await import('../tools/knowledge/extract.js')
  const data = extract(bytes)
  const manifest = { schema, build, scriptsSha256, createdAt: new Date().toISOString(),
    source: 'data/databundles/scripts.zip', hashes: {} }
  await mkdir(directory, { recursive: true })
  for (const section of sections) {
    const raw = JSON.stringify(data[section], null, 2) + '\n'
    manifest.hashes[section] = sha256(raw)
    await writeAtomic(join(directory, section + '.json'), raw)
  }
  await writeAtomic(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return { data: { manifest, ...data }, directory, rebuilt: true }
}
