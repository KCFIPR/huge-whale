import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

const languages = {
  strategy: '策略调整', memory: '工作记忆',
  started: '玩家指令', request: '请求模型', decision: '模型返回', plan: '计划就绪', dispatch: '游戏领取动作',
  result: '游戏回执', finished: '任务结论', channel: '频道发言', skill_store: '技能保存',
}
const parseTime = value => Number.isFinite(value) ? value : Date.parse(value) || 0
const array = value => Array.isArray(value) ? value : []

function readLog(path, parse) {
  let cache
  return async () => {
    try {
      const info = await stat(path)
      const revision = `${info.ino}:${info.size}:${info.mtimeMs}`
      if (cache?.revision === revision) return cache.value
      const raw = await readFile(path, 'utf8')
      const value = parse(raw)
      cache = { revision, value }
      return value
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      if (error instanceof SyntaxError) return cache?.value
      throw error
    }
  }
}

function dstEntry(row, sequence) {
  const isOld = row.version !== 2
  const name = isOld && row.type === 'plan' ? '历史模型计划' : languages[row.type] ?? row.type
  const summary = row.command ?? row.message ?? row.decision?.message ?? row.reason ?? row.plan?.reason
    ?? row.detail ?? row.result ?? row.text ?? row.input?.command ?? row.status ?? ''
  return { id: `dst-${sequence}`, kind: row.type, title: name, subtitle: summary, at: parseTime(row.at),
    duration: row.elapsedMs, source: row.model ?? ({ skill: '本地技能', work: '工具作业', trial: '来源试验' }[row.source] ?? row.source)
      ?? (row.type === 'result' ? 'Lua' : undefined), commandId: row.commandId,
    status: row.status ?? row.outcome, detail: row }
}

function stsEntry(row, sequence) {
  const floor = row.obs?.extras?.floor ?? row.obs?.floor ?? row.floor
  const turn = row.obs?.extras?.turn ?? row.obs?.turn ?? row.turn
  const title = [row.state ?? row.phase ?? '决策', floor == null ? '' : `第 ${floor} 层`,
    turn == null ? '' : `第 ${turn} 回合`].filter(Boolean).join(' · ')
  return { id: `sts-${row.seq ?? sequence}`, kind: 'decision', title, subtitle: row.brief ?? row.reason ?? '',
    at: parseTime(row.ts), duration: row.latency_ms, source: row.model ?? row.source,
    status: row.failure ? 'failed' : undefined, detail: row }
}

function group(rows, game, journal) {
  const sessions = new Map()
  for (const [sequence, row] of rows.entries()) {
    if (row == null || typeof row !== 'object') continue
    const id = game === 'dst' ? row.sessionId : row.session
    if (typeof id !== 'string' || id === '') continue
    let session = sessions.get(id)
    if (!session) {
      session = { id, game, name: undefined, events: [] }
      sessions.set(id, session)
    }
    session.name = (game === 'dst' ? row.character?.name ?? row.input?.character?.name : row.character) ?? session.name
    session.events.push(game === 'dst' ? dstEntry(row, sequence) : stsEntry(row, sequence))
  }
  for (const session of sessions.values()) {
    session.updatedAt = session.events.at(-1)?.at || 0
    session.last = session.events.at(-1)?.kind
    session.count = session.events.length
    session.status = session.events.at(-1)?.status
    session.review = session.id === journal?.session ? journal.review : undefined
  }
  return sessions
}

export function createSources({ dst, sts2, legacySts2 }) {
  const readDst = readLog(join(dst, 'decisions.jsonl'), raw => raw.split(/\r?\n/).flatMap(line => {
    if (!line.trim()) return []
    try { return [JSON.parse(line)] } catch { return [] }
  }))
  const readSts2 = readLog(join(sts2, 'decision_history.json'), JSON.parse)
  const readLegacy = legacySts2 ? readLog(join(legacySts2, 'decision_history.json'), JSON.parse) : () => undefined
  return {
    async sessions(game) {
      if (game === 'dst') return group(await readDst() ?? [], game)
      const [current, legacy] = await Promise.all([readSts2(), readLegacy()])
      const modern = array(current?.decisions)
      const ids = new Set(modern.map(row => row?.session))
      return group([...array(legacy?.decisions).filter(row => !ids.has(row?.session)), ...modern], game, current ?? legacy)
    },
    async review(sessionId) {
      const file = encodeURIComponent(sessionId).replace(/\*/g, '%2A')
      if (file === '.' || file === '..' || file.length > 220) return undefined
      for (const directory of [sts2, legacySts2]) {
        if (!directory) continue
        try {
          return JSON.parse(await readFile(join(directory, 'reviews', file + '.json'), 'utf8'))
        } catch (error) {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
        }
      }
    },
  }
}
