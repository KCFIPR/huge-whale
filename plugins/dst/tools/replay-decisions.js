// Read-only compatibility audit. Never run a model, connect to a game or rewrite a log.
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseDecision } from '../decision.js'

const path = process.argv[2] ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dafeiyu-dst', 'profile-desktop', 'decisions.jsonl')
const input = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })
const goals = new Map()
const counts = { checked: 0, accepted: 0, recovered: 0, stillInvalid: 0, regressions: 0, skipped: 0, malformedLines: 0 }
let line = 0
for await (const text of input) {
  line++
  if (!text.trim()) continue
  let row
  try { row = JSON.parse(text) } catch { counts.malformedLines++; continue }
  if (row?.type === 'request' && row.requestId && row.input?.goal) goals.set(row.requestId, row.input.goal)
  if (row?.type !== 'decision') continue
  const goal = goals.get(row.requestId)
  goals.delete(row.requestId)
  if (typeof row.raw !== 'string' || (row.purpose && row.purpose !== 'plan_repair')
    || (row.failure && row.failure !== 'invalid_plan')) {
    counts.skipped++
    continue
  }
  counts.checked++
  const trace = {}
  const decision = parseDecision(row.raw, trace, { goal })
  if (decision) {
    counts.accepted++
    if (row.failure === 'invalid_plan') counts.recovered++
  } else if (row.failure === 'invalid_plan') counts.stillInvalid++
  else counts.regressions++
  if (row.failure || !decision || trace.repairs) console.log(JSON.stringify({ line, previous: row.failure ?? 'accepted',
    now: decision ? 'accepted' : trace.validation, changes: trace.repairs?.map(r => r.code) }))
}
console.log(JSON.stringify(counts))
if (counts.regressions || counts.malformedLines || !counts.checked) process.exitCode = 1
