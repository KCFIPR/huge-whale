import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const local = createRequire(import.meta.url)

function desktopRequire() {
  const resources = process.resourcesPath ?? join(dirname(process.execPath), 'resources')
  return createRequire(join(resources, 'app.asar', 'dsh', 'package.json'))
}

export function loadSchema() {
  const name = '@deepseek-ai/schemastery'
  try {
    return local(name)
  } catch (error) {
    if (!process.versions.electron || error.code !== 'MODULE_NOT_FOUND'
      || !error.message.startsWith(`Cannot find module '${name}'`)) throw error
    return desktopRequire()(name)
  }
}

export async function importHost(name) {
  let url
  try {
    url = import.meta.resolve(name)
  } catch (error) {
    if (!process.versions.electron || error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    url = pathToFileURL(desktopRequire().resolve(name)).href
  }
  return import(url)
}
