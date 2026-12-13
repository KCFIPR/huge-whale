const list = v => Array.isArray(v) ? v : []
const actions = { remember: '记录', update: '修正', forget: '遗忘', archive: '归档', recall: '召回', missing: '未找到' }
const units = { campfire: '营火', torch: '火把', axe: '斧头', twigs: '树枝', flint: '燧石', berries: '浆果', log: '木头', seeds: '种子', cutgrass: '干草' }
const skills = { wait: '等待观察', collect: '采集', prepare: '按配方准备', explore: '探索', survive_night: '守夜' }
const phases = { day: '白天', night: '夜晚', dusk: '黄昏' }
const kinds = { placed: '已建造', materials: '备齐材料', food: '获得食物', inventory_at_least: '持有',
  inventory_delta: '新增', equipped: '装备', work_finished: '作业完成', entity_seen: '发现', scanned: '扫描',
  explored_tiles: '开图', near_water: '靠近水边' }
function describeTrigger(t) {
  if (typeof t === 'string') return t
  if (t?.text) return t.text
  if (t?.kind === 'fuel_below') return '营火剩余 ≤ ' + t.seconds + ' 秒'
  if (t?.kind === 'light_lost') return '夜间失去照明'
  if (t?.kind === 'health_below') return '生命 ≤ ' + Math.round(t.fraction * 100) + '%'
  if (t?.kind === 'hunger_below') return '饱食度 ≤ ' + Math.round(t.fraction * 100) + '%'
  if (t?.kind === 'temperature_above') return '体温 ≥ ' + t.degrees
  if (t?.kind === 'seconds_to_night') return '距夜晚 ≤ ' + t.seconds + ' 秒'
  if (t?.kind === 'phase') return '进入' + phases[t.phase]
  if (t?.kind === 'batches') return '执行 ' + t.count + ' 批'
  if (t?.kind === 'resource_visible') return '发现' + (units[t.item] ?? t.item)
  return ''
}
function describe(c) {
  if (c.kind === 'survive') return c.days === 1 ? '存活至次日' : '存活至 ' + c.days + ' 天后'
  return [kinds[c.kind] ?? c.kind, units[c.item] ?? c.item ?? c.prefab ?? c.target, c.count && '×' + c.count].filter(Boolean).join(' ')
}

// Follow predecessor links only, so looking at a paused segment cannot reveal future results.
export function journeyRows(events, id) {
  const starts = new Map(events.filter(e => e.kind === 'started').map(e => [e.commandId, e.detail]))
  if (!starts.get(id)?.journey) return
  const ids = new Set()
  for (let key = id; key && !ids.has(key); key = starts.get(key)?.resumeOf) ids.add(key)
  const strategies = [], memory = [], usage = []
  let latest
  for (const e of events) {
    if (!ids.has(e.commandId)) continue
    const r = e.detail
    const j = r.journey ?? r.input?.journey
    if (j) latest = e
    if (r.resumeOf || r.status === 'paused') strategies.push({ title: r.resumeOf ? '恢复原目标' : '玩家暂停', event: e.id })
    if (e.kind === 'strategy') {
      const s = j?.strategy
      const skill = j?.skill
      const target = skill && [skill.item, ...list(skill.items)].filter(Boolean).map(i => units[i] ?? i).join('、')
      const name = skill && (skills[skill.kind] ?? skill.kind)
      strategies.push({ title: skills[r.message] ?? r.message, event: e.id, warning: !!j?.reason && /失败|无进展|不可用|受阻/.test(j.reason),
        text: j?.reason ? '交还模型重新规划' : [skill && '委托' + name + (target || (skill.until ? '至' + phases[skill.until] : '')),
          list(s?.pending).length && '接下来 ' + s.pending.join(' → '),
          list(s?.alternatives).length && '备选 ' + s.alternatives.join('、'),
          s?.trigger && '调整条件 ' + describeTrigger(s.trigger)].filter(Boolean).join(' · ') })
    }
    if (e.kind === 'memory' || (e.kind === 'strategy' && !j?.reason)) {
      for (const op of list(r.changes ?? j?.memoryChanges)) memory.push({ event: e.id,
        title: (actions[op.op] ?? op.op) + ' · ' + op.key, text: op.hits == null ? op.text : op.hits + ' 条线索' })
    }
    if (r.context) {
      const { parts, total, limit, omitted } = r.context
      const actual = r.usage ?? {}
      usage.push({ event: e.id, title: '第 ' + (usage.length + 1) + ' 轮 · 估算 ' + total + ' / ' + limit,
        text: ['系统 ' + parts.system, '快照 ' + (parts.game ?? 0), '任务与记忆 ' + (parts.journey ?? 0),
          '其他 ' + Math.max(0, total - parts.system - (parts.game ?? 0) - (parts.journey ?? 0)),
          list(omitted).length && '精简 ' + omitted.join('、'),
          actual.inputTokens != null && '模型上报输入 ' + actual.inputTokens + ' / 输出 ' + (actual.outputTokens ?? '未知'),
          actual.cacheReadTokens && '缓存读取 ' + actual.cacheReadTokens].filter(Boolean).join(' · ') })
    }
  }
  const current = latest?.detail.journey ?? latest?.detail.input?.journey
  const criteria = list(current?.criteria).map(c => ({ title: describe(c.check), event: latest.id, status: c.met ? 'done' : 'pending' }))
  return { criteria, strategies, memory, usage, requests: current?.requests, batches: current?.batches,
    batchLimit: current?.batchLimit, requestLimit: current?.requestLimit, segments: ids.size }
}
