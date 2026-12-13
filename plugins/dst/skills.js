import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const applicability = 'known_craft_recipe'
const contract = 1
const actions = {
  can_craft: { kind: 'craft', item: '$item' },
  visible_deficit: { kind: 'gather', item: '$material', count: '$targetTotal' },
  visible_full_deficit: { kind: 'gather', item: '$material', count: '$targetTotal' },
  explorable_deficit: { kind: 'walk_to', target: '$frontier', stopWhen: '$watch' },
}

export const skillInstructions = `你为饥荒联机版房主生成可跨配方、角色和世界复用的制作技能。仅输出一个 JSON 对象。
knowledge 只解释当前缺料、潜在来源与动作条件。possible 不代表已发现，authorized=false 不可执行。地面掉落或需要工具作业的来源不算 visible_deficit。不要把具体来源和工具写入技能。
goal 是最终目标。若有 activeRecipe，解释器会在当前子配方上绑定变量，完成后回到上层。prerequisites 仅供理解，不在规则中写入依赖关系。
字段 schemaVersion=1，name 为小写英文标识符，appliesTo 为 "known_craft_recipe"，rules 为最多 8 条规则的数组。
parameters 必须原样写成 ["item","count"]。这是参数名列表，具体物品和数量由解释器在运行时提供。
解释器按顺序使用第一个满足的规则，每次执行一条动作并等待游戏回执，然后从头求值。自行决定规则顺序和恢复路径。
规则包含 when，以及 emit 或 return。emit 契约中的 JSON 键和值都要原样使用。带 $ 的字符串是值，由解释器绑定。
- objective_met 表示房主指定的目标已核验，规则写法为 {"when":"objective_met","return":"done"}。
- can_craft 表示原版报告材料和收纳条件满足，可 emit {"kind":"craft","item":"$item"}。
- visible_deficit 绑定一个能在附近采到的缺料；visible_full_deficit 绑定一个能在附近采齐的缺料。两者均可 emit {"kind":"gather","item":"$material","count":"$targetTotal"}。count 是采集后的背包目标总量。
- explorable_deficit 表示附近无可采缺料、获准探索且尚有路线和预算，可 emit {"kind":"walk_to","target":"$frontier","stopWhen":"$watch"}。停止后重查实际材料和可采性。
- otherwise 始终成立，最后一条规则写成 {"when":"otherwise","return":"blocked"}。
使用契约里的变量，不写物品字面值、地点、聊天内容或实体 ID。覆盖已有目标、可以制作、附近缺料、需要探索和无路可走的情况。技能不能修改目标和权限。`

const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

export function interpretSkill(definition, item, state) {
  const matches = {
    objective_met: state.met, can_craft: state.craft, visible_deficit: state.visible,
    visible_full_deficit: state.full, explorable_deficit: state.explore, otherwise: true,
  }
  const index = definition.rules.findIndex(rule => matches[rule.when])
  const rule = definition.rules[index]
  const selected = { index, when: rule.when }
  if (rule.return) return { ...selected, status: rule.return }
  if (rule.emit.kind === 'craft') return { ...selected, step: { kind: 'craft', item } }
  if (rule.emit.kind === 'gather') {
    const { item: material, targetTotal } = matches[rule.when]
    return { ...selected, step: { kind: 'gather', item: material, count: targetTotal } }
  }
  const { chosen, watch, maxSeconds } = state.explore
  return { ...selected, step: { kind: 'walk_to', target: chosen.id, maxSeconds, ...(watch.length ? { stopWhen: watch } : {}) } }
}

function validateSkill(definition) {
  if (!exact(definition, ['schemaVersion', 'name', 'parameters', 'appliesTo', 'rules'])) return 'definition: unexpected fields'
  if (definition.schemaVersion !== 1) return 'schemaVersion: expected 1'
  if (definition.appliesTo !== applicability) return 'appliesTo: expected known_craft_recipe'
  if (typeof definition.name !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(definition.name)) return 'name: invalid identifier'
  const parameters = definition.parameters
  if (!Array.isArray(parameters) || parameters.length !== 2 || parameters[0] !== 'item' || parameters[1] !== 'count') {
    return 'parameters: expected ["item","count"]'
  }
  if (!Array.isArray(definition.rules) || definition.rules.length < 1 || definition.rules.length > 8) return 'rules: expected 1–8 entries'
  const used = new Set()
  for (const [index, rule] of definition.rules.entries()) {
    const path = `rules[${index}]`
    const when = rule?.when
    if (typeof when !== 'string') return `${path}.when`
    if (used.has(when)) return `${path}.when: duplicate`
    used.add(when)
    if (when === 'objective_met' || when === 'otherwise') {
      if (!exact(rule, ['when', 'return']) || rule.return !== (when === 'objective_met' ? 'done' : 'blocked')) return `${path}.return`
      continue
    }
    if (!Object.hasOwn(actions, when)) return `${path}.when`
    const action = actions[when]
    if (!exact(rule, ['when', 'emit']) || !exact(rule.emit, Object.keys(action))
      || Object.entries(action).some(([key, value]) => rule.emit[key] !== value)) return `${path}.emit`
  }
  if (definition.rules.at(-1).when !== 'otherwise') return 'rules: otherwise must be last'

  const visible = { item: 'material', targetTotal: 2 }
  const explore = { chosen: { id: 'f:1:2' }, watch: [], maxSeconds: 4 }
  const fixtures = [
    ['objective_met', { met: true, craft: true, visible, explore }, 'done'],
    ['can_craft', { craft: true }, 'craft'],
    ['visible_deficit', { visible }, 'gather'],
    ['explorable_deficit', { explore }, 'walk_to'],
    ['otherwise', {}, 'blocked'],
  ]
  for (const [name, state, expected] of fixtures) {
    const { status, step } = interpretSkill(definition, 'product', state)
    if ((status ?? step?.kind) !== expected) return `rules: fixture ${name} requires ${expected}`
  }
}

export function parseSkill(output) {
  if (typeof output !== 'string' || output.length > 6000) return { error: 'output' }
  let definition
  try {
    definition = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
  } catch {
    return { error: 'json' }
  }
  const error = validateSkill(definition)
  return error ? { error } : { definition }
}

export function skillCandidate(definition, commandId, previous) {
  return { id: definition.name, version: (previous?.version ?? 0) + 1, contract, appliesTo: applicability,
    definition, sourceCommandId: commandId, successes: 0, failures: 0, interruptions: 0, testedRules: [] }
}

function validEntry(entry) {
  return entry?.contract === contract && entry.appliesTo === applicability && entry.id === entry.definition?.name
    && Number.isSafeInteger(entry.version) && entry.version > 0 && typeof entry.sourceCommandId === 'string'
    && ['successes', 'failures', 'interruptions'].every(key => Number.isSafeInteger(entry[key]) && entry[key] >= 0)
    && entry.successes > 0 && !validateSkill(entry.definition)
    && Array.isArray(entry.testedRules) && entry.testedRules.every(index =>
      Number.isInteger(index) && index >= 0 && index < entry.definition.rules.length)
}

export async function openSkills(directory, log = () => {}) {
  const path = join(directory, 'skills.json')
  let current
  let readable = true
  let queue = Promise.resolve()
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'))
    if (raw?.schemaVersion !== 1 || !validEntry(raw.skill)) throw new Error('Unsupported or invalid DST skill store')
    current = raw.skill
  } catch (error) {
    if (error.code !== 'ENOENT') {
      readable = false
      log('read-skills', error)
    }
  }
  return {
    get current() { return current },
    get readable() { return readable },
    save(entry, { status, testedRules, reason }) {
      const save = queue.then(async () => {
        if (!readable) return 'unavailable'
        const same = current && current.version === entry.version && current.sourceCommandId === entry.sourceCommandId
        if (status !== 'done' && !same) return 'trial_rejected'
        if (!same && current && current.version >= entry.version) return 'superseded'
        const next = { ...(same ? current : entry) }
        if (status === 'done') {
          next.successes++
          next.testedRules = [...new Set([...next.testedRules, ...testedRules])].sort((a, b) => a - b)
        } else if (status === 'cancelled') {
          next.interruptions++
          next.lastError = reason
        } else {
          next.failures++
          next.lastError = reason
        }
        const temporary = join(directory, `.skills-${randomUUID()}.tmp`)
        try {
          await mkdir(directory, { recursive: true })
          await writeFile(temporary, JSON.stringify({ schemaVersion: 1, skill: next }, null, 2) + '\n', { flag: 'wx' })
          await rename(temporary, path)
          current = next
          return 'saved'
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {})
          log('write-skills', error)
          return 'write_failed'
        }
      })
      queue = save.catch(error => log('write-skills', error))
      return save
    },
  }
}
