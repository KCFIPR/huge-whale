import { parseArgs } from 'node:util'
import { loadDefinitions } from '../../knowledge/cache.js'

const { values } = parseArgs({ options: {
  game: { type: 'string' }, output: { type: 'string' }, force: { type: 'boolean' },
} })
const { data, directory, rebuilt } = await loadDefinitions({ gameDir: values.game, root: values.output, force: values.force })
const { manifest, coverage, resources, mechanics } = data
console.log(JSON.stringify({ directory, build: manifest.build, rebuilt, scrapbook: coverage.scrapbook,
  recipes: coverage.recipes, resources: resources.length, byAction: coverage.resources, mechanics: mechanics.map(m => m.id),
  unresolved: coverage.unresolved.length, unmappedHarvest: coverage.unmappedHarvest.length }, null, 2))
