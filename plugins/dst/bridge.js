import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { compact, goalMet } from './decision.js'
import { createJourney } from './journey.js'
import { permitted, protectionFor, risks } from './survival.js'
import { openJournal } from './journal.js'
import { autonomousStart, autonomousTime, createAgent, validSample } from './agent.js'

const bodyLimit = 64 * 1024
const candidateTime = 45_000
const roundTime = 130_000
const outcomes = new Set(['done', 'failed', 'interrupted', 'expired'])
const finishText = {
  context_limit: '本轮必要信息超过上下文预算，已停止。',
  timeout: '模型响应超时', request_failed: '模型调用失败', invalid_plan: '模型没有返回有效计划',
  model_unavailable: 'dsh 未选定可用模型', response_too_large: '模型回复超过长度限制',
}
const validId = value => typeof value === 'string' && /^[\w.-]{1,100}$/.test(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const targetKinds = { cook: 'fuel', take: 'open', store: 'open', retreat: 'attack' }
const eventKinds = new Set(['entity_seen', 'new_tiles', 'water', 'dusk', 'night', 'walk_limit', 'rescue'])

function invalidAction(steps, observation) {
  const targets = Array.isArray(observation.targets) ? observation.targets : []
  return steps.find(step => {
    if (Array.isArray(observation.capabilities) && !observation.capabilities.includes(step.kind)) return true
    if (step.stopWhen?.some(condition => condition.kind === 'new_tiles') && !Number.isFinite(observation.exploredMap?.seen)) return true
    if (step.kind === 'walk') return !Array.isArray(observation.walkDirections) || !observation.walkDirections.includes(step.direction)
    if (step.kind === 'walk_to') {
      const map = observation.exploredMap
      const candidates = step.target.startsWith('r:') ? map?.waypoints : map?.frontiers
      return !Array.isArray(candidates) || !candidates.some(target => target?.id === step.target)
    }
    if (step.target === undefined) return false
    return !targets.some(target => target?.id === step.target
      && (step.kind === 'approach' || target.kind === (targetKinds[step.kind] ?? step.kind)))
  })
}

function send(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

function parseChat(chat) {
  if (!Array.isArray(chat)) return []
  return chat.slice(-12).flatMap(entry => {
    const speaker = compact(entry?.speaker, 60)
    const text = compact(entry?.text, 300)
    const channel = entry?.channel === 'whisper' ? 'whisper' : 'public'
    const receivedAt = typeof entry?.receivedAt === 'number' && Number.isFinite(entry.receivedAt) ? entry.receivedAt : undefined
    return speaker && text && validId(entry.id) ? [{ id: entry.id, speaker, text, channel, ...(receivedAt === undefined ? {} : { receivedAt }) }] : []
  })
}

function parseResult(value) {
  if (!validId(value.planId) || !outcomes.has(value.outcome) || !object(value.observation)) return null
  return {
    planId: value.planId, outcome: value.outcome, code: compact(value.code, 48),
    detail: compact(value.detail, 160),
    effects: Array.isArray(value.effects) ? value.effects.slice(0, 24) : [],
    event: object(value.event) && eventKinds.has(value.event.kind) ? value.event : undefined,
    observation: value.observation, chat: parseChat(value.chat),
  }
}

function sameState(before, after) {
  for (const field of ['inventory', 'equipment']) {
    const first = before?.[field] ?? {}
    const second = after?.[field] ?? {}
    if (Object.keys(first).length !== Object.keys(second).length
      || Object.keys(first).some(item => first[item] !== second[item])) return false
  }
  return true
}

function inventoryChanges(before, after) {
  const previous = before?.inventory ?? {}
  const current = after?.inventory ?? {}
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])].flatMap(item => {
    const oldCount = previous[item] ?? 0
    const newCount = current[item] ?? 0
    return oldCount !== newCount ? [{ item, before: oldCount, after: newCount }] : []
  })
}

export async function startBridge({ port, token, timeoutMs = 90_000, decide, generateSkill, proposeSource, skills, knowledge, atlas, record, memory, journalDir, log = () => {} }) {
  const journal = await openJournal(journalDir, log)
  const expected = Buffer.from(token)
  const bridgeId = randomUUID()
  const tasks = new Map()
  const histories = new Map()
  let active
  let flight
  let savingSkill
  let closed = false
  let writes = Promise.resolve()

  function report(task, type, fields = {}) {
    const event = { version: 2, sessionId: task.sessionId, worldId: task.worldId, commandId: task.id, type, at: Date.now(), ...fields }
    writes = writes.then(() => record?.(event)).catch(error => log('record', error))
  }

  function remember(event) {
    writes = writes.then(() => memory?.(event)).catch(error => log('memory', error))
  }

  function finish(task, status, message, extra = {}) {
    if (task.finished) return
    task.finished = true
    if (extra.code === 'threat' || extra.code === 'fire') task.survey?.hazard(task.observation)
    void atlas?.flush()
    task.status = status
    task.message = message
    task.plan = undefined
    if (active === task) active = undefined
    if (flight?.task === task) {
      flight.collect?.()
      flight.controller.abort()
    }
    if (task.command) {
      const history = histories.get(task.sessionId) ?? []
      history.push({ command: task.command, status, message, goal: task.goal, privateContext: task.privateContext })
      if (history.length > 6) history.shift()
      histories.set(task.sessionId, history)
      if (histories.size > 32) histories.delete(histories.keys().next().value)
    }
    const agent = task.agent
    if (task.journey) {
      const resumable = status === 'paused' || risks.has(extra.code) || ['bridge_connection', 'shutdown', 'manual_input', 'unsafe'].includes(extra.code)
      journal.save(task, resumable)
      task.resumable = resumable
      extra = { ...extra, journey: task.journey.snapshot(), check: task.check, resumable }
      task.journey = undefined
    }
    if (agent) {
      const evidence = agent.evidence()
      if (status === 'expired' && evidence.deficits.length && !message.includes('缺少')) {
        message += ' 缺少 ' + evidence.deficits.map(({ item, missing }) => `${item} ×${missing}`).join('、') + '。'
        task.message = message
      }
      report(task, 'finished', { status, message, goal: task.goal, check: task.check, evidence, ...extra })
      if (evidence.skill && skills) {
        const save = agent.save(status, extra.code ?? status)
        if (save) {
          savingSkill = save
          void save.finally(() => {
            if (savingSkill === save) savingSkill = undefined
            launch()
          }).catch(error => log('save-skills', error))
          writes = writes.then(async () => {
            const state = await save
            await record?.({ version: 2, sessionId: task.sessionId, commandId: task.id, type: 'skill_store',
              at: Date.now(), status: state, skill: evidence.skill })
          }).catch(error => log('save-skills', error))
        }
      }
      task.agent = task.observation = task.initial = task.result = undefined
    } else {
      report(task, 'finished', { status, message, goal: task.goal, ...extra })
    }
    remember({ type: 'ended', runId: task.id, at: Date.now(), result: message || status })
  }

  function publicReply(task, id, text) {
    if (!text || task.privateContext || !task.chat.length || task.previous.some(turn => turn.privateContext)) return
    task.say = { id, text }
    task.speech.set(id, text)
  }

  function ready(task, steps, message, details = {}) {
    const plan = { id: randomUUID(), steps, reason: message, availableUntil: Date.now() + candidateTime, ...details }
    task.status = 'ready'
    task.message = message
    task.plan = plan
    task.deadline = plan.availableUntil
    report(task, 'plan', { requestId: plan.requestId, actionId: plan.id, goal: task.goal, check: task.check,
      steps, reason: message, ...(task.agent || task.journey ? { ...plan.diagnostics, observation: task.observation } : {}),
      ...(task.journey && { journey: task.journey.snapshot() }) })
    journal.save(task)
  }

  function launch() {
    const task = active
    if (closed || !task || task.finished || !task.pending) return
    const agent = task.agent
    const journey = task.journey
    if (journey) {
      const local = journey.next()
      if (local?.status) return finish(task, local.status, local.message, { code: local.code })
      if (local?.step) {
        if (permitted(local.step, task.protection) && !invalidAction([local.step], task.observation)) {
          task.pending = false
          return ready(task, [local.step], local.message, { requestId: local.requestId, diagnostics: local.diagnostics })
        }
        const reason = '最新快照已不支持 ' + local.step.kind + '，已取消后续步骤。'
        if (!journey.retry(reason, 'invalid_action')) return finish(task, 'blocked', reason, { code: 'repair_limit' })
        return launch()
      }
    }
    const next = agent?.next(task.observation)
    if (next && !next.generate) {
      task.pending = false
      if (next.status) return finish(task, next.status, next.message, { code: next.code, ...next.diagnostics })
      if (invalidAction([next.step], task.observation)) {
        return finish(task, 'blocked', '动作或目标在这份游戏快照中不可用。', { code: 'invalid_action', invalid: next.step })
      }
      return ready(task, [next.step], next.message, { sampledAt: next.sampledAt, maxAge: next.maxAge,
        rule: next.rule, diagnostics: next.diagnostics, followsModelWait: task.followsModelWait })
    }
    if (flight || (next?.generate && savingSkill)) return
    task.pending = false
    task.status = task.result ? 'reviewing' : 'planning'
    const controller = new AbortController()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([controller.signal, timeout])
    const requestId = randomUUID()
    const startedAt = Date.now()
    const correction = task.planCorrection
    task.planCorrection = undefined
    const input = next?.input ?? {
      command: task.command, mode: task.mode, character: task.character, game: task.observation,
      knowledge: knowledge?.context(task.observation, { command: task.command, item: task.check?.item }),
      chat: task.chat, previous: task.previous, goal: task.goal, check: task.check, initialInventory: task.initial.inventory,
      result: task.result && { outcome: task.result.outcome, code: task.result.code,
        detail: task.result.detail, effects: task.result.effects, event: task.result.event, steps: task.lastSteps },
      ...(journey && { journey: journey.context() }),
      ...(correction ? { correction } : {}),
      ...(task.formatNotes?.length && { formatNotes: task.formatNotes }),
    }
    const purpose = agent ? agent.beginRequest(next.hypothesis) : correction ? 'plan_repair' : undefined
    if (!agent) report(task, 'request', { requestId, input, phase: task.status, purpose })
    journal.save(task)
    const job = { task, controller }
    flight = job
    job.finished = (async () => {
      const trace = {}
      try {
        if (agent) {
          let calledAt
          trace.onCall = () => {
            if (calledAt !== undefined || signal.aborted || task.finished) return
            calledAt = Date.now()
            report(task, 'request', { requestId, input, phase: task.status, purpose })
          }
          job.collect = () => {
            if (calledAt === undefined) return
            agent.collectModel(trace, Date.now() - calledAt)
            calledAt = undefined
          }
          let raw
          try {
            const generate = next.hypothesis ? proposeSource : generateSkill
            if (generate) raw = await generate(input, signal, trace)
            else trace.failure = 'model_unavailable'
          } catch (error) {
            trace.failure = timeout.aborted ? 'timeout' : 'request_failed'
            if (!signal.aborted) log('model', error)
          }
          if (closed || task.finished || active !== task) return
          job.collect()
          const failure = timeout.aborted ? 'timeout' : trace.failure
          const validated = next.hypothesis ? agent.acceptHypothesis(raw, failure) : agent.acceptDefinition(raw, failure)
          report(task, 'decision', { requestId, elapsedMs: Date.now() - startedAt, purpose,
            ...trace, onCall: undefined, raw: trace.raw ?? raw, validation: validated.error ?? 'accepted',
            definition: validated.definition, candidate: validated.candidate })
          if (!next.hypothesis && ['model_unavailable', 'request_failed', 'timeout'].includes(failure)) {
            return finish(task, 'failed', finishText[failure], { code: failure })
          }
          task.followsModelWait = true
          task.pending = true
          return
        }
        // Raw survey IDs are evidence, never additional action targets.
        let prompt = input
        if (input.game?.exploredMap?.survey) {
          const { survey, ...exploredMap } = input.game.exploredMap
          prompt = { ...input, game: { ...input.game, exploredMap } }
        }
        const decision = await decide(prompt, signal, trace)
        if (closed || task.finished || active !== task || controller.signal.aborted) return
        const failure = timeout.aborted ? 'timeout' : trace.failure ?? (decision ? undefined : 'invalid_plan')
        const problem = failure === 'invalid_plan' && trace.problem
        if (problem) {
          const same = correction?.field === problem.field && correction?.code === problem.code
          problem.attempt = same ? (correction.attempt ?? 1) + 1 : 1
          if (same) problem.reason += ' 同一字段仍有错误，请按根对象示例重写，省略不必要字段。'
        }
        report(task, 'decision', { requestId, elapsedMs: Date.now() - startedAt, purpose, ...trace, failure, decision })
        if (problem?.attempt >= 3) {
          return finish(task, 'failed', '同一格式错误连续出现三次，已停止重试。' + problem.field + ' ' + problem.reason,
            { code: 'repeated_format_error', validation: problem.field })
        }
        if (journey && ['invalid_plan', 'timeout', 'request_failed', 'response_too_large'].includes(failure)) {
          const reason = problem ? problem.reason : (finishText[failure] ?? failure) + ' ' + (trace.validation ?? '')
          if (journey.retry(reason, trace.validation ?? failure, problem || undefined)) return
        }
        if (!journey && failure === 'invalid_plan' && task.mode !== 'chat' && !task.planRepaired) {
          task.planRepaired = true
          task.planCorrection = problem || { field: trace.validation ?? 'response' }
          task.pending = true
          task.message = '模型正在修正回复格式。'
          return
        }
        if (failure) {
          const message = problem?.reason ?? finishText[failure] ?? finishText.invalid_plan
          const validation = failure === 'invalid_plan' ? trace.validation : undefined
          return finish(task, 'failed', validation ? `${message}（${validation}）` : message, { code: failure, validation })
        }
        if (!journey && (decision.skill || decision.recallOnly || decision.steps?.some(s => ['wait', 'skill'].includes(s.kind)))) {
          return finish(task, 'blocked', '当前入口不支持长程任务，请更新游戏端后使用发消息。')
        }
        if (task.bestEffort && task.result?.code === 'available_gathered'
          && goalMet(task.check, task.initial, task.observation, task.verifiedEffects)) {
          return finish(task, 'done', decision.status === 'done' ? decision.message : task.result.detail)
        }
        if (decision.status === 'done') {
          const check = task.check ?? decision.check
          const verified = check ? goalMet(check, task.initial, task.observation, task.verifiedEffects) : task.result && task.hasEvidence
          if (!verified && journey?.retry('原始目标尚未核验，请继续或说明阻塞原因。', 'check')) return
          if (!verified) return finish(task, 'blocked', '现有游戏状态无法证实目标已达成。')
        }
        if (journey && decision.status === 'blocked' && task.result && !task.askedAlternative) {
          task.askedAlternative = true
          if (journey.retry('请检查尚未尝试的替代方案，确实不可行时说明原因。', 'alternative')) return
        }
        if (decision.status !== 'plan') {
          publicReply(task, requestId, decision.channelReply)
          return finish(task, decision.status, decision.message)
        }
        if (task.mode === 'chat') return finish(task, 'clarify', '请发送明确的执行指令来操作角色。')
        if (task.observation.travelStopped === 'dusk' || task.observation.travelStopped === 'night') {
          return finish(task, 'blocked', task.result?.detail || '已到这条指令的停止时间。')
        }
        if (!journey && task.noProgress >= 2) return finish(task, 'blocked', task.result.detail || '重复执行未取得进展。')
        const invalid = invalidAction(decision.steps.filter(s => s.kind !== 'skill'), task.observation)
        if (journey) {
          const issue = invalid ? '动作不可用：' + invalid.kind + ' ' + (invalid.target ?? '') + '。请检查 capabilities 和目标列表。'
            : journey.propose(decision, requestId)
          if (issue) {
            if (journey.retry(issue, invalid ? 'invalid_action' : 'strategy')) return
            return finish(task, 'blocked', issue, { code: 'repair_limit', invalid })
          }
          task.formatNotes = trace.repairs?.filter(r => r.warning).slice(0, 4).map(({ field, detail }) => ({ field, detail }))
          publicReply(task, requestId, decision.channelReply)
          task.pending = true
          return
        }
        if (invalid) return finish(task, 'blocked', '模型选择的动作或目标在这份游戏快照中不可用。', { invalid })
        publicReply(task, requestId, decision.channelReply)
        if (!task.goal) {
          task.goal = decision.goal
          task.check = decision.check
          const [only] = decision.steps
          if (decision.steps.length === 1 && only.kind === 'gather' && only.bestEffort) {
            task.bestEffort = true
            task.check = { kind: 'inventory_delta', item: only.item, count: 1 }
          }
        }
        // A preliminary approach does not satisfy the requested scan.
        const scanStep = decision.steps.find(step => step.kind === 'scan')
        if (scanStep && task.check?.kind !== 'scanned') task.check = { kind: 'scanned', target: scanStep.target }
        const work = decision.steps.find(step => step.finish)
        if (work && !task.check) task.check = { kind: 'work_finished', action: work.kind, target: work.target }
        ready(task, decision.steps, decision.message, { requestId })
      } catch (error) {
        if (closed || task.finished || active !== task || controller.signal.aborted) return
        const failure = timeout.aborted ? 'timeout' : 'request_failed'
        if (!timeout.aborted) log('model', error)
        report(task, 'decision', { requestId, elapsedMs: Date.now() - startedAt, ...trace, failure })
        if (!journey?.retry(finishText[failure], failure)) finish(task, 'failed', finishText[failure])
      } finally {
        if (flight === job) flight = undefined
        launch()
      }
    })()
  }

  function sweep() {
    const now = Date.now()
    if (active?.journey && active.journey.elapsed() >= 30 * 60_000) {
      finish(active, 'expired', '长程任务已到总时限。', { code: 'wall_budget' })
    } else if (active?.agent && now - active.agent.startedAt >= autonomousTime) {
      finish(active, 'expired', '自主任务已到总时限。', { code: 'wall_budget' })
    } else if (active?.deadline && now >= active.deadline) {
      finish(active, 'expired', '动作计划已超时，请重新发起指令。', { code: 'plan_timeout' })
    }
  }

  function responseFor(task, deliver = false) {
    if (deliver && task.status === 'ready') {
      task.status = 'acting'
      task.deadline = Date.now() + roundTime
      task.agent?.countDispatch()
      task.journey?.countDispatch()
      journal.save(task)
      report(task, 'dispatch', { actionId: task.plan.id, requestId: task.plan.requestId, reason: task.plan.reason,
        status: 'acting', source: task.plan.diagnostics?.source, skill: task.plan.diagnostics?.skill })
    }
    const plan = deliver && task.status === 'acting' && task.plan
      ? { id: task.plan.id, steps: task.plan.steps, reason: task.plan.reason,
        sampledAt: task.plan.sampledAt, maxAge: task.plan.maxAge } : undefined
    return { version: 2, bridgeId, commandId: task.id, status: task.status, message: task.message, say: task.say, plan,
      resumable: task.resumable, protection: task.protection }
  }

  function track(task) {
    tasks.set(task.id, task)
    if (tasks.size > 128) tasks.delete(tasks.keys().next().value)
  }

  function handle(value) {
    if (value.version !== 2 || !validId(value.sessionId) || !validId(value.commandId)) return [400, { error: 'invalid_task' }]
    if (value.bridgeId && value.bridgeId !== bridgeId) return [409, { error: 'bridge_changed' }]
    sweep()
    let task = tasks.get(value.commandId)
    if (task && task.sessionId !== value.sessionId) return [404, { error: 'unknown_task' }]
    if (value.type === 'start') {
      if (task) return [200, responseFor(task)]
      const command = compact(value.command, 400)
      if (!command || !object(value.observation) || !object(value.character) || !['execute', 'chat', 'auto', 'autonomous'].includes(value.mode)) {
        return [400, { error: 'invalid_command' }]
      }
      let autonomous
      if (value.mode === 'autonomous') {
        autonomous = autonomousStart(value.objective, value.scope)
        if (!autonomous || !validSample(value.observation)) return [400, { error: 'invalid_objective' }]
      }
      if (value.resumeOf && active) return [409, { error: 'busy' }]
      if (value.journey === true && (!Array.isArray(value.observation.capabilities) || !validSample(value.observation))) {
        return [400, { error: 'invalid_snapshot' }]
      }
      if (active) finish(active, 'cancelled', '房主发起了新指令。')
      task = { id: value.commandId, sessionId: value.sessionId, command, mode: value.mode, status: 'queued',
        initial: value.observation, observation: value.observation, character: value.character,
        chat: parseChat(value.chat), previous: [...(histories.get(value.sessionId) ?? [])],
        pending: true, noProgress: 0, receipts: new Set(), speech: new Map(), verifiedEffects: new Set() }
      task.worldId = validId(value.worldId) ? value.worldId : undefined
      task.survey = atlas?.bind(task.worldId)
      let survey
      if (autonomous) {
        task.check = autonomous.check
        task.goal = autonomous.goal
        survey = task.survey?.observe(task.initial)
        task.agent = createAgent({ ...autonomous, id: task.id, initial: task.initial, skills, knowledge, survey: task.survey })
      }
      task.privateContext = task.chat.some(message => message.channel === 'whisper')
      if (value.journey === true && ['execute', 'auto'].includes(task.mode)) {
        const restored = value.resumeOf && journal.take(value.resumeOf, task)
        if (value.resumeOf && !restored) return [409, { error: 'no_checkpoint' }]
        if (restored && object(value.confirmed)) {
          for (const [key, confirmed] of Object.entries(value.confirmed)) {
            if (confirmed === true && /^(food|(?:place|materials):[a-z0-9_]{1,60})$/.test(key)) task.verifiedEffects.add(key)
          }
        }
        task.protection = protectionFor(command)
        task.journey = createJourney(task, { skills, knowledge, restored, emit: (type, fields) => report(task, type, fields) })
      }
      if (!autonomous) survey = task.survey?.observe(task.initial)
      track(task)
      active = task
      report(task, 'started', { command, mode: task.mode, character: task.character, survey,
        ...(task.journey && { journey: task.journey.snapshot(), resumeOf: value.resumeOf, observation: task.observation }),
        ...(autonomous ? { ...autonomous, observation: task.initial, skillStoreReadable: skills?.readable } : {}) })
      remember({ type: 'started', runId: task.id, at: Date.now() })
      launch()
      return [200, responseFor(task)]
    }
    if (!task) {
      if (value.type === 'cancel') {
        task = { id: value.commandId, sessionId: value.sessionId, status: 'cancelled', finished: true }
        track(task)
        return [200, responseFor(task)]
      }
      return [404, { error: 'unknown_task' }]
    }
    if (value.type === 'status') return [200, responseFor(task, true)]
    if (value.type === 'cancel') {
      const code = task.agent || task.journey ? compact(value.code, 48) : undefined
      task.agent?.stopAt(value.sampledAt)
      finish(task, task.journey && code === 'pause' ? 'paused' : code === 'night' || code === 'wall_budget' ? 'expired' : 'cancelled',
        compact(value.reason, 140) || '玩家取消了动作。', { code })
      return [200, responseFor(task)]
    }
    if (value.type === 'channel') {
      const line = task.speech?.get(value.messageId)
      if (line !== undefined) {
        task.speech.delete(value.messageId)
        report(task, 'channel', { messageId: value.messageId, text: line, sent: value.sent === true,
          detail: compact(value.detail, 140) })
      }
      return [200, responseFor(task)]
    }
    if (value.type === 'guard') {
      if (task !== active || !task.protection || !task.journey || !/^guard\.[1-9]\d?$/.test(value.planId)
        || !risks.has(value.risk)) return [409, { error: 'invalid_guard' }]
      if (task.status === 'guarding' && task.plan.id === value.planId) return [200, responseFor(task)]
      if (task.status === 'guarding' || task.receipts.has(value.planId)
        || (value.previous && value.previous !== task.plan?.id)) return [409, { error: 'stale_guard' }]
      const replaced = task.plan?.id
      if (flight?.task === task) {
        const old = flight
        flight = undefined
        old.controller.abort()
      }
      task.pending = false
      task.planCorrection = task.say = undefined
      task.status = 'guarding'
      task.deadline = Date.now() + 45000
      task.plan = { id: value.planId, steps: [{ kind: 'rescue', item: value.risk }], reason: '本地紧急避险' }
      task.journey.countDispatch()
      const location = value.sample
      if (['fire', 'threat'].includes(value.risk) && Number.isInteger(location?.x) && Number.isInteger(location.z)) {
        task.survey?.hazard({ day: location.day ?? task.observation.day, exploredMap: location })
      }
      report(task, 'plan', { actionId: value.planId, steps: task.plan.steps, source: 'guard', replaced,
        reason: task.plan.reason, risk: value.risk, sample: value.sample, journey: task.journey.snapshot() })
      journal.save(task)
      return [200, responseFor(task)]
    }
    if (value.type !== 'result') return [400, { error: 'invalid_event' }]
    const result = parseResult(value)
    if (!result) return [400, { error: 'invalid_result' }]
    if (task.receipts.has(result.planId)) return [200, responseFor(task)]
    if (task.journey && (!Array.isArray(result.observation.capabilities) || !validSample(result.observation)
      || result.observation.sampledAt < task.observation.sampledAt)) return [409, { error: 'stale_observation' }]
    if (task.finished || !['acting', 'guarding'].includes(task.status) || task.plan?.id !== result.planId) return [409, { error: 'stale_result' }]
    if (task.status === 'guarding') {
      // The game's encoder serializes empty Lua arrays as {}.
      if (object(result.event?.actions) && !Object.keys(result.event.actions).length) result.event.actions = []
      if (result.event?.kind !== 'rescue' || result.event.risk !== task.plan.steps[0].item
        || !Array.isArray(result.event.actions) || result.event.actions.length > 4
        || result.event.actions.some(a => typeof a !== 'string' || a.length > 64)
        || (result.outcome === 'done' ? result.event.success !== true
          : result.outcome !== 'interrupted' || result.event.success !== false)) {
        return [400, { error: 'invalid_guard_result' }]
      }
      if (result.outcome === 'done' && result.observation.survival?.risk) {
        result.outcome = 'interrupted'
        result.event.success = false
        result.code = 'unsafe'
        result.detail = '回执到达时角色仍有危险，请接管。'
      }
    } else if (result.event?.kind === 'rescue') return [400, { error: 'unexpected_guard_result' }]
    if (task.agent && (!validSample(result.observation) || result.observation.sampledAt < task.observation.sampledAt)) {
      return [409, { error: 'stale_observation' }]
    }
    task.receipts.add(result.planId)
    const plan = task.plan
    const sighting = result.event?.kind === 'entity_seen' && validId(result.event.target) && typeof result.event.prefab === 'string'
    if (sighting) task.verifiedEffects.add('seen:' + result.event.prefab)
    const producedEffect = sighting || result.event?.kind === 'new_tiles' || result.effects.some(effect => effect?.verified === true)
    task.hasEvidence ||= producedEffect
    for (const effect of result.effects) {
      if (effect?.verified !== true) continue
      if (effect.finished === true && effect.workBefore > 0 && effect.workAfter === 0
        && ['chop', 'mine', 'dig'].includes(effect.kind)
        && plan.steps.some(step => step.kind === effect.kind && step.target === effect.target)) {
        task.verifiedEffects.add('work:' + effect.kind + ':' + effect.target)
      }
      if (effect.kind === 'scan' && typeof effect.target === 'string') task.verifiedEffects.add('scan:' + effect.target)
      if (effect.kind === 'place' && typeof effect.item === 'string') task.verifiedEffects.add('place:' + effect.item)
    }
    task.noProgress = producedEffect || !sameState(task.observation, result.observation) ? 0 : task.noProgress + 1
    const changes = inventoryChanges(task.observation, result.observation)
    const survey = task.survey?.observe(result.observation, result)
    const learning = knowledge?.observe?.(task.observation, result, plan.steps)
    if (learning) result.learning = learning
    const progress = task.agent?.accept(result.observation,
      { ...result, fromSampledAt: plan.sampledAt, followsModelWait: plan.followsModelWait }, plan.steps[0], plan.rule)
    task.followsModelWait = false
    const previousObservation = task.observation
    task.observation = result.observation
    const journeyProgress = task.journey?.accept(result.observation, result, plan.steps, changes, previousObservation)
    task.chat = result.chat
    task.privateContext ||= result.chat.some(message => message.channel === 'whisper')
    task.result = result
    task.lastSteps = plan.steps
    task.plan = undefined
    task.deadline = undefined
    report(task, 'result', { actionId: result.planId, changes, survey, ...result,
      ...(journeyProgress && { journey: task.journey.snapshot(), progress: journeyProgress }),
      ...(progress ? { progress, skill: task.agent.skillInfo(), source: 'Lua' } : {}) })
    journal.save(task)
    remember({ type: 'decision', runId: task.id, at: Date.now(), actionId: result.planId,
      action: plan.steps.map(step => [step.kind, step.item, step.target].filter(Boolean).join(' ')).join(' → '),
      reason: plan.reason, result: result.detail || result.outcome })
    if (result.outcome === 'interrupted') finish(task, 'cancelled', result.detail || '动作被打断。', { code: result.code })
    else {
      task.pending = true
      launch()
    }
    return [200, responseFor(task)]
  }

  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/command') {
      request.resume()
      send(response, 404, { error: 'not_found' })
      return
    }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > bodyLimit) {
          request.resume()
          send(response, 413, { error: 'body_too_large' })
          return
        }
        chunks.push(chunk)
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const supplied = typeof value?.token === 'string' ? Buffer.from(value.token) : Buffer.alloc(0)
      if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
        send(response, 403, { error: 'invalid_pairing' })
        return
      }
      const [status, result] = handle(value)
      send(response, status, result)
    } catch (error) {
      if (!response.headersSent && !response.destroyed) send(response, 400, { error: 'bad_request' })
      if (!(error instanceof SyntaxError)) log('http', error)
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', error => log('listen', error))
  const timer = setInterval(sweep, 5000)
  timer.unref()
  return {
    port: server.address().port,
    async close() {
      closed = true
      clearInterval(timer)
      if (active) finish(active, 'cancelled', '饥荒插件已停用。', { code: 'shutdown' })
      const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await stopped
      await flight?.finished
      await writes
      await knowledge?.close?.()
      await atlas?.close()
      await journal.close()
    },
  }
}
