import { dstTasks } from './dst-tasks.js'
import { journeyRows } from './journey.js'
import { explorationPanel, framesFor, terrainColors } from './exploration.js'

const get = id => document.getElementById(id)
const updates = get('follow')
const selected = new URLSearchParams(location.search)
const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium' })
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const statusNames = { done: '完成', blocked: '受阻', failed: '失败', cancelled: '已取消',
  interrupted: '中断', expired: '超时', clarify: '待澄清', reply: '已回复', ignore: '略过',
  pending: '进行中', paused: '已暂停', unknown: '无回执' }
const itemNames = { torch: '火把', cutgrass: '草', twigs: '树枝', flint: '燧石', axe: '斧头', pickaxe: '鹤嘴锄',
  shovel: '铲子', log: '木头', rocks: '石头', berries: '浆果', carrot: '胡萝卜', campfire: '营火', firepit: '火坑' }
const actionNames = { gather: '采集', pickup: '拾取', pick: '采摘', chop: '砍伐', mine: '采矿',
  dig: '挖掘', craft: '制作', place: '建造', equip: '装备', unequip: '卸下', eat: '进食', fuel: '添柴', approach: '走近',
  give: '交付', open: '打开', take: '取出', store: '存入', cook: '烹饪', attack: '攻击', retreat: '撤离', scan: '扫描',
  walk: '移动', walk_to: '移动到地图目标', wait: '等待观察' }
const directionNames = { left: '向左', right: '向右', up: '向屏幕上方', down: '向屏幕下方', survey: '查看附近' }
const watchNames = { entity_seen: '发现实体', new_tiles: '揭示新地块', water: '到达水边', dusk: '黄昏',
  night: '入夜', walk_limit: '移动预算耗尽' }
const state = {
  game: selected.get('game') === 'sts2' ? 'sts2' : 'dst',
  history: selected.get('session') ?? undefined,
  tasks: true,
  event: undefined, sample: undefined, generation: 0, etag: undefined, controller: undefined,
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}

function entry(item, current, click) {
  const node = element('button', null, 'entry')
  node.type = 'button'
  if (current) node.setAttribute('aria-current', 'true')
  if (['blocked', 'failed', 'interrupted', 'expired'].includes(item.status)) node.dataset.failure = 'true'
  node.append(element('strong', item.title), element('span', item.stamp, 'stamp'))
  if (item.excerpt) node.append(element('span', item.excerpt, 'excerpt'))
  node.addEventListener('click', click)
  return node
}

function block(title, data, open = false) {
  if (data == null || data === '') return
  const container = element('details', null, 'detail-block')
  container.open = open
  container.append(element('summary', title),
    element('pre', typeof data === 'string' ? data : JSON.stringify(data, null, 2)))
  get('detail').append(container)
}

function mapSnapshot(map, focus) {
  if (!Array.isArray(map?.tiles) || !Number.isInteger(map.radius) || map.radius < 1 || map.radius > 12) return
  const legend = '圆点是角色，方框是探索边缘，蓝色是水面，浅色地块是道路，线条是已走路线'
  const description = Number.isFinite(map.newTiles) ? `本次指令已揭示 ${map.newTiles} 格` : '已揭示范围'
  const wrapper = element('figure', null, 'map-snapshot')
  wrapper.append(element('figcaption', description, 'source-line'))
  const canvas = element('canvas')
  canvas.setAttribute('role', 'img')
  canvas.setAttribute('aria-label', `地图快照。${description}。${legend}。`)
  wrapper.append(canvas, element('p', legend, 'source-line'))
  const size = map.radius * 2 + 1
  const unit = 12
  canvas.width = canvas.height = size * unit
  get('detail').append(wrapper)
  const context = canvas.getContext('2d')
  if (!context) return
  const dark = matchMedia('(prefers-color-scheme: dark)').matches
  const colors = dark ? {
    ground: '#525b4a', grass: '#598262', forest: '#385c43', dirt: '#856a53',
    blocked: '#56615d', water: '#315a68', road: '#bea779', frontier: '#ffe08c', player: '#fbf9ee',
  } : {
    ground: '#b1b295', grass: '#91ac72', forest: '#6f8c63', dirt: '#b39374',
    blocked: '#8d8f84', water: '#8cb6bf', road: '#ebd8ac', frontier: '#7b360f', player: '#17241d',
  }
  const pixel = (value, origin) => (value + origin) * unit
  for (const tile of map.tiles) {
    if (!Number.isInteger(tile.x) || !Number.isInteger(tile.z)) continue
    const kind = ['ground', 'grass', 'forest', 'dirt', 'blocked', 'water', 'road'].includes(tile.kind) ? tile.kind : 'ground'
    context.fillStyle = Object.hasOwn(terrainColors, tile.kind) ? terrainColors[tile.kind] : colors[kind]
    context.fillRect(pixel(tile.x, map.radius), pixel(tile.z, map.radius), unit, unit)
  }
  if (Array.isArray(map.trail) && map.trail.length > 1) {
    context.beginPath()
    context.strokeStyle = colors.player
    context.lineWidth = 1.5
    for (const [index, tile] of map.trail.entries()) {
      if (!Number.isInteger(tile.x) || !Number.isInteger(tile.z)) continue
      const x = pixel(tile.x, map.radius) + unit / 2
      const y = pixel(tile.z, map.radius) + unit / 2
      if (index === 0) context.moveTo(x, y)
      else context.lineTo(x, y)
    }
    context.stroke()
  }
  for (const frontier of Array.isArray(map.frontiers) ? map.frontiers : []) {
    if (!Number.isInteger(frontier.x) || !Number.isInteger(frontier.z)) continue
    context.lineWidth = frontier.id === focus ? 2 : 1
    context.strokeStyle = colors.frontier
    context.strokeRect(pixel(frontier.x, map.radius) + 2, pixel(frontier.z, map.radius) + 2, unit - 4, unit - 4)
  }
  const waypoint = Array.isArray(map.waypoints) ? map.waypoints.find(item => item.id === focus) : undefined
  if (waypoint && Number.isInteger(waypoint.x) && Number.isInteger(waypoint.z)) {
    context.lineWidth = 2
    context.strokeStyle = colors.frontier
    context.strokeRect(pixel(waypoint.x, map.radius) + 2, pixel(waypoint.z, map.radius) + 2, unit - 4, unit - 4)
  }
  context.fillStyle = colors.player
  context.beginPath()
  context.arc(pixel(0, map.radius) + unit / 2, pixel(0, map.radius) + unit / 2, unit / 3, 0, Math.PI * 2)
  context.fill()
}

function renderDetail() {
  const view = state.sample
  get('detail').replaceChildren()
  get('detail-meta').textContent = ''
  if (state.event === 'review' && view?.review) {
    get('detail-title').textContent = '对局复盘'
    if (view.review.summary) get('detail').append(element('p', view.review.summary, 'note'))
    block('转折点', view.review.turningPoints?.map(point =>
      `第 ${point.seq} 条 · ${point.observation}\n下次可尝试 ${point.alternative}`).join('\n\n'), true)
    block('对局经验', view.review.lessons?.map(lesson =>
      `第 ${lesson.seq} 条 · ${lesson.advice}`).join('\n\n'), true)
    block('完整复盘', view.review)
    return
  }
  const event = view?.events.find(item => item.id === state.event)
  get('detail-title').textContent = event?.title ?? '事件详情'
  if (!event) {
    get('detail').append(element('p', '选择一条时间线记录查看详情。', 'empty'))
    return
  }
  const row = event.detail
  get('detail-meta').textContent = [event.at && date.format(event.at), event.source,
    event.duration != null && `${(event.duration / 1000).toFixed(2)} 秒`, statusNames[event.status]]
    .filter(Boolean).join(' · ')
  if (event.subtitle) get('detail').append(element('p', event.subtitle, 'note'))
  if (state.game === 'dst') {
    if (event.commandId) get('detail').append(element('p', `任务 ${event.commandId.split('.').slice(-2).join('.')}`, 'source-line'))
    const game = row.input?.game ?? row.observation
      ?? view.events.find(item => row.requestId && item.detail.type === 'request' && item.detail.requestId === row.requestId)?.detail.input?.game
    mapSnapshot(game?.exploredMap, row.steps?.find(step => step.kind === 'walk_to')?.target)
    block('长期目标与策略', row.journey ?? row.input?.journey, true)
    block('上下文估算与裁剪', row.context)
    block('模型上报用量', row.usage)
    block('有效观测', row.survey)
    block('移动预算', game?.explorationBudget)
    const hit = row.event
    if (hit) {
      const sighting = hit.prefab ? itemNames[hit.prefab] ?? hit.prefab : null
      block('停止条件', [watchNames[hit.kind] ?? hit.kind, sighting, hit.count != null && `${hit.count} 格`,
        hit.distance != null && `距离 ${hit.distance}`].filter(Boolean).join(' · '), true)
    }
    block('频道上下文', row.input?.chat?.length ? row.input.chat.map(line => `${line.speaker}说：${line.text}`).join('\n') : undefined)
    block('游戏快照', game)
    block('执行后验收', row.input?.result ?? (row.type === 'finished' ? { status: row.status, goal: row.goal, message: row.message } : undefined), row.type === 'finished')
    const actions = row.steps ?? row.effects ?? row.plan?.steps
    const actionText = actions?.length ? actions.map(action => {
      const name = actionNames[action.kind] ?? action.kind
      const item = itemNames[action.item] ?? action.item
        ?? (action.target ? `目标 ${action.target}` : directionNames[action.direction] ?? '')
      const progress = action.before != null && action.after != null ? ` · ${action.before} → ${action.after}` : ''
      const distance = Number.isFinite(action.distance) ? ` · ${action.distance.toFixed(1)} 单位` : ''
      const work = action.hits ? ` · ${action.hits} 次 · 剩余工作量 ${action.workBefore} → ${action.workAfter}` : ''
      const drops = Object.entries(action.nearbyDrops ?? {}).map(([id, count]) => `${itemNames[id] ?? id} ×${count}`)
      return `${name} ${item}${progress}${distance}${work}` + (drops.length ? '\n附近新增掉落　' + drops.join('、') : '')
    }).join('\n') : undefined
    block('动作结果', actionText, true)
    block('物品变化', row.changes?.length ? row.changes.map(change =>
      `${itemNames[change.item] ?? change.item}  ${change.before} → ${change.after}`).join('\n') : undefined, true)
    block('技能', row.skill ? { ...row.skill, rule: row.rule, storage: row.type === 'skill_store' ? row.status : undefined } : undefined)
    const skillValidation = row.purpose === 'skill_generation' || row.purpose === 'skill_repair'
    block('技能生成与校验', skillValidation && row.validation
      ? { purpose: row.purpose, validation: row.validation, definition: row.definition } : undefined)
    const hypothesis = row.purpose === 'source_hypothesis'
    block('来源选择', hypothesis && row.validation
      ? { validation: row.validation, candidate: row.candidate === 0 ? '放弃' : row.candidate } : undefined)
    if (Array.isArray(row.repairs) && row.repairs.length) {
      block('本地格式修复', row.repairs.map(r => r.field + ' · ' + r.detail).join('\n'), true)
      block('修复后的决策', row.decision)
    }
    block('计划格式校验', !skillValidation && !hypothesis && row.validation
      ? row.problem ?? { field: row.validation, statement: row.purpose === 'plan_repair' ? '修正回复' : undefined } : undefined)
    if (row.acquisition) {
      const { root, active, chain, unavailable } = row.acquisition
      const name = id => itemNames[id] ?? id
      const lines = [`目标：${name(root)}　当前配方：${name(active)}`]
      for (const link of chain) {
        lines.push(`为取得${name(link.material)}，先制${name(link.tool)}。预计取得 ${link.expected}，工具消耗 ${link.cost}，净增 ${link.expected - link.cost}。`)
      }
      for (const skipped of unavailable ?? []) lines.push(skipped.message)
      block('获取链', lines.join('\n'), true)
      block('获取链依据', row.acquisition)
    }
    block('材料缺口', row.deficits)
    block('工具作业依据', row.work)
    block('玩法知识', row.knowledge ?? row.input?.knowledge)
    block('来源试验', row.trial)
    block('学习结果', row.learning)
    if (row.materialMismatch) block('配方条件', { materials: row.materials, inventoryMismatch: row.materialMismatch })
    if (row.replacedFrontier) block('采集后重新选路', row.replacedFrontier + ' → ' + row.steps?.[0]?.target, true)
    block('探索依据', row.exploration)
    block('本批进展', row.progress)
    block('自主任务汇总', row.evidence, true)
    block('模型原文', row.raw)
    block('完整模型请求', row.request)
    block('频道发言回执', row.type === 'channel' ? { text: row.text, sent: row.sent, detail: row.detail } : undefined)
  } else {
    block('实际下发的决策', row.actions?.length || row.choose_index != null || row.buy_indices?.length
      ? { actions: row.actions, choose_index: row.choose_index, buy_indices: row.buy_indices } : undefined, true)
    block('候选项', row.options)
    block('局面快照', row.obs)
    block('模型原文', row.raw)
    block('完整模型请求', row.request)
    block('工具查询', row.tool_results)
  }
  block('原始事件', row)
}

function selectEvent(id, tasks) {
  state.event = id
  state.tasks = tasks
  updates.checked = false
  state.history = state.sample.session
  render()
  document.querySelector('#events [aria-current]')?.scrollIntoView({ block: 'nearest' })
  if (matchMedia('(max-width: 720px)').matches) get('detail-title').scrollIntoView({ block: 'start' })
  else window.scrollTo(0, 0)
}

function renderTask(task) {
  const root = get('detail')
  root.replaceChildren()
  get('detail-title').textContent = task.title
  const journey = journeyRows(state.sample.events, task.id)
  get('detail-meta').textContent = [statusNames[task.status] ?? task.status, task.mode, task.trial,
    task.build && '版本 ' + task.build, journey?.segments > 1 && '共 ' + journey.segments + ' 段',
    '模型请求 ' + (journey?.requests ?? task.requests) + (journey?.requestLimit ? ' / ' + journey.requestLimit : '') + ' 次',
    journey?.batchLimit && '累计动作 ' + journey.batches + ' / ' + journey.batchLimit + ' 批',
    Number.isFinite(task.seconds) && task.seconds.toFixed(1) + ' 游戏秒',
    Number.isFinite(task.tiles) && '揭示 ' + task.tiles + ' 格'].filter(Boolean).join(' · ')
  if (task.message) root.append(element('p', task.message, 'note'))
  function section(title, rows, empty, path = false) {
    const group = element('div', null, 'task-section')
    group.append(element('h3', title + ' · ' + rows.length))
    if (!rows.length) group.append(element('p', empty, 'empty'))
    const entries = element('div', null, !path && empty ? 'facts' : undefined)
    for (const [i, row] of rows.entries()) {
      const button = element('button', null, 'fact')
      button.type = 'button'
      button.title = '查看对应事件'
      if (path) button.append(element('span', String(i + 1), 'step-index'))
      const label = element('span', row.title, 'fact-label')
      if (row.text) label.append(element('span', row.text, 'fact-text'))
      button.append(label)
      if (row.status) button.append(element('span', statusNames[row.status] ?? row.status, 'fact-status'))
      if (row.warning || (row.status && row.status !== 'done' && row.status !== 'pending')) button.classList.add('warning')
      button.append(element('span', '›', 'go'))
      button.addEventListener('click', () => selectEvent(row.event, false))
      entries.append(button)
    }
    group.append(entries)
    root.append(group)
  }
  if (journey) {
    section('长期目标验收', journey.criteria, '尚未确定验收条件。')
    section('策略演变', journey.strategies, '等待首轮策略。', true)
    section('工作记忆', journey.memory, '暂无写入或召回。')
    section('上下文与 Token 用量', journey.usage, '本次未收到模型用量。')
  }
  if (task.repairs.length) section('模型回复修复记录', task.repairs)
  if (task.issues.length) section('失败原因与分支记录', task.issues)
  const frames = framesFor(state.sample.events, task.id)
  if (frames.length && (frames[0].map.survey || frames.some(f => f.choice))) {
    explorationPanel(root, frames, id => selectEvent(id, false))
  }
  section('知识命中与假设', task.hits, '这条指令没有记录知识依据。')
  section('获取路径', task.path, '暂无动作批次。', true)
  section('学习结果', task.learned, '本次没有记录新的来源证据。')
  const all = element('button', '查看任务原始指令', 'jump')
  all.addEventListener('click', () => selectEvent(task.command, false))
  root.append(all)
}

function render() {
  const view = state.sample
  const sessions = get('sessions')
  get('review').hidden = !view?.review
  for (const button of document.querySelectorAll('[data-game]')) {
    button.setAttribute('aria-pressed', String(button.dataset.game === state.game))
  }
  sessions.replaceChildren()
  for (const item of view?.sessions ?? []) {
    sessions.append(entry({ title: item.name || '未命名对局', stamp: item.updatedAt ? date.format(item.updatedAt) : '',
      excerpt: `${item.count} 条记录`, status: item.status }, item.id === view.session, () => {
      state.history = item.id
      updates.checked = false
      change()
    }))
  }
  if (!view?.sessions.length) sessions.append(element('p', '等待游戏写入记录', 'empty'))
  const tasks = view?.tasks ?? []
  const compact = state.tasks && tasks.length > 0
  get('dst-views').hidden = !tasks.length
  get('tasks').setAttribute('aria-pressed', String(compact))
  get('records').setAttribute('aria-pressed', String(!compact))
  get('timeline-title').textContent = compact ? '任务' : '时间线'
  get('summary').textContent = compact ? tasks.length + ' 条指令'
    : view?.events.length ? `${view.events.length} 条记录` : '当前没有可显示的事件'
  const list = get('events')
  list.replaceChildren()
  if (compact) {
    const command = view.events.find(e => e.id === state.event)?.commandId
    const current = tasks.find(t => t.id === command) ?? tasks.at(-1)
    for (const task of tasks.slice().reverse()) {
      const row = element('li')
      const stamp = [task.at && clock.format(task.at), statusNames[task.status] ?? task.status,
        task.path.length + ' 批', task.learned.length + ' 条经验'].filter(Boolean).join(' · ')
      row.append(entry({ ...task, stamp, excerpt: task.message }, current === task, () => selectEvent(task.last, true)))
      list.append(row)
    }
    renderTask(current)
    return
  }
  for (const event of (view?.events ?? []).slice().reverse()) {
    const stamp = [event.at && clock.format(event.at), event.duration != null && `${(event.duration / 1000).toFixed(1)}s`]
      .filter(Boolean).join(' · ')
    const row = element('li')
    row.append(entry({ ...event, stamp, excerpt: event.subtitle }, event.id === state.event, () => selectEvent(event.id, false)))
    list.append(row)
  }
  renderDetail()
}

async function refresh() {
  if (state.controller) return
  const generation = state.generation
  const query = new URLSearchParams({ game: state.game })
  if (state.history) query.set('session', state.history)
  const controller = new AbortController()
  state.controller = controller
  try {
    const response = await fetch(`/api/game?${query}`, {
      signal: controller.signal, headers: state.etag ? { 'If-None-Match': state.etag } : {},
    })
    if (generation !== state.generation || response.status === 304) return
    if (!response.ok) throw new Error('日志读取失败')
    const sample = await response.json()
    if (generation !== state.generation) return
    if (state.game === 'dst') sample.tasks = dstTasks(sample.events)
    state.sample = sample
    state.etag = response.headers.get('etag')
    if (!state.event || (updates.checked && state.event !== 'review')) state.event = sample.events.at(-1)?.id
    render()
  } catch (error) {
    if (generation === state.generation && error.name !== 'AbortError') get('summary').textContent = '日志暂时不可读，正在重试。'
  } finally {
    if (state.controller === controller) state.controller = undefined
  }
}

function change() {
  state.controller?.abort()
  state.controller = undefined
  state.generation++
  state.etag = undefined
  state.sample = undefined
  state.event = undefined
  render()
  void refresh()
}

for (const button of document.querySelectorAll('[data-game]')) {
  button.addEventListener('click', () => {
    if (state.game === button.dataset.game) return
    state.game = button.dataset.game
    state.history = undefined
    updates.checked = true
    change()
  })
}
function switchView(tasks) {
  state.tasks = tasks
  render()
  document.querySelector('#events [aria-current]')?.scrollIntoView({ block: 'nearest' })
  window.scrollTo(0, 0)
}
get('tasks').addEventListener('click', () => switchView(true))
get('records').addEventListener('click', () => switchView(false))
get('review').addEventListener('click', () => {
  if (!state.sample?.review) return
  updates.checked = false
  state.history = state.sample.session
  state.event = 'review'
  render()
})
updates.addEventListener('change', () => {
  if (updates.checked) {
    state.history = undefined
    change()
  } else state.history = state.sample?.session
})
if (state.history) updates.checked = false
void refresh()
setInterval(() => { if (!document.hidden) void refresh() }, 2000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
