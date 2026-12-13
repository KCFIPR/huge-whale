import { isPrefab } from './decision.js'

export const trialInstructions = '你在饥荒联机版中判断未知资源来源。只能从给出的附近自然目标中选一个最可能掉落所缺材料的候选。一次试验会消耗工具和时间，证据不足或不值得时放弃。此前观察只提供线索。仅输出 {"candidate":整数}，从 1 开始，0 表示放弃。不要生成动作或目标 ID。'

const list = value => Array.isArray(value) ? value : []
const materials = { chop: 'twigs', mine: 'flint' }

function candidates(game, deficits, knowledge, skipped) {
  const actions = list(game.capabilities)
  if (!knowledge?.canLearn || !isPrefab(game.actor) || game.phase !== 'day' || !(game.secondsToNight >= 60)
    || game.inventoryFull || !actions.includes('gather')) return []
  const result = []
  for (const t of list(game.targets)) {
    if (t?.testable !== true || !Object.hasOwn(materials, t.kind) || !actions.includes(t.kind)
      || !isPrefab(t.prefab) || typeof t.id !== 'string' || !/^\d{1,16}$/.test(t.id) || skipped.has(t.id)
      || !(t.workLeft > 0 && t.workLeft <= 20) || !(t.distance >= 0 && t.distance <= 16)) continue
    const item = materials[t.kind]
    if (!deficits.some(d => d.item === item && d.available === 0)) continue
    if (knowledge.getProducts(t.prefab).some(r => r.action === t.kind && (r.stage == null || r.stage === t.stage))) continue
    const prior = knowledge.observations(game, item).find(r => r.prefab === t.prefab && r.action === t.kind && r.stage === t.stage)
    if (prior?.confidence === 'disputed') continue
    const verb = t.kind.toUpperCase()
    const tool = knowledge.getToolsFor(t.kind, game).find(tool => isPrefab(tool.prefab) && (tool.equipped
      ? game.handActions?.[verb] === true : actions.includes('equip') && game.tools?.[tool.prefab]?.[verb] === true))
    if (!tool) continue
    result.push({ target: t.id, item, action: t.kind, prefab: t.prefab, stage: t.stage, season: game.season,
      distance: t.distance, workLeft: t.workLeft, tool: tool.prefab, equipped: tool.equipped, prior })
  }
  return result.sort((a, b) => (b.prior?.confirmed ?? 0) - (a.prior?.confirmed ?? 0)
    || a.workLeft - b.workLeft || a.distance - b.distance).slice(0, 6)
}

// Bind an index once, then revalidate against a fresh snapshot after each asynchronous boundary.
export function createTrials() {
  let offered, chosen, outcome
  function offer(game, deficits, knowledge, skipped, canAsk) {
    if (outcome) return
    const options = candidates(game, deficits, knowledge, skipped)
    if (!chosen) {
      chosen = options.find(c => c.prior?.confidence === 'repeated')
      if (!chosen) {
        if (!options.length || !canAsk) return
        offered = options
        return { generate: true, hypothesis: true, input: { actor: game.actor, secondsToNight: game.secondsToNight,
          candidates: options.map(({ target, ...facts }, i) => ({ candidate: i + 1, ...facts })) } }
      }
    }
    const current = options.find(c => c.target === chosen.target && c.prefab === chosen.prefab && c.action === chosen.action
      && c.item === chosen.item && c.tool === chosen.tool && c.stage === chosen.stage && c.season === chosen.season)
    if (!current) { outcome = 'changed'; return }
    const { action, item, target, tool, equipped } = current
    const step = equipped ? { kind: action, target, finish: true, material: item, trial: true }
      : { kind: 'equip', item: tool, slot: 'hands', workTarget: target, material: item, trial: true }
    const reason = offered ? '试验未知来源' : '复验已有观察'
    const message = reason + '，' + (equipped ? '检查 ' + current.prefab + ' 的掉落。' : '先装备 ' + tool + '。')
    return { step, message, trial: { ...current, basis: offered ? 'hypothesis' : 'observed' } }
  }

  function select(raw, failure) {
    let choice
    try {
      const parsed = JSON.parse(raw)
      if (parsed && Object.keys(parsed).length === 1) choice = parsed.candidate
    } catch {}
    if (failure || !Number.isInteger(choice) || choice < 0 || choice > offered.length) {
      outcome = failure ?? 'invalid_hypothesis'
      return { error: outcome }
    }
    if (choice === 0) outcome = 'declined'
    else chosen = offered[choice - 1]
    return { candidate: choice }
  }

  function accept(step, result) {
    if (!step.trial || result.code === 'stale_observation') return
    if (result.outcome !== 'done') outcome = 'interrupted'
    else if (step.kind !== 'equip') {
      const observation = result.learning?.find(r => r.prefab === chosen.prefab && r.item === step.material && r.action === step.kind)
      outcome = observation?.code ?? 'inconclusive'
    }
  }

  return { offer, select, accept, summary: () => offered || chosen ? { chosen, outcome } : undefined }
}
