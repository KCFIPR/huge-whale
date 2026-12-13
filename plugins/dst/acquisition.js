import { knownRecipe, materialDeficits, skillState } from './world.js'
import { workForDeficit } from './work.js'
import { rankRoutes } from './routing.js'

// The Lua side independently checks each link against the live parent recipe and source IDs.
const allowed = new Set(['axe', 'pickaxe'])
const toolNames = { axe: '斧头', pickaxe: '镐子' }
const materialNames = { twigs: '树枝', flint: '燧石' }

function supplyForTool(needs, item, action, required) {
  const candidates = needs.filter(d => d.item === item && d.row.action === action)
    .sort((a, b) => b.row.count - a.row.count || a.row.workLeft - b.row.workLeft || a.row.distance - b.row.distance)
  const targets = new Set()
  let expected = 0
  for (const { row } of candidates) {
    if (targets.has(row.target)) continue
    targets.add(row.target)
    expected += row.count
    if (expected >= required || targets.size === 3) break
  }
  return { targets: [...targets], expected }
}

function watchSources(state, game, knowledge, extra, scope) {
  if (!state.explore) return
  const nearby = new Set(Array.isArray(game.targets) ? game.targets.map(t => t?.prefab) : [])
  const prefabs = new Set()
  const watch = state.explore.watch
  const tiles = watch.filter(c => c.kind === 'new_tiles')
  for (const item of extra) {
    for (const row of knowledge.observations(game, item)) {
      if (row.confidence === 'disputed') continue
      if (['pick', 'pickup'].includes(row.action) || (scope.trials && scope.useTools
        && ['chop', 'mine'].includes(row.action) && knowledge.getToolsFor(row.action, game).length)) prefabs.add(row.prefab)
    }
  }
  if (scope.craftTools) for (const item of extra) {
    prefabs.add(item)
    for (const source of knowledge.getSources(item)) if (source.action === 'pick') prefabs.add(source.prefab)
  }
  for (const condition of watch) if (condition.kind === 'entity_seen') prefabs.add(condition.prefab)
  state.explore.watch = [...prefabs].filter(p => !nearby.has(p)).slice(0, 4 - tiles.length)
    .map(prefab => ({ kind: 'entity_seen', prefab, radius: 12 })).concat(tiles)
}

// Rebuild the short dependency stack after every receipt. No step is reserved against a future snapshot.
export function planAcquisition({ game, root, scope, world, knowledge, skipped, madeTools }) {
  const search = new Set()
  const rejected = []
  function resolve(item, chain) {
    const state = skillState(game, item, scope, world, false)
    const work = workForDeficit(knowledge, game, scope, state, skipped)
    const current = { item, state, work, chain }
    if (!scope.craftTools || !work?.needsTool?.length || !game.capabilities.includes('equip')) return current
    const attempted = new Set()
    for (const need of work.needsTool) {
      const resource = need.item
      const action = need.row.action
      if (attempted.has(resource)) continue
      attempted.add(resource)
      const name = materialNames[resource] ?? resource
      for (const { prefab: tool } of knowledge.getToolsFor(action)) {
        if (!allowed.has(tool)) continue
        const reject = (reason, message) => rejected.push({ item, resource, tool, reason, message })
        const label = toolNames[tool]
        const recipe = knownRecipe(game, tool)
        if (tool === root || chain.some(link => link.tool === tool) || chain.length >= allowed.size) {
          reject('dependency_cycle', '获取' + name + '又需要' + label + '，需先找到现成材料。')
          continue
        }
        if (!recipe || !recipe.ingredients || !Object.keys(recipe.ingredients).length
          || Object.values(recipe.ingredients).some(n => !Number.isInteger(n) || n < 1 || n > 40)) {
          reject('tool_recipe_unavailable', '当前角色没有可用的' + label + '配方。')
          continue
        }
        if (madeTools.has(tool) || game.inventory?.[tool] > 0 || game.equipment?.hands === tool) {
          reject('tool_unavailable', label + '已制作或持有，但当前不可用。')
          continue
        }
        const missing = materialDeficits(game, recipe)
        const cycle = missing.find(d => d.item === resource || chain.some(link => link.material === d.item))
        if (cycle) {
          search.add(cycle.item)
          reject('dependency_cycle', '制作' + label + '本身还缺' + (materialNames[cycle.item] ?? cycle.item) + '，需先找到现成材料。')
          continue
        }
        // A tool can consume the very resource it is meant to collect. Count each visible source once.
        const cost = recipe.ingredients[resource] ?? 0
        const required = need.missing + cost
        const supply = supplyForTool(work.needsTool, resource, action, required)
        if (supply.expected < required) {
          search.add(resource)
          reject('insufficient_yield', '扣除制作' + label + '消耗的材料后，附近的' + name + '仍不够。')
          continue
        }
        // A deeper recipe must not spend the seed stock reserved by an earlier link.
        const conflict = chain.find(link => (recipe.ingredients[link.material] ?? 0) > 0
          && (game.inventory?.[link.material] ?? 0) < link.cost + recipe.ingredients[link.material])
        if (conflict) {
          search.add(conflict.material)
          reject('reserved_material', '制作' + label + '会用掉上层配方预留的' + (materialNames[conflict.material] ?? conflict.material) + '。')
          continue
        }
        for (const d of missing) search.add(d.item)
        const link = { tool, material: resource, action, ...supply, required, cost }
        const child = resolve(tool, [...chain, link])
        if (child.state.craft || child.state.visible || child.work?.step) return child
        if (child.state.recipe.materials && !child.state.craft) {
          reject('tool_space', '背包没有制作' + label + '需要的空间。')
        } else if (!child.work?.needsTool?.length) {
          const text = missing.map(d => (materialNames[d.item] ?? d.item) + ' ×' + d.missing).join('、')
          reject('tool_materials', '制作' + label + (text ? '还缺' + text + '。' : '的条件尚未满足。'))
        }
      }
    }
    return current
  }

  const selected = resolve(root, [])
  if (knowledge && (scope.craftTools || knowledge.canLearn) && !selected.work?.step) {
    for (const d of selected.state.deficits) search.add(d.item)
    const explore = selected.state.explore
    if (explore && world.survey && game.exploredMap?.survey && search.size > selected.state.deficits.length) {
      rankRoutes(explore.candidates, world, game, scope, search, knowledge)
      explore.chosen = explore.candidates[0]
      explore.maxSeconds = Math.min(16, Math.max(4, Math.ceil(explore.chosen.distance / 3) + 2))
    }
    watchSources(selected.state, game, knowledge, search, scope)
  }
  return { ...selected, rejected, search: [...search] }
}
