import { isDeepStrictEqual } from 'node:util'

const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const fields = ['status', 'message', 'goal', 'check', 'strategy', 'steps', 'actions', 'skill', 'memory']

export function note(trace, field, code, detail, warning = false) {
  if (!trace) return
  const rows = trace.repairs ??= []
  if (rows.length < 32) rows.push({ field, code, detail, ...(warning && { warning }) })
}

// Locate one complete object. Never extract actions from an array, an example
// inside a JSON string, a truncated envelope or two competing answers.
function extract(text, trace, invalid) {
  if (typeof text !== 'string' || text.length > 6000) return invalid('json', 'invalid_size', '只返回一个不超过 6000 字符的 JSON 对象。')
  const source = text.trim()
  let start = -1, end = -1
  const stack = [], commas = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '"') {
      const from = i
      while (++i < source.length && source[i] !== '"') if (source[i] === '\\') i++
      if (i >= source.length) return invalid('json')
      const keys = stack.at(-1)
      if (keys && /^\s*:/.test(source.slice(i + 1))) {
        let key
        try { key = JSON.parse(source.slice(from, i + 1)) } catch { return invalid('json') }
        if (keys.has(key)) return invalid('json', 'duplicate_key', '同一对象内有重复字段，每个键只写一次。')
        keys.add(key)
      }
    } else if (c === '{' || c === '[') {
      if (!stack.length) {
        if (start !== -1 || c !== '{') return invalid('json', 'multiple_values', '只允许一个根对象，不能是数组或多个方案。')
        start = i
      }
      if (stack.length >= 32) return invalid('json', 'depth', 'JSON 嵌套过深，请使用顶层字段。')
      stack.push(c === '{' ? new Set() : null)
    } else if (c === '}' || c === ']') {
      if (!stack.length || (stack.pop() === null) !== (c === ']')) return invalid('json')
      if (!stack.length) end = i
    } else if (c === ',' && stack.length && /^\s*[}\]]/.test(source.slice(i + 1))) {
      if (!/[[{,]\s*$/.test(source.slice(0, i))) commas.push(i)
    }
  }
  if (end < 0 || stack.length) return invalid('json')
  const prefix = source.slice(0, start).trim(), suffix = source.slice(end + 1).trim()
  if (prefix || suffix) {
    if (/^(?:null|true|false|-?\d+|")/.test(prefix) || /^(?:null|true|false|-?\d+|")/.test(suffix)) return invalid('json')
    note(trace, 'json', 'extract', '提取唯一的完整 JSON 对象')
  }
  const chars = source.slice(start, end + 1).split('')
  for (const index of commas) chars[index - start] = ' '
  if (commas.length) note(trace, 'json', 'trailing_comma', '移除末尾多余逗号')
  try { return JSON.parse(chars.join('')) } catch { return invalid('json') }
}

function numbers(obj, path, names, trace) {
  if (!object(obj)) return
  for (const name of names) {
    const v = obj[name]
    if (typeof v !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(v.trim())) continue
    obj[name] = Number(v)
    note(trace, path + '.' + name, 'numeric', '数值文本转为数字')
  }
}

// Only explicitly named envelopes are transparent. Never search through
// arbitrary data, memory, strategy, chat or check for executable fields.
export function normalizeResponse(output, trace, invalid) {
  const value = extract(output, trace, invalid)
  if (!value) return null
  if (value.plan !== undefined) {
    if (!object(value.plan) || value.plan.plan !== undefined || value.plan.channelReply !== undefined
      || (value.status ?? value.plan.status) !== 'plan') {
      return invalid('plan', 'unexpected_nesting', 'plan 只能作为 status 的取值，执行字段移到顶层，公开回复必须单独放在顶层。')
    }
    for (const name of fields) {
      if (!Object.hasOwn(value.plan, name)) continue
      if (Object.hasOwn(value, name) && !isDeepStrictEqual(value[name], value.plan[name])) {
        return invalid('plan.' + name, 'conflict', '内外层字段不一致，请仅保留一份顶层 ' + name + '。')
      }
      value[name] = value.plan[name]
    }
    delete value.plan
    note(trace, 'plan', 'unwrap', '展开 plan 内的字段到顶层')
  }
  if (value.status !== 'plan' && (value.steps !== undefined || value.skill !== undefined || value.actions !== undefined)) {
    return invalid('status', 'conflict', '只有 status 为 plan 时才可包含动作或技能。')
  }
  if (value.actions !== undefined) {
    if (value.steps !== undefined && !isDeepStrictEqual(value.steps, value.actions)) {
      return invalid('actions', 'conflict', 'actions 与 steps 不一致，请只保留一份 steps。')
    }
    value.steps = value.actions
    note(trace, 'actions', 'alias', '将 actions 作为 steps 读取')
  }
  if (object(value.steps)) {
    value.steps = [value.steps]
    note(trace, 'steps', 'singleton', '将单个步骤放入数组')
  }
  numbers(value.check, 'check', ['days', 'count'], trace)
  if (Array.isArray(value.check?.of)) value.check.of.slice(0, 8).forEach((c, i) => numbers(c, 'check.of[' + i + ']', ['count', 'days'], trace))
  numbers(value.strategy?.trigger, 'strategy.trigger', ['count', 'seconds', 'fraction', 'degrees'], trace)
  numbers(value.skill, 'skill', ['count'], trace)
  if (Array.isArray(value.steps)) value.steps.slice(0, 4).forEach((s, i) => {
    const path = 'steps[' + i + ']'
    numbers(s, path, ['count', 'seconds', 'distance', 'maxSeconds'], trace)
    numbers(s?.skill, path + '.skill', ['count'], trace)
    const watch = s?.stopWhen
    if (Array.isArray(watch)) watch.slice(0, 4).forEach((w, j) => numbers(w, path + '.stopWhen[' + j + ']', ['count', 'radius'], trace))
    else numbers(watch, path + '.stopWhen', ['count', 'radius'], trace)
  })
  return value
}

const hints = {
  json: '请返回一份完整且合法的 JSON 对象，检查引号和括号。',
  status: '顶层 status 必须是 plan、done、blocked、clarify、reply 或 ignore。',
  goal: '顶层 goal 需要写明原始指令的完成标准。',
  message: '在顶层 message 填写简短中文说明。',
  check: '请核对验收条件的 kind、数量和对象，保留原始目标的所有条件。',
  steps: '顶层提供 1 至 4 项 steps，长程任务也可改用单个 skill。',
  skill: '请提供一个已支持的技能及所需参数。',
  'skill.steps': '顶层 skill 和 steps 只能选一个，混合使用请按顺序全部放进 steps。',
}

const stepHints = {
  kind: '请使用已支持的动作或技能，检查 kind 及该技能的必填参数。',
  target: 'target 必须是最新快照里的字符串 ID，walk_to 用地图节点，其他动作用实体 ID。',
  item: 'item 应填写物品的 prefab 名称。',
  count: '数量 count 必须是 1 到 40 的整数。',
  seconds: '等待秒数 seconds 必须是 1 到 30 的整数。',
  direction: 'direction 必须是 left、right、up、down 或 survey。',
  distance: '移动距离 distance 必须是 2 到 8 的整数。',
  maxSeconds: '移动时限 maxSeconds 必须是 2 到 20 的整数。',
  stopAt: 'stopAt 只能填 water 或省略。',
  slot: '装备栏 slot 应为 hands、head 或 body。',
  until: '等待阶段 until 只能填 day、night 或 dusk，不能同时提供 seconds。',
}

export function problem(field, code = 'invalid_field', reason) {
  const hint = Object.hasOwn(hints, field) ? hints[field]
    : field.includes('stopWhen') ? '移动条件仅支持 entity_seen、water、dusk 和 new_tiles，核对半径或数量范围。'
    : stepHints[field.split('.').at(-1)] ?? '检查该步骤的 kind、必填参数和数值范围，目标 ID 必须来自最新快照。'
  return { field, code, reason: reason ?? hint }
}
