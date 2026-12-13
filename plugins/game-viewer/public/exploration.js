const list = v => Array.isArray(v) ? v : []
const valid = p => Number.isInteger(p?.x) && Number.isInteger(p?.z)
const key = p => p.x + ':' + p.z
const pretty = n => Number.isFinite(n) ? String(Math.round(n * 10) / 10) : '—'
const percent = n => pretty(n * 100) + '%'
const labels = { grass: '绿草地', savanna: '草原', rocky: '岩石地', marsh: '沼泽', desert_dirt: '沙漠',
  forest: '森林', deciduous: '落叶林', road: '道路', dirt: '泥地', ground: '其他地面', water: '水面',
  blocked: '障碍', pebblebeach: '卵石滩', shellbeach: '贝壳滩', lunar_marsh: '月沼', shadow_marsh: '暗影沼泽',
  monkey_ground: '猴岛地皮', flint: '燧石', twigs: '树枝', cutgrass: '干草', sapling: '树苗',
  rock1: '岩石', rock2: '含金岩石', twiggytree: '枝条树', evergreen: '常青树', rocks: '石头', log: '原木' }
export const terrainColors = { savanna: '#d6b259', rocky: '#8d919e', deciduous: '#c87a43', marsh: '#885b78',
  desert_dirt: '#dca673', pebblebeach: '#b1ada3', shellbeach: '#f0cda2', lunar_marsh: '#8a95ac',
  shadow_marsh: '#725674', monkey_ground: '#be8e67' }
const palette = { ...terrainColors, grass: '#92b863', forest: '#447859', road: '#f3e4b0', water: '#73a9c6',
  ground: '#b4b895', blocked: '#666b68', dirt: '#a5805d' }
const reason = { within_budget: '预算充足', cap: '达到追加上限', interrupted: '中断或危险', no_need: '无需继续探索',
  deadline: '临近截止', low_gain: '近期揭示不足', vitals: '角色状态欠佳', extend_radius: '接近半径上限', extend_distance: '剩余距离不足' }
const factors = { terrain: '地貌', memory: '记忆', discovery: '探索', road: '道路', distance: '距离', revisit: '重复', risk: '风险', recovery: '回退' }
const name = s => labels[s] ?? s ?? '未知'
const source = r => r.kind === 'pick' || r.action === 'pick' ? name(r.item) + '（' + (r.prefab === 'grass' ? '草丛' : name(r.prefab)) + '）' : name(r.prefab)
const recovery = { partial: '分段前进', return: '回退换向' }

export function framesFor(events, command) {
  const frames = []
  for (const e of events) {
    if (e.commandId !== command) continue
    const row = e.detail
    if (e.kind === 'plan' && frames.length) {
      if (row.exploration) Object.assign(frames.at(-1), { choice: row.exploration, plan: e.id })
      continue
    }
    if (e.kind === 'finished' && row.code === 'threat' && frames.length) frames.at(-1).danger = 'threat'
    if (e.kind !== 'started' && e.kind !== 'result' && !(e.kind === 'request' && !frames.length)) continue
    const game = row.observation ?? row.input?.game
    const map = game?.exploredMap
    if (valid(map) && Array.isArray(map.tiles)) frames.push({ map, event: e.id, budget: game.explorationBudget,
      effects: list(row.effects),
      survey: row.survey, danger: game.danger ?? (row.code === 'threat' ? 'threat' : undefined) })
  }
  return frames
}

// Reconstruct a prefix only. Never display observations made after the selected receipt.
export function replay(frames, index) {
  const cells = new Map(), checked = new Set(), resources = new Map(), trail = [], terrain = new Map()
  const grants = [], hazards = []
  let added = 0, incomplete = 0
  for (const f of frames.slice(0, index + 1)) {
    const m = f.map
    for (const t of m.tiles) if (valid(t)) {
      const c = { x: m.x + t.x, z: m.z + t.z, terrain: t.terrain ?? t.kind, kind: t.kind }
      cells.set(key(c), c)
    }
    // Lua sends the last 48 steps repeatedly, relative to each new origin.
    const tail = list(m.trail).filter(valid).map(t => ({ x: m.x + t.x, z: m.z + t.z }))
    const overlap = trail.length ? tail.findLastIndex(t => key(t) === key(trail.at(-1))) : -1
    if (overlap >= 0 || !trail.length) trail.push(...tail.slice(overlap + 1))
    if (!trail.length || key(trail.at(-1)) !== key(m)) trail.push({ x: m.x, z: m.z })
    if (f.danger) hazards.push(m)
    if (f.budget?.added) grants.push(f)
    for (const effect of list(f.effects)) if (effect?.verified) resources.delete(effect.finished ? effect.target : effect.sourceId)
    const s = m.survey
    if (s?.complete && f.survey?.complete !== false) {
      const area = new Set(list(s.covered).filter(valid).map(key))
      for (const k of area) if (cells.has(k)) checked.add(k)
      for (const [id, r] of resources) if (area.has(key(r))) resources.delete(id)
    } else if (s) incomplete++
    for (const r of list(s?.resources)) if (valid(r) && cells.has(key(r))) resources.set(r.id, r)
    added += f.survey?.newSamples ?? 0
    for (const row of list(f.survey?.terrain)) terrain.set(row.terrain, row)
  }
  return { cells, checked, resources, trail, grants, hazards, terrain, added, incomplete }
}

function node(tag, text, cls) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (cls) el.className = cls
  return el
}

function draw(parent, state, frame) {
  const { cells, checked, resources, trail, hazards } = state
  const points = [...cells.values(), frame.map]
  const xs = points.map(p => p.x), zs = points.map(p => p.z)
  const left = Math.min(...xs), top = Math.min(...zs)
  const cols = Math.max(...xs) - left + 1, rows = Math.max(...zs) - top + 1
  const unit = Math.min(20, 820 / cols, 420 / rows)
  const x = p => (p.x - left + .5) * unit, y = p => (p.z - top + .5) * unit
  const canvas = node('canvas')
  canvas.width = Math.ceil(cols * unit * 2)
  canvas.height = Math.ceil(rows * unit * 2)
  canvas.setAttribute('role', 'img')
  canvas.setAttribute('aria-label', '已揭示地图、资源记录与累计路线')
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(2, 2)
  const pos = node('p', '指向或点选地块查看地貌与资源。', 'map-info')
  for (const [id, c] of cells) {
    ctx.globalAlpha = !frame.map.survey || checked.has(id) ? 1 : .55
    ctx.fillStyle = palette[c.kind] ?? palette.ground
    ctx.fillRect(x(c)-unit/2, y(c)-unit/2, unit+.1, unit+.1)
  }
  ctx.globalAlpha = 1
  ctx.lineWidth = 2
  ctx.strokeStyle = '#213636'
  ctx.beginPath()
  for (const p of trail) ctx.lineTo(x(p), y(p))
  ctx.stroke()
  function dot(p, color, radius) {
    ctx.fillStyle = color
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(x(p), y(p), radius, 0, Math.PI*2)
    ctx.fill()
    ctx.stroke()
  }
  for (const p of resources.values()) dot(p, '#174c92', Math.max(2, unit*.18))
  for (const p of hazards) dot(p, '#b42a25', 5)
  for (const p of list(frame.choice?.candidates)) {
    ctx.lineWidth = p.id === frame.choice.chosen?.id ? 3 : 1
    ctx.strokeStyle = p.id === frame.choice.chosen?.id ? '#fb5b00' : '#fff'
    ctx.strokeRect(x(p)-unit*.42, y(p)-unit*.42, unit*.84, unit*.84)
  }
  dot(frame.map, '#191b17', Math.max(3, unit*.3))
  function locate(e) {
    const box = canvas.getBoundingClientRect()
    const col = Math.floor((e.clientX - box.left) * cols / box.width) + left
    const row = Math.floor((e.clientY - box.top) * rows / box.height) + top
    const id = col + ':' + row, c = cells.get(id)
    if (!c) { pos.textContent = '未揭示'; return }
    const found = [...resources.values()].filter(p => key(p) === id).map(source)
    pos.textContent = [id, name(c.terrain), c.kind !== c.terrain && name(c.kind),
      checked.has(id) ? '已完整搜索' : '未确认完整覆盖', ...found].filter(Boolean).join(' · ')
  }
  canvas.addEventListener('pointermove', locate)
  canvas.addEventListener('click', locate)
  const legend = node('div', null, 'terrain-legend')
  for (const kind of new Set([...cells.values()].map(c => c.kind))) {
    const swatch = node('canvas')
    swatch.width = swatch.height = 11
    const pen = swatch.getContext('2d')
    pen.fillStyle = palette[kind] ?? palette.ground
    pen.fillRect(0,0,11,11)
    const label = node('span', name(kind))
    label.prepend(swatch)
    legend.append(label)
  }
  parent.append(canvas, legend, pos)
}

export function explorationPanel(root, frames, openEvent) {
  if (!frames.length) return
  const section = node('section', null, 'exploration')
  const heading = node('div', null, 'replay-heading')
  const slider = node('input')
  slider.type = 'range'
  slider.min = '0'
  slider.max = String(frames.length - 1)
  slider.value = slider.max
  slider.disabled = frames.length < 2
  slider.setAttribute('aria-label', '按观测回放探索')
  const current = node('button', null, 'jump')
  heading.append(node('h3', '探索轨迹'), slider, current)
  const panel = node('div')
  section.append(heading, panel)
  root.append(section)
  function render() {
    const index = Number(slider.value), frame = frames[index], state = replay(frames, index)
    current.textContent = '观测 ' + (index+1) + ' / ' + frames.length + ' ›'
    current.onclick = () => openEvent(frame.event)
    panel.replaceChildren()
    const metrics = [state.cells.size + ' 格已揭示', frame.map.survey && state.checked.size + ' 格已搜索',
      frame.map.survey && state.resources.size + ' 个资源记录', state.incomplete > 0 && state.incomplete + ' 次不完整观测']
    panel.append(node('p', metrics.filter(Boolean).join(' · ')))
    draw(panel, state, frame)
    panel.append(node('p', '黑点为角色，深线为路线，蓝点为资源，红点为危险。橙框为选中路线。'
      + (frame.map.survey ? '浅色区域未确认完整搜索。' : '旧记录没有搜索覆盖数据。'), 'map-info'))
    const b = frame.budget
    if (b) {
      panel.append(node('h4', '移动预算 · 已走 ' + pretty(b.spent) + ' / ' + b.allocated + ' · 半径 ' + b.radius))
      const meter = node('progress')
      meter.max = b.allocated
      meter.value = b.spent
      meter.setAttribute('aria-label', '已用移动距离')
      panel.append(meter, node('p', '剩余 ' + b.remaining + ' · 上限 ' + b.maximum + ' · ' + (reason[b.reason] ?? b.reason)))
      for (const g of state.grants) {
        const button = node('button', (reason[g.budget.reason] ?? '追加') + ' +' + g.budget.added + ' → ' + g.budget.allocated, 'jump')
        button.onclick = () => openEvent(g.event)
        panel.append(button)
      }
    }
    const choiceFrame = frames.slice(0, index+1).reverse().find(f => f.choice?.chosen)
    if (choiceFrame) {
      const choice = choiceFrame.choice
      const group = node('details')
      const selected = choice.chosen
      group.append(node('summary', '最近选路 · ' + (recovery[selected.recovery] ?? selected.id)
        + (Number.isFinite(selected.score) ? ' · ' + pretty(selected.score) + ' 分' : '')))
      for (const c of list(choice.candidates)) {
        const line = node('button', (c.id === selected.id ? '已选 ' : '') + c.id + ' · ' + name(c.terrain)
          + ' · 距离 ' + pretty(c.distance) + (c.score != null ? ' · ' + pretty(c.score) + ' 分' : ''), 'fact')
        const terms = Object.entries(c.weights ?? {}).map(([k,v]) => (factors[k] ?? k) + ' ' + pretty(v))
        if (c.lead) terms.push('记忆线索 ' + name(c.lead.prefab) + ' @ ' + key(c.lead))
        if (c.estimate?.item) terms.push(name(c.estimate.terrain) + ' · ' + name(c.estimate.item) + ' 命中率估计 ' + percent(c.estimate.probability))
        line.append(node('span', terms.join(' · '), 'fact-text'))
        line.onclick = () => openEvent(choiceFrame.plan)
        group.append(line)
      }
      panel.append(group)
    }
    if (frame.survey) {
      const learning = node('details')
      learning.append(node('summary', '地貌学习 · 新增 ' + state.added + ' 格样本 · 任务前已知 ' + frame.survey.priorTiles + ' 格'))
      for (const row of state.terrain.values()) {
        learning.append(node('h4', name(row.terrain) + ' · ' + row.samples + ' 格 · ' + row.worlds + ' 个世界'))
        for (const r of list(row.sources)) {
          learning.append(node('p', source(r) + (r.stage ? ' 阶段 ' + r.stage : '') + ' · ' + r.hits + '/' + r.samples
            + ' 格命中 · 估计 ' + percent(r.probability) + ' · 置信权重 ' + percent(r.confidence)))
        }
      }
      panel.append(learning)
    }
  }
  slider.addEventListener('input', render)
  render()
}
