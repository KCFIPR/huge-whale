import { isPrefab } from './decision.js'

const jobs = { chop: '砍伐', mine: '采矿' }
const list = value => Array.isArray(value) ? value : []

// Only the host's scope, a live Lua binding and a matching knowledge relation together
// permit spending tool durability. The stored recipe skill never supplies tool or entity IDs.
export function workForDeficit(knowledge, game, scope, state, skipped) {
  const actions = list(game.capabilities)
  if (!scope.useTools || !knowledge || state.recipe?.materials !== false || state.visible
    || !actions.includes('gather') || game.inventoryFull) return
  const routes = []
  const watch = new Set()
  const needsTool = []
  for (const { item, missing } of state.deficits) {
    for (const row of knowledge.getSources(item)) {
      if (Object.hasOwn(jobs, row.action) && actions.includes(row.action) && row.count > 0
        && (scope.craftTools && (!scope.adaptive || row.action !== 'mine' || game.inventory?.flint > 0)
          || knowledge.getToolsFor(row.action, game).length)
        && !list(game.targets).some(t => t?.prefab === row.prefab)) {
        watch.add(row.prefab)
      }
    }
    for (const row of knowledge.getSources(item, game)) {
      if (!row.authorized || !Object.hasOwn(jobs, row.action) || !(row.count > 0) || !(row.workLeft > 0)
        || typeof row.target !== 'string' || !/^\d{1,16}$/.test(row.target) || skipped.has(row.target)) continue
      const target = list(game.targets).find(t => t?.id === row.target && t.kind === row.action)
      if (target?.workFor !== item) continue
      const tool = knowledge.getToolsFor(row.action, game).find(t => isPrefab(t.prefab)
        && (t.equipped ? game.handActions?.[row.requires] === true
          : actions.includes('equip') && game.tools?.[t.prefab]?.[row.requires] === true))
      if (!tool) {
        needsTool.push({ item, missing, row })
        continue
      }
      routes.push({ item, missing, row, tool })
    }
  }
  routes.sort((a, b) => Number(b.tool.equipped) - Number(a.tool.equipped)
    || Math.min(b.row.count, b.missing) - Math.min(a.row.count, a.missing)
    || a.row.workLeft - b.row.workLeft || a.row.distance - b.row.distance)
  if (!routes.length) {
    if (state.explore && watch.size) {
      const current = state.explore.watch
      const conditions = [...watch].map(prefab => ({ kind: 'entity_seen', prefab, radius: 12 }))
      state.explore.watch = [...current, ...conditions].slice(0, 4)
    }
    return { missingTool: needsTool[0]?.row.action, needsTool }
  }
  const { row, item, tool } = routes[0]
  const step = tool.equipped
    ? { kind: row.action, target: row.target, finish: true, material: item }
    : { kind: 'equip', slot: 'hands', item: tool.prefab, workTarget: row.target, material: item }
  const message = tool.equipped ? '正在' + jobs[row.action] + '，完成后检查地面掉落。'
    : '先装备 ' + tool.prefab + '，再' + jobs[row.action] + '。'
  return { step, message, route: { item, tool: tool.prefab, source: row.prefab, target: row.target,
    action: row.action, expected: row.count, workLeft: row.workLeft, definition: row.source } }
}
