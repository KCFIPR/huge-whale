import { goalMet, parseCheck, parseStep } from './decision.js'
import { interpretSkill, parseSkill, skillCandidate } from './skills.js'
import { createWorld, knownRecipe, materialDeficits, observeWorld, skillState } from './world.js'

const items = { torch: '火把', axe: '斧头' }
const materialNames = { twigs: '树枝', cutgrass: '干草', flint: '燧石' }
const sourceNames = { twiggytree: '枝条树', rock1: '岩石', rock2: '含金岩石' }
export const autonomousTime = 5 * 60_000
const maxBatches = 24
const maxRequests = 2
const planAge = 10

export function autonomousStart(objective, scope) {
  const check = parseCheck(objective)
  if (!check || !['inventory_at_least', 'inventory_delta'].includes(check.kind) || check.count !== 1
    || !Object.hasOwn(items, check.item) || typeof scope?.explore !== 'boolean' || scope.untilPhase !== 'night'
    || !Number.isInteger(scope.walkBudget) || scope.walkBudget < 0 || scope.walkBudget > 96
    || !Number.isInteger(scope.radius) || scope.radius < 1 || scope.radius > (scope.explore ? 64 : 16)
    || (scope.explore ? scope.walkBudget < 1 : scope.walkBudget !== 0)) return undefined
  const name = items[check.item]
  const goal = check.kind === 'inventory_delta' ? `入夜前新增一件${name}` : `入夜前持有一件${name}`
  return { check, goal, scope: { explore: scope.explore, untilPhase: 'night', walkBudget: scope.walkBudget, radius: scope.radius } }
}

export function validSample(game) {
  return Number.isFinite(game.sampledAt) && game.sampledAt >= 0 && ['day', 'dusk', 'night'].includes(game.phase)
    && Number.isInteger(game.day) && game.day >= 1
}

const terminal = (status, code, message) => ({ status, code, message })
const validBeforeNight = (game, initial) => game.day === initial.day && game.phase !== 'night'
const remainingText = deficits => deficits.length ? ` 缺少 ${deficits.map(({ item, missing }) => `${materialNames[item] ?? item} ×${missing}`).join('、')}。` : ''
const workNames = { chop: '砍伐', mine: '采矿', dig: '挖掘' }

function blockedSource(facts) {
  for (const material of facts?.materials ?? []) {
    const source = material.candidates.find(c => !c.authorized && workNames[c.action])
    if (source) {
      const name = sourceNames[source.prefab] ?? source.prefab
      return `附近的${name}可能产出${materialNames[material.item] ?? material.item}，自主模式未授权${workNames[source.action]}。`
    }
  }
}

export function createAgent({ check, scope, initial, id, skills, knowledge }) {
  const world = createWorld()
  const startedAt = Date.now()
  const stats = { modelRequests: 0, generationAttempts: 0, repairAttempts: 0, modelElapsedMs: 0,
    batches: 0, failedBatches: 0, walkDistance: 0, staleBatches: 0 }
  const usage = {}
  const testedRules = new Set()
  let entry
  let rejected
  let source
  let noProgress = 0
  let lastGame = initial
  let error
  let lastStop
  let achievedAt
  let verifiedCraft = false
  let latestSample = initial.sampledAt
  let deficits = materialDeficits(initial, knownRecipe(initial, check.item))
  observeWorld(world, initial, deficits)

  function accept(game, result, step, index) {
    lastGame = game
    latestSample = game.sampledAt
    deficits = materialDeficits(game, knownRecipe(game, check.item))
    const progress = observeWorld(world, game, deficits, result, step)
    if (result.outcome === 'failed' || result.outcome === 'expired') stats.failedBatches++
    if (result.code === 'stale_observation') stats.staleBatches++
    else if (Number.isInteger(index)) testedRules.add(index)
    lastStop = result.event?.kind ?? result.code
    for (const effect of result.effects) {
      if (effect?.verified !== true) continue
      if (step.kind === 'walk_to' && effect.kind === 'walk_to' && Number.isFinite(effect.distance) && effect.distance > 0) {
        stats.walkDistance += effect.distance
      }
      if (step.kind === 'craft' && effect.kind === 'craft' && effect.item === check.item
        && validSample(effect) && validBeforeNight(effect, initial) && effect.sampledAt >= initial.sampledAt
        && effect.sampledAt <= game.sampledAt && goalMet(check, initial, { inventory: { [check.item]: effect.after } })) {
        achievedAt ??= effect.sampledAt
        verifiedCraft = true
      }
    }
    noProgress = Object.values(progress).some(Boolean) ? 0 : noProgress + 1
    return { ...progress, noProgress, gameSeconds: Math.max(0, game.sampledAt - initial.sampledAt),
      segmentGameSeconds: Math.max(0, game.sampledAt - (result.fromSampledAt ?? game.sampledAt)),
      followsModelWait: result.followsModelWait === true }
  }

  function next(game) {
    const inTime = validBeforeNight(game, initial)
    const met = goalMet(check, initial, game)
    if (met && (inTime || achievedAt !== undefined)) {
      achievedAt ??= game.sampledAt
      return terminal('done', 'objective_met', `已核验目标，背包内有 ${game.inventory[check.item]} 件${items[check.item]}。`)
    }
    if (!inTime) return terminal('expired', 'night', `已到入夜期限，未能核验按时完成。${remainingText(deficits)}`)
    if (lastStop === 'wall_budget') return terminal('expired', 'wall_budget', '自主任务已到总时限。')
    if (game.danger) return terminal('cancelled', game.danger, '当前环境有危险，已停止，请手动操作。')
    if (noProgress >= 2) return terminal('blocked', 'no_progress', `连续两批未取得进展。${remainingText(deficits)}`)
    if (stats.batches >= maxBatches) return terminal('blocked', 'batch_budget', `已到动作批次上限。${remainingText(deficits)}`)
    const state = skillState(game, check.item, scope, world, met)
    if (!state.recipe) return terminal('blocked', 'recipe_unavailable', '当前角色没有可用的目标配方。')
    const actions = Array.isArray(game.capabilities) ? game.capabilities : []
    if (!actions.includes('craft')) return terminal('blocked', 'craft_unavailable', '当前角色不能执行制作。')
    const inventoryDeficits = state.recipe.available ? materialDeficits(game, { ingredients: state.recipe.ingredients }) : state.deficits
    const facts = knowledge?.context(game, { item: check.item, deficits: state.deficits })
    const diagnostics = { deficits: state.deficits, materials: state.recipe.materials, knowledge: facts,
      materialMismatch: (state.recipe.materials === true) !== (inventoryDeficits.length === 0),
      ...(state.explore ? { exploration: state.explore } : {}) }
    if (!state.craft && !state.visible && !state.explore) {
      const full = state.recipe.materials === true ? !state.craft : game.inventoryFull
      const code = full ? 'inventory_full' : state.deficits.length ? 'no_resource_route' : 'recipe_conditions'
      const message = full ? '背包没有可用的收纳空间。' : state.deficits.length
        ? blockedSource(facts) ?? '授权范围内暂无可采缺料或可走路线。' : '原版报告制作条件不足。'
      return { ...terminal('blocked', code, message + remainingText(deficits)), diagnostics }
    }
    if (!entry && !rejected && skills?.current) {
      entry = skills.current
      source = 'reuse'
    }
    if (!entry) {
      if (stats.generationAttempts + stats.repairAttempts >= maxRequests || (error && stats.repairAttempts > 0)) {
        return { ...terminal('failed', 'invalid_skill', '模型未返回可用的自主技能。'), diagnostics }
      }
      return { generate: true, input: { goal: check, knowledge: facts, capabilities: actions.filter(kind =>
        kind === 'craft' || kind === 'gather' || (kind === 'walk_to' && scope.explore)),
      ...(error ? { correction: error } : { recipe: { kind: state.recipe.kind, known: true, materials: state.recipe.materials },
        deficits: state.deficits.map(({ item, needed, have, available }) => ({ item, needed, have, available })),
        explore: scope.explore }) } }
    }
    const chosen = interpretSkill(entry.definition, check.item, state)
    const step = parseStep(chosen.step)
    if (!step || !actions.includes(step.kind) || (step.kind === 'walk_to' && !scope.explore)) {
      rejected = entry
      entry = undefined
      error = `rules[${chosen.index}]: unsuitable for the current state`
      return next(game)
    }
    const message = step.kind === 'craft' ? `制作${items[check.item]}。` : step.kind === 'gather'
      ? `采集 ${step.item}，背包目标 ${step.count} 份。` : `沿已揭示路线探索，寻找缺少的材料。${remainingText(deficits)}`
    return { step, message, sampledAt: game.sampledAt, maxAge: planAge, rule: chosen.index,
      diagnostics: { ...diagnostics, rule: chosen.when, source: 'skill', skill: skillInfo() } }
  }

  function skillInfo() {
    const skill = entry ?? rejected
    return skill && { id: skill.id, version: skill.version, source, sourceCommandId: skill.sourceCommandId }
  }

  return {
    startedAt, next, accept, skillInfo,
    countDispatch() { stats.batches++ },
    beginRequest() {
      const purpose = error ? 'skill_repair' : 'skill_generation'
      if (purpose === 'skill_generation') stats.generationAttempts++
      else stats.repairAttempts++
      return purpose
    },
    acceptDefinition(raw, failure) {
      const parsed = failure ? { error: failure } : parseSkill(raw)
      error = parsed.error
      if (parsed.definition) {
        entry = skillCandidate(parsed.definition, id, skills?.current)
        source = 'generated'
      }
      return parsed
    },
    collectModel(trace, elapsedMs) {
      stats.modelRequests++
      stats.modelElapsedMs += elapsedMs
      for (const [key, value] of Object.entries(trace.usage ?? {})) {
        if (Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value
      }
    },
    stopAt(sample) {
      if (Number.isFinite(sample) && sample >= latestSample) latestSample = sample
    },
    evidence() {
      return { ...stats, usage, elapsedMs: Date.now() - startedAt,
        gameSeconds: latestSample - initial.sampledAt, newTiles: world.revealed,
        visitedCells: world.visited.size, deficits, lastStop, achievedAt,
        targetBefore: initial.inventory?.[check.item] ?? 0, targetAfter: lastGame.inventory?.[check.item] ?? 0,
        skill: skillInfo(), testedRules: [...testedRules],
        untestedRules: entry?.definition.rules.flatMap((rule, index) => testedRules.has(index) ? [] : [rule.when]) }
    },
    save(status, reason) {
      const skill = entry ?? rejected
      if (!skill || !skills || (status === 'done' && (!entry || !testedRules.size || !verifiedCraft))) return undefined
      return skills.save(skill, { status, reason, testedRules })
    },
  }
}
