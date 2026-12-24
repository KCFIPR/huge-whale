// Build a historical view from the selected session only. Never mix today's
// learned knowledge into an older decision or attribute a dispatch as a result.
const list = value => Array.isArray(value) ? value : []
const stopped = new Set(['failed', 'blocked', 'cancelled', 'interrupted', 'expired'])
const names = {
  fire: '火焰', dark: '黑暗', low_fuel: '营火燃料不足', dusk_light: '临近夜晚', hot: '过热', cold: '失温',
  hunger: '饥饿', injury: '失血', threat: '敌对生物', camp_close: '离营火过近',
  torch: '火把', cutgrass: '干草', twigs: '树枝', flint: '燧石', axe: '斧头', pickaxe: '镐子',
  campfire: '营火', berries: '浆果', carrot: '胡萝卜', seeds: '种子',
  log: '原木', rocks: '石头', sapling: '树苗', twiggytree: '枝条树', twiggy_nut: '多枝树种',
  rock1: '岩石', rock2: '含金岩石', grass: '草丛', nitre: '硝石', goldnugget: '金块',
}
const verbs = { wait: '等待观察', equip: '装备', craft: '制作', mine: '采矿', chop: '砍伐', dig: '挖掘', pick: '采摘',
  pickup: '拾取', gather: '采集', walk_to: '探索', walk: '移动', scan: '扫描', place: '建造', eat: '食用',
  rescue: '紧急避险', fuel: '添柴', escape: '远离危险', warm: '靠近热源', stand_back: '退到营火旁' }
const modes = { player_visible: '玩家可见', full: '完整知识库', snapshot_only: '仅现场快照' }
const confidence = { disputed: '暂停复用', repeated: '重复确认', observed: '已观察' }
const trialStops = { declined: '模型放弃试验', changed: '试验目标或条件已改变', invalid_hypothesis: '来源选择格式无效',
  other_drops: '完整掉落中没有所需材料', inconclusive: '缺少能确认来源的掉落证据', interrupted: '试验被中断',
  timeout: '来源选择超时', model_unavailable: '模型不可用', request_failed: '来源选择请求失败' }
const item = id => names[id] ?? id ?? ''
const amounts = counts => Object.entries(counts ?? {}).map(([key, n]) => item(key) + ' ×' + n).join('、')
const describe = step => [verbs[step.kind] ?? step.kind, item(step.item ?? step.prefab)].filter(Boolean).join(' ')
const relation = (prefab, product) => prefab === product ? item(product) : item(prefab) + ' → ' + item(product)

function route(plan, result, ended) {
  const row = plan?.detail ?? {}
  const receipt = result?.detail
  const steps = list(row.steps ?? row.plan?.steps)
  const effects = list(receipt?.effects).filter(e => e?.verified === true)
  const source = row.work?.source ?? row.trial?.prefab
  const actions = steps.length ? steps : effects
  const title = actions.map(step => {
    if (step.kind === 'walk_to') return '探索 ' + (step.target ?? '')
    if (source && ['chop', 'mine'].includes(step.kind)) return describe({ ...step, prefab: source })
    return describe(step)
  }).join(' → ') || row.reason || '动作回执'
  const lines = []
  if (row.lighting) lines.push(row.lighting)
  if (receipt?.event?.kind === 'rescue') {
    const { before, actions } = receipt.event
    const hit = before?.lastHit
    if (hit) lines.push('伤害 ' + item(hit.cause) + (hit.source ? ' / ' + item(hit.source) : '') + ' −' + Number(hit.loss).toFixed(1))
    if (before?.flame) lines.push('附近火源 ' + item(before.flame.prefab))
    if (Number.isFinite(before?.temperature)) lines.push('体温 ' + before.temperature.toFixed(1))
    for (const action of list(actions)) {
      const [kind, item] = String(action).split(' ')
      lines.push(describe({ kind, item }))
    }
    lines.push(receipt.event.success ? '已脱险并复查' : '需要接管')
  }
  const state = receipt?.observation?.survival
  if (Number.isFinite(state?.camp?.fuelSeconds)) lines.push('营火约 ' + state.camp.fuelSeconds + ' 秒')
  if (Number.isFinite(state?.torchSeconds)) lines.push('手持火把约 ' + state.torchSeconds + ' 秒')
  if (row.acquisition?.active && row.acquisition.active !== row.acquisition.root) {
    lines.push('先准备' + item(row.acquisition.active))
  }
  if (row.trial) lines.push(row.trial.basis === 'observed' ? '复验经验' : '试验来源')
  if (row.exploration && list(row.deficits).length) lines.push('寻找' + row.deficits.map(d => item(d.item)).join('、'))
  if (row.work?.expected && steps.some(s => s.kind === row.work.action || ['mine', 'chop', 'dig'].includes(s.kind))) {
    lines.push('预计 ' + item(row.work.item) + ' ×' + row.work.expected)
  }
  for (const effect of effects) {
    if (effect.sourceDrops && amounts(effect.sourceDrops)) lines.push('确认掉落 ' + amounts(effect.sourceDrops))
    else if (effect.finished) lines.push('作业完成')
    if (effect.distance) lines.push(Number(effect.distance).toFixed(1) + ' 单位')
  }
  if (receipt?.progress?.revealed) lines.push('揭示 ' + receipt.progress.revealed + ' 格')
  for (const delta of list(receipt?.changes)) lines.push(item(delta.item) + ' ' + delta.before + ' → ' + delta.after)
  if ((!lines.length || stopped.has(receipt?.outcome)) && receipt?.detail) lines.push(receipt.detail)
  return { title, text: lines.join(' · '), event: result?.id ?? plan.id,
    status: receipt?.outcome ?? (ended ? 'unknown' : 'pending') }
}

function summarize(events) {
  const first = events.find(e => e.kind === 'started')?.detail ?? {}
  const end = events.find(e => e.kind === 'finished')
  const final = end?.detail ?? {}
  const stats = final.evidence ?? {}
  const hits = new Map(), issues = new Map(), learned = new Map(), plans = new Map()
  const path = [], repairs = []
  const hit = (title, text, event) => {
    const key = title + '|' + text
    if (!hits.has(key)) hits.set(key, { title, text, event })
  }
  const issue = (title, text, event) => issues.set(title + '|' + text, { title, text, event })
  let mode, build, requests = 0, trial
  for (const { id, kind, detail: row } of events) {
    if (kind === 'request') requests++
    const facts = row.knowledge ?? row.input?.knowledge
    mode ??= modes[facts?.mode]
    build ??= facts?.build
    const recipe = facts?.recipe
    if (recipe?.known && recipe.ingredients) hit('角色配方', item(recipe.id) + ' ← ' + amounts(recipe.ingredients), id)
    if (kind === 'finished' && stopped.has(row.status)) {
      for (const material of list(facts?.materials)) {
        for (const source of list(material.candidates)) {
          const tool = source.requires && !source.equippedTool ? '未装备可用工具' : ''
          hit('结束时可见', [relation(source.prefab, material.item), verbs[source.action],
            source.authorized === false ? '动作未授权' : tool].filter(Boolean).join(' · '), id)
        }
        if (!list(material.candidates).length && list(material.possible).length) {
          hit('仅有静态线索', item(material.item) + ' · 结束时未见' + material.possible.map(s => item(s.prefab)).join('、'), id)
        }
        for (const prior of list(material.observed)) {
          hit('历史观察', [relation(prior.prefab, material.item), verbs[prior.action], confidence[prior.confidence],
            '确认 ' + prior.confirmed + ' 次'].filter(Boolean).join(' · '), id)
        }
      }
    }
    if (kind === 'plan' || kind === 'finished') {
      const skill = row.skill ?? row.evidence?.skill
      if (skill?.id) hit(skill.source === 'reuse' ? '复用技能' : '生成技能', skill.id + ' v' + skill.version, id)
      if (row.work) hit('静态来源', item(row.work.source) + ' → ' + item(row.work.item) + ' · ' + item(row.work.tool), id)
      if (row.trial) {
        const t = row.trial
        trial = t.basis === 'observed' ? '复验经验' : '模型选源'
        hit(t.basis === 'observed' ? '复用经验' : '模型假设',
          item(t.prefab) + ' → ' + item(t.item) + (t.prior ? ' · 此前确认 ' + t.prior.confirmed + ' 次' : ''), id)
      }
      for (const rejected of list(row.acquisition?.unavailable)) {
        if (rejected.message) issue('排除路线', rejected.message, id)
      }
    }
    if (kind === 'plan') {
      const replaced = plans.get(row.replaced)
      if (replaced && !replaced.result) replaced.result = { id, detail: { outcome: 'interrupted', detail: '被本地避险打断' } }
      const batch = { plan: { id, detail: row } }
      path.push(batch)
      if (row.actionId) plans.set(row.actionId, batch)
    }
    if (kind === 'result') {
      const batch = plans.get(row.planId ?? row.actionId)
      const result = { id, detail: row }
      if (batch) batch.result = result
      else path.push({ result })
      for (const e of list(row.effects)) {
        if (e?.verified === true && e.prefab && ['pick', 'pickup'].includes(e.action) && e.after > e.before) {
          hit('现场采集', relation(e.prefab, e.item) + ' · ' + verbs[e.action], id)
        }
      }
      for (const update of list(row.learning)) {
        const key = [update.action, update.prefab, update.item, update.stage, update.season].join('|')
        const season = ({ autumn: '秋', winter: '冬', summer: '夏', spring: '春' })[update.season]
        const observed = update.code === 'inventory_gain' ? '入包' : update.code === 'source_drop' ? '掉落' : '反例'
        learned.set(key, { title: relation(update.prefab, update.item), event: id,
          text: [verbs[update.action], season, update.stage && '阶段 ' + update.stage,
            '最近' + observed + (update.quantity > 0 ? ' ×' + update.quantity : ''), confidence[update.confidence],
            '累计确认 ' + update.confirmed + ' 次', '反例 ' + update.contradicted + ' 次'].filter(Boolean).join(' · '),
          warning: update.confidence === 'disputed' })
      }
      if (stopped.has(row.outcome)) issue('动作中断', row.detail || row.code || row.outcome, id)
    }
    if (kind === 'decision') {
      const changes = list(row.repairs)
      if (changes.length) {
        const warnings = changes.filter(c => c.warning).length
        const title = row.failure ? '修复后仍未通过' : warnings ? '已处理，含可选字段降级' : '本地修复通过'
        repairs.push({ title, text: changes.map(c => c.field + ' · ' + c.detail).join(' / '),
          warning: !!row.failure || warnings > 0, event: id })
      }
      if (row.problem) {
        const p = row.problem
        issue('格式错误' + (p.attempt > 1 ? ' · 连续 ' + p.attempt + ' 次' : ''), p.field + ' · ' + p.reason, id)
      } else if (row.failure || (row.validation && row.validation !== 'accepted')) {
        issue('模型返回', row.failure ?? row.validation, id)
      }
    }
    if (kind === 'skill_store' && row.status && row.status !== 'saved') {
      const message = { trial_rejected: '本次未通过验收，未保存新技能', superseded: '已有更新版本',
        unavailable: '技能库不可用', write_failed: '技能写入失败' }
      issue('技能保存', message[row.status] ?? row.status, id)
    }
  }
  if (first.scope?.trials === false) trial = '试验已关闭'
  else if (stats.trial?.outcome === 'source_drop') trial = '试验已确认掉落'
  else if (stats.trial?.outcome === 'other_drops') trial = '试验出现反例'
  else if (first.scope?.trials && end && !trial) trial = stats.hypothesisAttempts ? '未执行试验' : '未触发试验'
  const trialStop = trialStops[stats.trial?.outcome]
  if (trialStop) issue('来源试验', trialStop, end.id)
  if (stopped.has(final.status)) {
    const missing = list(stats.deficits ?? final.deficits).map(d => item(d.item) + ' ×' + d.missing)
    issue('停止原因', [final.message || final.code, final.code && final.message && final.code,
      missing.length && !final.message?.includes('缺少') ? '缺少 ' + missing.join('、') : ''].filter(Boolean).join(' · '), end.id)
  }
  return { id: events[0].commandId, title: first.command || final.goal || '历史指令',
    status: final.status ?? 'pending', at: events[0].at, command: events[0].id, last: events.at(-1).id,
    message: final.message ?? events.at(-1).subtitle, mode, build, trial, repairs,
    requests: stats.modelRequests ?? requests, seconds: stats.gameSeconds, tiles: stats.newTiles,
    path: path.map(({ plan, result }) => route(plan, result, !!end)),
    hits: [...hits.values()], issues: [...issues.values()], learned: [...learned.values()] }
}

export function dstTasks(events) {
  const groups = new Map()
  for (const event of events) {
    if (!event.commandId) continue
    if (!groups.has(event.commandId)) groups.set(event.commandId, [])
    groups.get(event.commandId).push(event)
  }
  return [...groups.values()].map(summarize)
}
