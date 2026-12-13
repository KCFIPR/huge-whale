import { goalMet, parseCheck, parseStep } from './decision.js'
import { interpretSkill, parseSkill, skillCandidate } from './skills.js'
import { createWorld, knownRecipe, materialDeficits, observeWorld } from './world.js'
import { planAcquisition } from './acquisition.js'
import { createTrials } from './trials.js'

const items = { torch: '火把', axe: '斧头' }
const products = { ...items, pickaxe: '镐子' }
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
    || (scope.useTools !== undefined && typeof scope.useTools !== 'boolean')
    || (scope.craftTools !== undefined && typeof scope.craftTools !== 'boolean')
    || (scope.trials !== undefined && typeof scope.trials !== 'boolean')
    || (scope.trials === true && scope.useTools !== true)
    || (scope.adaptive !== undefined && typeof scope.adaptive !== 'boolean')
    || (scope.adaptive === true && (!scope.explore || scope.walkBudget !== 96 || scope.radius !== 64))
    || (scope.craftTools === true && scope.useTools !== true)
    || !Number.isInteger(scope.walkBudget) || scope.walkBudget < 0 || scope.walkBudget > 96
    || !Number.isInteger(scope.radius) || scope.radius < 1 || scope.radius > (scope.explore ? 64 : 16)
    || (scope.explore ? scope.walkBudget < 1 : scope.walkBudget !== 0)) return undefined
  const name = items[check.item]
  const goal = check.kind === 'inventory_delta' ? `入夜前新增一件${name}` : `入夜前持有一件${name}`
  return { check, goal, scope: { explore: scope.explore, useTools: scope.useTools === true, craftTools: scope.craftTools === true,
    trials: scope.trials === true, adaptive: scope.adaptive === true, untilPhase: 'night',
    walkBudget: scope.walkBudget, radius: scope.radius } }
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

export function createAgent({ check, scope, initial, id, skills, knowledge, survey }) {
  const world = createWorld(survey, knowledge)
  const batchLimit = scope.adaptive ? 64 : maxBatches
  const trials = createTrials()
  const startedAt = Date.now()
  const stats = { modelRequests: 0, generationAttempts: 0, repairAttempts: 0, modelElapsedMs: 0,
    hypothesisAttempts: 0, batches: 0, failedBatches: 0, walkDistance: 0, staleBatches: 0 }
  const requestsLeft = () => maxRequests - stats.generationAttempts - stats.repairAttempts - stats.hypothesisAttempts
  const usage = {}
  const testedRules = new Set()
  const skipped = new Set()
  const madeTools = new Set()
  let entry
  let rejected
  let source
  let noProgress = 0
  let lastGame = initial
  let error
  let lastStop
  let missingDrop
  let unconfirmedTool
  let achievedAt
  let verifiedCraft = false
  let latestSample = initial.sampledAt
  let deficits = materialDeficits(initial, knownRecipe(initial, check.item))
  observeWorld(world, initial, deficits)

  function accept(game, result, step, index) {
    trials.accept(step, result)
    const previous = lastGame
    lastGame = game
    latestSample = game.sampledAt
    deficits = materialDeficits(game, knownRecipe(game, check.item))
    const progress = observeWorld(world, game, deficits, result, step)
    if (result.outcome === 'failed' || result.outcome === 'expired') stats.failedBatches++
    if (result.code === 'stale_observation') stats.staleBatches++
    else if (Number.isInteger(index)) testedRules.add(index)
    lastStop = result.event?.kind ?? result.code
    const subgoal = step.dependencies?.at(-1)?.tool
    if (subgoal && result.code !== 'stale_observation') {
      if (step.kind === 'craft') {
        const added = game.inventory?.[subgoal] > (previous.inventory?.[subgoal] ?? 0)
        progress.toolCrafted = added && result.effects.some(e => e?.verified === true && e.kind === 'craft'
          && e.item === subgoal && e.after > (e.before ?? 0))
        if (progress.toolCrafted) madeTools.add(subgoal)
        else unconfirmedTool = subgoal
      } else if (step.kind === 'gather') {
        progress.toolMaterial = game.inventory?.[step.item] > (previous.inventory?.[step.item] ?? 0)
      }
    }
    if (step.material && result.code !== 'stale_observation') {
      if (step.kind === 'equip') {
        // The game may auto-equip a replacement between the broken tool receipt and dispatch.
        const action = Array.isArray(previous.targets)
          ? previous.targets.find(t => t?.id === step.workTarget && (step.trial ? t.testable : t.workFor === step.material))?.kind?.toUpperCase() : undefined
        const ready = game.equipment?.hands === step.item && game.handActions?.[action] === true
        progress.equipped = ready && (previous.equipment?.hands !== step.item || !previous.handActions?.[action])
        if (!ready) skipped.add(step.workTarget)
      } else {
        const work = result.effects.find(e => e?.verified === true && e.kind === step.kind && e.target === step.target
          && e.workBefore > e.workAfter && e.workAfter >= 0)
        progress.worked = !!work
        const required = subgoal ? materialDeficits(game, knownRecipe(game, subgoal)) : deficits
        if (!step.trial && work?.finished && work.workAfter === 0 && required.some(d => d.item === step.material && !d.available)) {
          missingDrop = step.material
        }
        if (!work || work.finished || (result.outcome !== 'done' && result.code !== 'tool_broken')) skipped.add(step.target)
      }
    }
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
    if (unconfirmedTool) return terminal('blocked', 'tool_unconfirmed',
      '未核验到新制作的' + products[unconfirmedTool] + '，已停止重复消耗材料。')
    if (missingDrop) return terminal('blocked', 'drop_unconfirmed',
      `作业已完成，附近未找到可拾取的${materialNames[missingDrop] ?? missingDrop}，已停止消耗工具。${remainingText(deficits)}`)
    if (noProgress >= (scope.adaptive ? 3 : 2)) return terminal('blocked', 'no_progress',
      `连续 ${noProgress} 批未取得进展。${remainingText(deficits)}`)
    if (stats.batches >= batchLimit) return terminal('blocked', 'batch_budget', `已到动作批次上限。${remainingText(deficits)}`)
    const acquisition = planAcquisition({ game, root: check.item, scope, world, knowledge, skipped, madeTools })
    const { state, work, item, chain, rejected: unavailable, search } = acquisition
    if (!state.recipe) return terminal('blocked', 'recipe_unavailable', '当前角色没有可用的目标配方。')
    const actions = Array.isArray(game.capabilities) ? game.capabilities : []
    if (!actions.includes('craft')) return terminal('blocked', 'craft_unavailable', '当前角色不能执行制作。')
    const inventoryDeficits = state.recipe.available ? materialDeficits(game, { ingredients: state.recipe.ingredients }) : state.deficits
    const facts = knowledge?.context(game, { item, deficits: state.deficits })
    const route = scope.craftTools ? { root: check.item, active: item, chain, unavailable, search, rootDeficits: deficits } : undefined
    const diagnostics = { deficits: state.deficits, materials: state.recipe.materials, knowledge: facts, acquisition: route,
      materialMismatch: (state.recipe.materials === true) !== (inventoryDeficits.length === 0),
      ...(work?.step ? { work: work.route } : state.explore ? { exploration: state.explore } : {}) }
    if (scope.trials && scope.useTools && !chain.length && !work?.step && !state.visible && state.recipe.materials === false) {
      const reserve = entry || (!rejected && skills?.current) ? 0 : 1
      const proposal = trials.offer(game, state.deficits, knowledge, skipped, requestsLeft() > reserve)
      if (proposal?.generate) return proposal
      if (proposal?.step) return { step: proposal.step, message: proposal.message, sampledAt: game.sampledAt, maxAge: planAge,
        diagnostics: { ...diagnostics, source: 'trial', trial: proposal.trial, exploration: undefined } }
    }
    if (!state.craft && !state.visible && !state.explore && !work?.step) {
      const full = state.recipe.materials === true ? !state.craft : game.inventoryFull
      if (!full && scope.adaptive && game.explorationBudget && game.walkRemaining < 1) {
        return { ...terminal('blocked', 'walk_limit', '本轮探索距离已用完。' + remainingText(deficits)), diagnostics }
      }
      if (unavailable.length) {
        const { reason, message } = unavailable.at(-1)
        return { ...terminal('blocked', reason, message + remainingText(deficits)), diagnostics }
      }
      if (work?.missingTool) {
        const tool = work.missingTool === 'chop' ? '斧头' : '镐子'
        return { ...terminal('blocked', 'missing_tool', '附近有原料来源，缺少可用的' + tool + '。' + remainingText(deficits)), diagnostics }
      }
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
      if (requestsLeft() <= 0 || (error && stats.repairAttempts > 0)) {
        return { ...terminal('failed', 'invalid_skill', '模型未返回可用的自主技能。'), diagnostics }
      }
      return { generate: true, input: { goal: check, knowledge: facts, capabilities: actions.filter(kind =>
        kind === 'craft' || kind === 'gather' || (kind === 'walk_to' && scope.explore)),
      ...(chain.length ? { activeRecipe: item, prerequisites: chain.map(({ tool, material }) => ({ tool, material })) } : {}),
      ...(error ? { correction: error } : { recipe: { kind: state.recipe.kind, known: true, materials: state.recipe.materials },
        deficits: state.deficits.map(({ item, needed, have, available }) => ({ item, needed, have, available })),
        explore: scope.explore }) } }
    }
    const bind = step => chain.length ? { ...step, dependencies: chain } : step
    if (work?.step) {
      return { step: bind(work.step), message: work.message, sampledAt: game.sampledAt, maxAge: planAge,
        diagnostics: { ...diagnostics, source: 'work' } }
    }
    const chosen = interpretSkill(entry.definition, item, state)
    const step = parseStep(chosen.step)
    if (!step || !actions.includes(step.kind) || (step.kind === 'walk_to' && !scope.explore)) {
      rejected = entry
      entry = undefined
      error = `rules[${chosen.index}]: unsuitable for the current state`
      return next(game)
    }
    const message = step.kind === 'craft' ? `${chain.length ? '先' : ''}制作${products[item]}。` : step.kind === 'gather'
      ? `为${products[item]}采集${materialNames[step.item] ?? step.item}，背包目标 ${step.count} 份。` : `沿已揭示路线探索，寻找缺少的材料。${remainingText(deficits)}`
    return { step: bind(step), message, sampledAt: game.sampledAt, maxAge: planAge, rule: chosen.index,
      diagnostics: { ...diagnostics, rule: chosen.when, source: 'skill', skill: skillInfo() } }
  }

  function skillInfo() {
    const skill = entry ?? rejected
    return skill && { id: skill.id, version: skill.version, source, sourceCommandId: skill.sourceCommandId }
  }

  return {
    startedAt, next, accept, skillInfo,
    countDispatch() { stats.batches++ },
    acceptHypothesis: trials.select,
    beginRequest(hypothesis) {
      if (hypothesis) {
        stats.hypothesisAttempts++
        return 'source_hypothesis'
      }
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
      return { ...stats, usage, madeTools: [...madeTools], elapsedMs: Date.now() - startedAt,
        batchLimit, budget: lastGame.explorationBudget, survey: survey?.summary(),
        gameSeconds: latestSample - initial.sampledAt, newTiles: world.revealed,
        visitedCells: world.visited.size, deficits: achievedAt === undefined ? deficits : [], lastStop, achievedAt, trial: trials.summary(),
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
