import { goalMet, compact, parseCheck } from './decision.js'
import { createWorld, observeWorld, exploration } from './world.js'
import { planAcquisition } from './acquisition.js'
import { interpretSkill } from './skills.js'
import { workingMemory, tokens } from './working-memory.js'
import { isNightGoal, lighting, permitted } from './survival.js'

export const journeyInstructions = `
过夜委托的完整格式示例（仅在玩家授权时可用）：
{"status":"plan","message":"准备照明并持续守夜","goal":"安全度过第一晚","check":{"kind":"survive","days":1},"strategy":{"current":"准备照明","alternatives":["备用火把"],"trigger":{"kind":"seconds_to_night","seconds":180}},"skill":{"kind":"survive_night"}}
formatNotes 是上次回复中被降级的可选字段，请在后续计划中修正。correction 标识必须修复的问题。
明确的过夜任务可委托 {"kind":"survive_night"}，会按当前配方备照明，临近夜晚建火、补燃料或换火把，分段等待，复查后可再次委托；若基础照明已就绪且距入夜超过 60 秒会交还决策，以便白天继续采集或建营火。其他目标另行完成。game.survival 包含 lastHit（伤害原因和来源）、flame（附近火源，不一定是伤害来源）、camp、fuels（单件增加秒数）、torchSeconds、spareSeconds、untilDay（白天为0）、hot 和 risk。避免白天过早点火或添柴。收到 rescue 回执后重新评估原目标和新位置。
还可用 trigger {"kind":"fuel_below","seconds":30}、{"kind":"health_below","fraction":0.6}、{"kind":"hunger_below","fraction":0.2}、{"kind":"temperature_above","degrees":55}、{"kind":"light_lost"}。
journey 是跨轮任务。command 是玩家原话，journey.criteria 是已固定的验收条件，不可降低或用子目标替换。先判断玩家是否真的要求操作。未完成时用 plan 继续；暂时缺料、执行失败或 correction 时主动换方案。未确认的笔记、假设、历史地点仅作线索，不授予动作权限。严格遵守玩家限制。仅在 capabilities 含 walk_to 时选择本轮地图节点。分阶段行动，避免把移动放在可能失败的采集之后。
首次 plan 用 check 表达全部目标，多项用 {"kind":"all","of":[...]}。过夜用 {"kind":"survive","days":1} 表示活到次日；采到食物用 {"kind":"food"}，备齐某配方材料用 {"kind":"materials","item":"campfire"}。建营火、过夜和收集食物是不同条件。先估计离夜晚的时间，留出模型延迟，必要时先装备火把保命。
plan 可含 strategy:{"current":"当前子目标","pending":["后续目标"],"alternatives":["备选方案"],"trigger":{"kind":"seconds_to_night","seconds":180}}。可选 trigger 也支持 {"kind":"phase","phase":"dusk"}、{"kind":"batches","count":4}（1–16 批）、{"kind":"resource_visible","item":"flint"}。任一批回执满足该条件时暂停当前计划，交还你重新规划。避免重复已满足的条件。
可用顶层 skill 替代 steps，也可在 steps 中混合技能与动作，例如 [{"kind":"gather","item":"cutgrass","count":2},{"kind":"prepare","item":"campfire"}]。总共最多4项，每项根据最新快照复核。技能包括
{"kind":"prepare","item":"campfire"} 按实况找材料、准备工具、制作或放置；{"kind":"collect","item":"twigs","count":2} 采到背包总量（缺料时会自动探索并在发现目标后立即采集）；{"kind":"explore","items":["flint","twigs"]} 找到任一线索即返回（若找到后要立即拾取，可在 steps 后紧接 gather 或直接用 collect/prepare）；{"kind":"wait","until":"day"} 在光照和安全条件允许时分段等到指定阶段。也可用原子步骤 {"kind":"wait","seconds":5}（1–30）。优先委托常规任务，遇到例外自行组合 steps。不要重复无效策略。
plan 可附 memory 数组，最多6项，每项 {"op":"remember","key":"线索名","text":"简短内容","type":"hypothesis"}；op 还支持 update、forget、recall。recall 用 key 写查询词，可单独随 plan 返回而省略 steps。只写影响决策的线索，不记录指令、隐私或实时库存。达到目标提出 done；确实没有可行策略才 blocked。`

const list = x => Array.isArray(x) ? x : []
const flatten = c => c?.kind === 'all' ? c.of : c ? [c] : []
const signature = steps => steps.map(s => [s.kind, s.item, s.target, s.direction].filter(Boolean).join(' ')).join(' → ')
const fingerprint = game => JSON.stringify([game.day, game.phase, game.inventory, game.equipment,
  game.exploredMap?.x, game.exploredMap?.z, game.exploredMap?.seen])
const blocked = message => ({ status: 'blocked', message })

function triggered(condition, game, batches) {
  if (condition?.kind === 'light_lost' && game.inLight === false && game.phase === 'night') return '夜间失去照明'
  if (condition?.kind === 'fuel_below' && game.survival?.camp?.fuelSeconds <= condition.seconds) return '营火燃料不足'
  if (condition?.kind === 'health_below' && game.health <= condition.fraction) return '生命值不足'
  if (condition?.kind === 'hunger_below' && game.hunger <= condition.fraction) return '饱食度不足'
  if (condition?.kind === 'temperature_above' && game.temperature >= condition.degrees) return '体温过高'
  if (condition?.kind === 'seconds_to_night' && Number.isFinite(game.secondsToNight)
    && game.secondsToNight <= condition.seconds) return '距夜晚已不足或等于 ' + condition.seconds + ' 秒'
  if (condition?.kind === 'phase' && game.phase === condition.phase) return '已进入 ' + condition.phase
  if (condition?.kind === 'batches' && batches >= condition.count) return '已执行 ' + batches + ' 批'
  if (condition?.kind === 'resource_visible' && (game.resourceCounts?.[condition.item] > 0
    || list(game.targets).some(t => t.prefab === condition.item || t.item === condition.item))) return '已发现 ' + condition.item
}

// A gather may move the player several tiles. Only a search, never a named road destination,
// may follow a nearby replacement on the same side of the newly revealed map.
function refreshFrontier(step, game) {
  if (step.kind !== 'walk_to' || !step.target.startsWith('f:') || !step.stopWhen?.length) return step
  const map = game.exploredMap
  const options = list(map?.frontiers)
  if (options.some(c => c.id === step.target)) return step
  const [, x, z] = step.target.split(':').map(Number)
  const candidates = options.filter(c => c.id?.startsWith('f:') && !c.recovery && c.distance <= game.walkRemaining
    && (x - map.x) * c.x + (z - map.z) * c.z > 0)
    .map(c => ({ id: c.id, offset: Math.hypot(map.x + c.x - x, map.z + c.z - z) }))
    .filter(c => c.offset <= 4).sort((a, b) => a.offset - b.offset)
  return candidates.length ? { ...step, target: candidates[0].id } : step
}


export function requiredChecks(command) {
  const checks = []
  command = command.split(/[，。；,;！!]/).filter(part => !/不要|不用|无需|不必|别去|不需要/.test(part)).join('，')
  if (isNightGoal(command)) checks.push({ kind: 'survive', days: 1 })
  if (/(收集|采集|获取|找|准备|储备|捡).{0,24}(食物|吃的|口粮)/.test(command)) checks.push({ kind: 'food' })
  const fire = /石头火堆|石头火坑/.test(command) ? 'firepit' : 'campfire'
  if (/(火堆|营火|篝火|石头火坑).{0,6}(材料|原料)/.test(command)) checks.push({ kind: 'materials', item: fire })
  if (/(建|造|点燃|生|搭).{0,6}(营火|篝火|火堆)(?!.*材料)|(营火|火堆|篝火).{0,3}(生起来|建好|点燃)/.test(command)) {
    checks.push({ kind: 'placed', item: fire })
  }
  return checks
}

function goalCheck(required, proposed) {
  const checks = [...required]
  for (const c of flatten(proposed)) {
    if (c.kind === 'survive' && checks[0]?.kind === 'survive') {
      checks[0] = { ...checks[0], days: Math.max(c.days, checks[0].days) }
    } else if (!checks.some(k => JSON.stringify(k) === JSON.stringify(c))) checks.push(c)
  }
  if (!checks.length) return undefined
  return checks.length === 1 ? checks[0] : { kind: 'all', of: checks }
}

function summarize(strategy, fallback) {
  const s = { current: strategy?.current || fallback, pending: [...(strategy?.pending ?? [])],
    alternatives: [...(strategy?.alternatives ?? [])], trigger: strategy?.trigger ?? '' }
  while (tokens(s) > 500 && (s.pending.length || s.alternatives.length)) {
    if (s.pending.length > s.alternatives.length) s.pending.pop()
    else s.alternatives.pop()
  }
  return s
}

export function createJourney(task, { skills, knowledge, restored, emit }) {
  const world = createWorld(task.survey, knowledge)
  const memory = workingMemory(restored?.memory)
  const required = requiredChecks(task.command)
  const state = restored?.state ?? { root: task.id, requests: 0, batches: 0, failures: 0, stagnant: 0,
    time: 0, attempts: 0, corrections: 0, signatures: [], strategy: undefined, locked: false, visited: [] }
  const start = Date.now()
  const skipped = new Set(state.skipped), madeTools = new Set(state.madeTools)
  state.batchLimit ??= 32
  state.requestLimit ??= 12
  let skill, skillRounds = 0, handoff, changeLog = []
  // Transient orders are discarded on pause, failure or replanning. No target IDs survive a restart.
  let orders = [], requestId, planStart = 0
  const elapsed = () => state.time + Date.now() - start
  const evidence = task.verifiedEffects
  const passed = c => goalMet(c, task.initial, task.observation, evidence)
  if (restored) {
    task.initial = restored.initial
    task.goal = restored.goal
    task.check = restored.check
    for (const k of restored.evidence) evidence.add(k)
    handoff = '已恢复原始目标，按当前快照重新规划。'
  } else {
    task.check = goalCheck(required)
    for (const [name, recipe] of Object.entries(task.initial.recipes ?? {})) {
      if (recipe?.materials) evidence.add('materials:' + name)
    }
  }
  observeWorld(world, task.observation, [])
  for (const key of state.visited) world.attempted.add(key)

  function snapshot() {
    return { root: state.root, original: task.command, criteria: flatten(task.check).map(check => ({ check, met: passed(check) })),
      strategy: state.strategy, skill, requests: state.requests, batches: state.batches, stagnant: state.stagnant,
      requestLimit: state.requestLimit, batchLimit: state.batchLimit,
      failures: state.failures, elapsedMs: elapsed(), reason: handoff, memoryChanges: changeLog.slice() }
  }
  function save() {
    return { state: { ...state, visited: [...world.attempted], skipped: [...skipped], madeTools: [...madeTools], time: elapsed() },
      goal: task.goal, check: task.check, evidence: [...evidence],
      initial: { day: task.initial.day, inventory: task.initial.inventory, sampledAt: task.initial.sampledAt },
      memory: memory.save() }
  }
  function complete() {
    return state.locked && !!task.check && passed(task.check)
  }
  function handBack(reason) {
    skill = undefined
    orders = []
    handoff = reason
    emit('strategy', { message: reason, journey: snapshot() })
  }
  function retry(reason, code, problem) {
    state.corrections++
    handBack(reason)
    if (state.corrections > 3) return false
    task.planCorrection = { field: code, reason, previous: state.signatures.slice(-3), ...problem }
    task.pending = true
    task.message = '正在调整计划。' + reason
    return true
  }
  function context() {
    state.requests++
    const changes = memory.apply([], task.observation, task.survey)
    if (changes.length) emit('memory', { message: '整理过期线索', changes })
    const query = [task.command, state.strategy?.current, handoff].filter(Boolean).join(' ')
    const info = { ...snapshot(), ...memory.context(query, task.observation, task.survey),
      skillAvailable: skills?.current?.id, avoid: state.signatures.slice(-3) }
    delete info.original
    changeLog = []
    return info
  }
  function propose(decision, id) {
    const ordersToCheck = decision.skill ? [decision.skill] : decision.steps.map(s => s.skill ?? s)
    if (ordersToCheck.some(s => !permitted(s, task.protection))) return '计划违反玩家限制，请根据原话调整。'
    if (!task.protection?.overnight && ordersToCheck.some(s => s.kind === 'survive_night')) {
      return '仅在玩家明确指示过夜时使用 survive_night。'
    }
    if (!state.locked) {
      const [only] = decision.steps
      let proposed = parseCheck(decision.check)
      if (!required.length && decision.steps.length === 1) {
        if (only.kind === 'scan') proposed = { kind: 'scanned', target: only.target }
        else if (only.kind === 'gather' && only.bestEffort) proposed = { kind: 'inventory_delta', item: only.item, count: 1 }
        else if (only.finish && !proposed) proposed = { kind: 'work_finished', action: only.kind, target: only.target }
      }
      const check = goalCheck(required, proposed)
      if (check?.of?.length > 8) return '合并原始条件后超过 8 项，请精简重复条件。'
      task.check = check
      if (!task.check && (decision.skill || only?.kind === 'skill' || decision.recallOnly || decision.strategy || decision.steps.length > 1)) {
        return '请为原指令提供可核验的完整 check。'
      }
      task.goal = task.command
      state.locked = true
    }
    if (state.stagnant >= 2 && decision.steps.some(step => state.signatures.includes(signature([step])))) {
      return '相同动作反复未取得进展，请换一种策略。'
    }
    if (state.stagnant >= 2 && [decision.skill, ...decision.steps.map(s => s.skill)].some(s => s && state.lastFailedSkill === JSON.stringify(s))) {
      return '该技能已经停滞，请改用其他技能或原子操作。'
    }
    const already = triggered(decision.strategy?.trigger, task.observation, 0)
    if (already && !decision.recallOnly) return '策略条件已满足，请更新方案和触发条件。' + already
    changeLog = memory.apply(decision.memory, task.observation, task.survey)
    // Do not restart a previous plan's trigger when the model omits strategy.
    const strategy = decision.strategy ?? (state.strategy && { ...state.strategy, trigger: '' })
    state.strategy = summarize(strategy, decision.message)
    requestId = id
    planStart = state.batches
    orders = decision.steps.slice()
    skill = decision.skill
    skillRounds = 0
    handoff = undefined
    emit('strategy', { message: state.strategy.current, journey: snapshot() })
    if (decision.recallOnly) {
      state.attempts++
      handoff = '已检索，请依据 recalled 和当前快照继续规划。'
    }
  }

  function accept(game, result, steps, changes, before = task.observation) {
    const [step] = steps
    const progress = observeWorld(world, game, [], result, step)
    const action = signature(steps)
    for (const e of result.effects) if (e?.verified) {
      if (['gather', 'pick', 'pickup'].includes(e.kind) && e.after > e.before && e.food) evidence.add('food')
      if (e.kind === 'craft') {
        madeTools.add(e.item)
        evidence.add('materials:' + e.item)
      }
    }
    for (const [item, recipe] of Object.entries(game.recipes ?? {})) if (recipe?.materials) evidence.add('materials:' + item)
    const moved = progress.revealed > 0 || progress.newCells > 0
    const worked = result.effects.some(e => e?.verified && (e.workAfter < e.workBefore || ['place', 'scan'].includes(e.kind)))
    const waiting = step.kind === 'wait' && ['wait', 'survive_night'].includes(skill?.kind) && game.sampledAt > before.sampledAt
    const stamp = fingerprint(game)
    const improved = moved || worked || waiting || (!state.signatures.includes(action) && stamp !== fingerprint(before))
      || (changes.length > 0 && !state.previous?.includes(stamp))
    state.previous = [...(state.previous ?? []), stamp].slice(-8)
    state.signatures = [...state.signatures, action].slice(-6)
    state.stagnant = improved ? 0 : state.stagnant + 1
    state.corrections = 0
    if (improved) {
      state.attempts = 0
      if (!game.danger && game.health >= .35 && game.hunger >= .2 && game.sanity >= .15) {
        if (state.batchLimit - state.batches <= 8) state.batchLimit = Math.min(256, state.batchLimit + 24)
        if (state.requestLimit - state.requests <= 3) state.requestLimit = Math.min(48, state.requestLimit + 6)
      }
    }
    const failed = result.outcome !== 'done'
    if (failed) {
      state.failures++
      if (step.target && ['chop','mine'].includes(step.kind)) skipped.add(step.target)
    }
    memory.record({ action, day: game.day, code: result.code, detail: compact(result.detail, 75), changes: changes.slice(0, 4) })
    const updates = memory.observe(before, game, result, step, task.survey)
    if (updates.length) emit('memory', { message: '游戏回执更新工作记忆', changes: updates })
    const reason = triggered(state.strategy?.trigger, game, state.batches - planStart)
    if (state.locked && task.check && goalMet(task.check, task.initial, game, evidence)) {
      skill = undefined
      handoff = undefined
    } else if (step.kind === 'rescue') {
      handBack(result.detail || '本地避险后重新评估。')
    } else if (reason && !failed) {
      handBack('策略条件触发，' + reason + '。请评估备选方案。')
    } else if (failed || state.stagnant >= 2 || before.phase !== game.phase || skillRounds >= 16
      || (before.secondsToNight > 90 && game.secondsToNight <= 90)
      || (skill?.kind === 'explore' && result.event?.kind === 'entity_seen' && !orders.length)) {
      if (skill && (failed || state.stagnant >= 2)) state.lastFailedSkill = JSON.stringify(skill)
      handBack(failed ? result.detail || result.code : state.stagnant >= 2 ? '连续无进展，需要切换策略。'
        : '到达复查点或环境变化，请重新评估。')
    }
    return { ...progress, stagnant: state.stagnant }
  }

  function route(game, items, scope) {
    const choice = exploration(world, game, scope, items.map(item => ({ item })))
    if (!choice) return
    const watch = new Set(items)
    for (const item of items) for (const source of knowledge?.getSources(item) ?? []) {
      if (source.action === 'pick') watch.add(source.prefab)
    }
    const nearby = new Set(list(game.targets).map(t => t.prefab))
    choice.watch = [...watch].filter(p => !nearby.has(p)).slice(0, 3)
      .map(prefab => ({ kind: 'entity_seen', prefab, radius: 12 })).concat(choice.watch.filter(c => c.kind === 'new_tiles'))
    return choice
  }
  function delegate(game, request = skill) {
    const scope = { explore: game.capabilities.includes('walk_to'), adaptive: !!game.explorationBudget,
      walkBudget: game.walkRemaining ?? 0, useTools: true, craftTools: !!knowledge }
    const { kind, item, items, count } = request
    const diagnostics = { source: 'skill', delegation: skill }
    let step, choice
    if (kind === 'survive_night') {
      if (game.day > task.initial.day && game.health > 0) return { done: true, reason: '已等到次日。' }
      const choice = lighting(game, task.protection, task.result)
      if (!choice) return { reason: '请更新游戏端后再使用守夜技能。' }
      if (choice.prepare) return delegate(game, { kind: 'prepare', item: choice.prepare, count: 1 })
      if (choice.done) return choice
      if (!choice.step) return { reason: choice.reason }
      diagnostics.lighting = choice.reason
      step = choice.step
    } else if (kind === 'wait') {
      const nextDay = skill.until === 'day' && flatten(task.check).some(c => c.kind === 'survive' && !passed(c))
      if (game.phase === skill.until && !nextDay) return { done: true, reason: '已进入目标阶段。' }
      if (!game.inLight && game.phase === 'night') return { reason: '夜间没有照明，无法等待。' }
      step = { kind: 'wait', seconds: 10 }
    } else if (kind === 'prepare') {
      const recipe = game.recipes?.[item]
      if (!recipe?.known) return { reason: '角色没有此配方。' }
      if (recipe.kind === 'place' ? evidence.has('place:' + item) : game.inventory?.[item] >= count) return { done: true, reason: '准备阶段已完成。' }
      const data = recipe.kind === 'place' ? { ...game, recipes: { ...game.recipes, [item]: { ...recipe, kind: 'craft' } } } : game
      const a = planAcquisition({ game: data, root: item, scope, world, knowledge, skipped, madeTools })
      const { state: local, work } = a
      diagnostics.acquisition = { root: item, active: a.item, chain: a.chain, unavailable: a.rejected, search: a.search }
      if (work?.step) {
        step = work.step
        diagnostics.work = work.route
      } else if (skills?.current && recipe.kind === 'craft') {
        step = interpretSkill(skills.current.definition, a.item, local).step
        diagnostics.skill = { id: skills.current.id, version: skills.current.version }
      } else if (local.craft) step = { kind: a.item === item ? recipe.kind : 'craft', item: a.item }
      else if (local.visible) step = { kind: 'gather', item: local.visible.item, count: local.visible.targetTotal }
      if (step?.kind === 'walk_to' || !step) choice = local.explore
    } else {
      if (kind === 'collect' && game.inventory?.[item] >= count) return { done: true, reason: '已达到采集数量。' }
      if (kind === 'explore' && items.some(i => game.resourceCounts?.[i] || list(game.targets).some(t => t.prefab === i))) {
        return { done: true, reason: '附近已有目标线索。' }
      }
      const visible = game.resourceCounts?.[item] ?? 0
      if (visible > 0) step = { kind: 'gather', item, count: Math.min(count, (game.inventory?.[item] ?? 0) + visible) }
      else choice = route(game, items ?? [item], scope)
    }
    if (choice) {
      diagnostics.exploration = choice
      step = { kind: 'walk_to', target: choice.chosen.id, maxSeconds: choice.maxSeconds, ...(choice.watch.length && { stopWhen: choice.watch }) }
    }
    if (!step) return { reason: '本地技能当前没有可行步骤，请检查工具、路线或采用替代方案。' }
    skillRounds++
    return { step, diagnostics, message: state.strategy.current }
  }

  function next() {
    if (complete()) return { status: 'done', message: '已逐项核验原始目标。' }
    if (elapsed() >= 30 * 60_000 || state.batches >= state.batchLimit) return { ...blocked('已到任务总时限或动作上限。'), code: 'budget' }
    if (task.observation.travelStopped === 'dusk' || task.observation.travelStopped === 'night') return blocked('已到玩家指定的停止时间。')
    if (state.stagnant >= 6 || state.attempts >= 5) return { ...blocked('多次调整仍未取得进展，已停止。'), code: 'stalled' }
    while (skill || orders.length) {
      if (!skill) {
        const order = orders.shift()
        if (order.kind !== 'skill') {
          const step = refreshFrontier(order, task.observation)
          return { step, requestId, message: state.strategy.current,
            diagnostics: { source: 'model', ...(step !== order && { replacedFrontier: order.target }) } }
        }
        skill = order.skill
        skillRounds = 0
      }
      const local = delegate(task.observation)
      if (local.step) return { ...local, requestId }
      if (local.done && orders.length) {
        skill = undefined
        continue
      }
      if (!local.done || !skillRounds) state.attempts++
      handBack(local.reason)
    }
    if (state.requests >= state.requestLimit) return { ...blocked('已到本次任务的模型请求上限。'), code: 'model_budget' }
  }
  return { snapshot, context, accept, next, propose, complete, retry, save, handBack,
    countDispatch() { state.batches++ }, elapsed }
}
