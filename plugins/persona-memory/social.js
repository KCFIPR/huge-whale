import { normalize } from 'node:path'
import { canUseSource, compact } from './memory.js'

export const minute = 60_000
export const wakeUrgency = 0.7
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const quietRequest = /(?:不用|不必|不需要|不要|别)(?:再|主动|特意){0,2}(?:提醒|打扰|给我发消息)|(?:do not|don't|no need to)\s+(?:remind|disturb|message)\s+me/iu
const moods = {
  calm: '沉稳自然', bright: '轻快明朗', serious: '认真直接',
  playful: '适度俏皮', concerned: '耐心体贴', tired: '平缓简洁',
}

export function relationshipScope(agent) {
  const { id, cwd, agentPreset } = agent.session.header
  const privateChat = /^(onebot-private-\d+)(?:-[a-z0-9]+)?$/u.exec(id)?.[1]
  if (!privateChat || !cwd) return JSON.stringify([agentPreset, id])
  const directory = normalize(cwd)
  return JSON.stringify([agentPreset, privateChat, process.platform === 'win32' ? directory.toLowerCase() : directory])
}

export function energyAt(session, now) {
  if (!session?.lastHumanAt || !Number.isFinite(session.energy)) return 1
  const recovery = Math.max(0, now - session.lastHumanAt - 5 * minute) / (55 * minute)
  return clamp(session.energy + recovery, 0, 1)
}

export function matchEvidence(data, messages, proposal) {
  const quote = typeof proposal?.quote === 'string' ? proposal.quote.trim() : ''
  if (!quote || [...quote].length > 120) return undefined
  return messages.find(message => message.id === proposal.messageId && message.text.includes(quote)
    && canUseSource(data, message.id))
}

export function wantsQuiet(messages) {
  return messages.some(message => quietRequest.test(message.text))
}

export function reflectionFrom(state, sourceIds, seq, at) {
  if (!state || typeof state !== 'object' || !Number.isFinite(state.urgency)) {
    throw new Error('Analysis returned an invalid reflection')
  }
  return {
    focus: compact(state.focus, 140), topic: compact(state.topic, 150),
    urgency: clamp(state.urgency, 0, 1),
    mood: typeof state.mood === 'string' && Object.hasOwn(moods, state.mood) ? state.mood : 'calm',
    intensity: Number.isFinite(state.intensity) ? clamp(state.intensity, 0, 1) : 0.65,
    sourceIds, seq, at,
  }
}

export function liveReflection(data, state, now, ttl) {
  return state && now - state.at < ttl && state.sourceIds.every(id => canUseSource(data, id)) ? state : null
}

export function updateRelationship(data, session, turns, proposal, at) {
  const delta = proposal?.delta
  if (![1, 2, -1, -2].includes(delta)) return
  for (const turn of turns) {
    if (typeof turn.relationshipScope !== 'string') continue
    const message = matchEvidence(data, turn.messages, proposal)
    if (!message) continue
    const history = session.relationship ?? []
    if (history.some(entry => entry.messageId === message.id)) return
    session.relationship = [...history.slice(-23), {
      scope: turn.relationshipScope, messageId: message.id, delta, at,
    }]
    return
  }
}

export function socialContext(data, session, scope, reflection, now, ttl) {
  const evidence = data.sessions.flatMap(item => (item.relationship ?? []).filter(entry => entry.scope === scope
    && canUseSource(data, entry.messageId))).sort((a, b) => b.at - a.at).slice(0, 24)
  if (!session && !evidence.length) return ''
  const score = evidence.reduce((sum, entry) => sum + entry.delta, 0)
  const relationship = score <= -4 ? '给对方留空间，少打趣和主动追问'
    : score >= 8 ? '熟悉的交流方式，仍尊重对方明确的边界'
      : score >= 3 ? '语气自然亲切，称呼沿用已知偏好' : '礼貌自然，避免擅自使用亲昵称呼'
  const strength = reflection ? (reflection.intensity ?? 0.65) * (1 - Math.max(0, now - reflection.at) / ttl) : 0
  const mood = strength >= 0.25 && Object.hasOwn(moods, reflection.mood) ? moods[reflection.mood] : moods.calm
  const rhythm = energyAt(session, now) < 0.45 ? '简洁，优先回应重点' : '按本轮需要决定长短'
  return `语气参考：${mood}。交流节奏：${rhythm}。关系分寸：${relationship}。以用户当前表达和任务为准。`
}
