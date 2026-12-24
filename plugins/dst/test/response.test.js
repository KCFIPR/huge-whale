import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDecision, instructions } from '../decision.js'
import { journeyInstructions } from '../journey.js'

const step = { kind: 'gather', item: 'twigs', count: 2 }
const base = { status: 'plan', goal: '收集树枝', message: '捡树枝', steps: [step] }
const parse = (v, trace, context) => parseDecision(JSON.stringify(v), trace, context)

test('both complete examples match the parser and include a root level goal', () => {
  for (const prompt of [instructions, journeyInstructions]) {
    const line = prompt.split('\n').find(s => s.startsWith('{"status":"plan"'))
    assert.ok(parseDecision(line)?.goal)
    assert.equal(JSON.parse(line).plan, undefined)
  }
})

test('one wrapped plan supports both observed night-watch formats and retains check and memory', () => {
  const skill = { kind: 'survive_night' }
  const memory = [{ op: 'remember', key: '林地', text: '北面' }]
  const check = { kind: 'survive', days: 1 }
  for (const mode of [{ skill }, { steps: [skill] }]) {
    const trace = {}
    const d = parse({ status: 'plan', message: '守夜', plan: { goal: '活到天亮', check, memory, ...mode } }, trace)
    assert.deepEqual(d.skill ?? d.steps[0].skill, skill)
    assert.deepEqual(d.check, check)
    assert.equal(d.memory[0].text, '北面')
    assert.equal(trace.repairs[0].code, 'unwrap')
  }
})

test('the scanner respects escaped quotes, braces, commas and brackets inside strings', () => {
  const message = '原文 ",} { \\" ,] 😀'
  const trace = {}
  const raw = '说明\n~~~json\n{"status":"plan","message":' + JSON.stringify(message) +
    ',"goal":"收集树枝","actions":[{"kind":"gather","item":"twigs","count":"2",},],}\n~~~\n以上'
  assert.deepEqual(parseDecision(raw, trace).steps, [step])
  assert.equal(parseDecision(raw).message, message)
  assert.deepEqual(trace.repairs.map(r => r.code), ['extract', 'trailing_comma', 'alias', 'numeric'])
  const fence = String.fromCharCode(96).repeat(3)
  assert.deepEqual(parseDecision(fence + 'json\n' + JSON.stringify(base) + '\n' + fence).steps, [step])
})

test('ambiguous, partial, duplicate and conflicting replies never authorize a plan', () => {
  const raw = JSON.stringify(base)
  for (const s of [raw + raw, '[' + raw + ']', '"' + raw.replaceAll('"', '\\"') + '"', raw.slice(0, -1),
    raw.replace('"status"', '"sta\\u0074us":"done","status"'), raw.replace('"count"', '"count":6,"count"'),
    '{"previous":' + raw, '{"status":"plan","steps":[,]}', 'x'.repeat(6001) + raw]) {
    assert.equal(parseDecision(s), null)
  }
  for (const v of [
    { ...base, plan: { goal: '另一个目标' } }, { ...base, actions: [{ ...step, count: 3 }] },
    { ...base, plan: { skill: { kind: 'survive_night' } } }, { ...base, status: 'reply' },
    { status: 'plan', goal: '测试', memory: [{ key: '任意', text: '不执行', steps: [step] }] },
    { ...base, plan: { channelReply: '不应代发' } }, { ...base, steps: [step, { kind: 'fake' }] },
    { ...base, check: { kind: 'all', of: [{ kind: 'food' }, { kind: 'fake' }] } },
  ]) assert.equal(parse(v), null)
})

test('coercion is limited to the declared numeric fields and never invents an ID, quantity or goal', () => {
  const v = { status: 'plan', actions: { ...step, count: '2' }, check: { kind: 'inventory_delta', item: 'twigs', count: '2' } }
  assert.equal(parse(v), null)
  const d = parse(v, {}, { goal: base.goal })
  assert.equal(d.goal, base.goal)
  assert.deepEqual(d.steps, [step])
  assert.equal(d.check.count, 2)
  assert.equal(parse({ ...base, steps: { kind: 'pickup', target: 123 } }), null)
  for (const count of ['-1', '0', '1.5', '1e1', '2根', false, null, '41']) {
    assert.equal(parse({ ...base, actions: undefined, steps: { ...step, count } }), null)
  }
  const move = parse({ ...base, steps: { kind: 'walk_to', target: 'f:1:1', maxSeconds: '4',
    stopWhen: { kind: 'new_tiles', count: '7' } } })
  assert.equal(move.steps[0].stopWhen[0].count, 7)
  assert.equal(move.steps[0].maxSeconds, 4)
})

test('invalid action parameters point to a specific field and cannot be filled from unrelated data', () => {
  for (const [action, field] of [
    [{ ...step, count: '41' }, 'count'], [{ kind: 'walk_to', target: 123 }, 'target'],
    [{ kind: 'wait', seconds: 0 }, 'seconds'], [{ kind: 'walk', direction: 'up', distance: 9 }, 'distance'],
  ]) {
    const trace = {}
    assert.equal(parse({ ...base, steps: [step, action] }, trace), null)
    assert.equal(trace.problem.field, 'steps[1].' + field)
    assert.ok(trace.problem.reason.includes(field))
  }
  assert.equal(parse({ ...base, goal: { text: '其他目标' } }, {}, { goal: base.goal }), null)
  assert.equal(parse({ ...base, steps: false, skill: { kind: 'survive_night' } }), null)
})

test('optional metadata fails independently, never converts an unknown trigger to an executable condition', () => {
  const trace = {}
  const d = parse({ ...base, strategy: { trigger: { kind: 'unknown', text: '距离夜晚不足180秒' } },
    memory: [null, { op: 'remember', key: '线索', text: '北侧林地' }, { op: 'update' }] }, trace)
  assert.deepEqual(d.steps, [step])
  assert.deepEqual(d.memory.map(x => x.key), ['线索'])
  assert.equal(typeof d.strategy.trigger, 'string')
  assert.match(d.strategy.trigger, /unknown/)
  assert.deepEqual(trace.repairs.filter(r => r.warning).map(r => r.field), ['memory[0]', 'memory[2]', 'strategy.trigger'])
  assert.equal(parse({ ...base, memory: {}, strategy: false }).strategy, undefined)
  assert.equal(parse({ ...base, steps: [], memory: [{ op: 'recall' }] }), null)
  assert.equal(parse({ ...base, steps: [], memory: [{ op: 'recall', key: '木头' }] }).recallOnly, true)
})
