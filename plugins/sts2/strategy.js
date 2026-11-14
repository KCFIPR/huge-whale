const list = value => Array.isArray(value) ? value : []
const clean = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : ''
export const strategyPhases = ['card_reward', 'shop', 'rest', 'map', 'relic']
const mechanics = {
  shiv: [/小刀|\bshivs?\b/i, /每当|每打出|所有|额外|whenever|each|all|extra/i],
  discard: [/弃牌|丢弃|discard/i, /被弃|每当|弃掉时|whenever|when.*discard|for each.*discard/i],
  poison: [/中毒|poison/i, /翻倍|加倍|触发|double|triple|trigger/i],
  exhaust: [/消耗|exhaust/i, /每当|每消耗|whenever|for each|when.*exhaust/i],
  draw: [/抽牌|抽\s*\d+\s*张|draw/i, /每当|抽牌时|whenever|when.*draw/i],
  block: [/格挡|block/i, /每当|保留|等同|whenever|retain|equal to/i],
  zero_cost: [/零费|0\s*(?:费|能量|energy)|costs? 0|0.cost/i, /每当|所有|whenever|each|all/i],
  multi_play: [/每打出|每当.*打出|每回合.*打出|每张.*打出|cards? (?:you )?play|whenever you play/i, /./],
}

function tags(card) {
  const text = [card?.name, card?.description, ...list(card?.keywords)].join(' ')
  return Object.entries(mechanics).flatMap(([tag, [match, payoff]]) =>
    match.test(text) ? [[tag, payoff.test(text) ? 'payoff' : 'source']] : [])
}

export function cardSynergies(observation) {
  const deck = list(observation.player?.deck)
  const candidates = list(observation.options).map(option => option?.card ?? option)
    .filter(card => card?.id && card.description && (card.kind === 'card' || card.type))
  if (!candidates.length) return []
  const owned = new Set(deck.map(card => typeof card === 'string' ? card.replace(/\+$/, '') : card?.id))
  const pool = list(observation.card_pool).filter(card => card?.id)
  return candidates.map(candidate => {
    const matches = new Map()
    const candidateTags = tags(candidate)
    for (const card of [...deck, ...pool]) {
      if (!card?.id || card.id === candidate.id || matches.has(card.id)) continue
      const complementary = []
      if (card.cost?.energy === 0 && candidateTags.some(([tag]) => tag === 'multi_play'))
        complementary.push('multi_play')
      for (const [tag, role] of tags(card)) {
        if (candidateTags.some(([other, otherRole]) => tag === other && role !== otherRole))
          complementary.push(tag)
        if (tag === 'multi_play' && (candidateTags.some(([other, otherRole]) => other === 'shiv' && otherRole === 'source')
          || candidate.cost?.energy === 0)) complementary.push('multi_play')
        if (candidateTags.some(([other]) => other === 'multi_play')
          && tag === 'shiv' && role === 'source') complementary.push('multi_play')
      }
      if (!complementary.length) continue
      matches.set(card.id, { id: card.id, name: card.name, description: card.description,
        in_deck: owned.has(card.id), mechanisms: [...new Set(complementary)] })
    }
    const related = [...matches.values()].sort((a, b) => Number(b.in_deck) - Number(a.in_deck)
      || b.mechanisms.length - a.mechanisms.length || a.id.localeCompare(b.id))
    return { candidate: candidate.id, related: [...related.filter(card => card.in_deck).slice(0, 3),
      ...related.filter(card => !card.in_deck).slice(0, 3)] }
  }).filter(entry => entry.related.length)
}

export function buildSignature(player) {
  if (!Array.isArray(player?.deck)) return null
  return JSON.stringify([player.deck.map(card => typeof card === 'string' ? card
    : JSON.stringify([card.id, card.upgrade, card.count, card.description])).sort(),
  list(player.relics).map(relic => typeof relic === 'string' ? relic : JSON.stringify([relic?.id, relic?.stacks])).sort()])
}

function situation(frame) {
  const player = frame.player ?? frame.obs?.player
  const hp = player?.hp
  const max = player?.max_hp
  return {
    phase: frame.phase,
    pressure: Number.isFinite(hp) && max > 0 ? hp / max <= 0.35 ? 'low_hp' : 'normal' : 'unknown',
    tags: new Set(list(player?.deck).flatMap(card => tags(card).map(([tag]) => tag))),
  }
}

export function relevantLessons(lessons, frame) {
  if (!strategyPhases.includes(frame.phase)) return []
  const current = situation(frame)
  const ranked = lessons.filter(lesson => lesson.character === frame.character && lesson.phase === frame.phase
    && (lesson.pressure === 'any' || lesson.pressure === current.pressure)
    && (!lesson.mechanic || current.tags.has(lesson.mechanic))
    && lesson.support.length >= lesson.against.length)
    .sort((a, b) => (b.support.length - b.against.length) - (a.support.length - a.against.length))
  const diverse = new Set()
  return ranked.filter(lesson => {
    const condition = JSON.stringify([lesson.pressure, lesson.mechanic])
    if (diverse.has(condition)) return false
    diverse.add(condition)
    return true
  }).slice(0, 3).map(({ phase, pressure, mechanic, advice, support, against }) => ({
      phase, pressure, mechanic, advice, supporting_runs: support.length, counterexamples: against.length,
      tentative: support.length < 2,
    }))
}

export function reviewEvidence(result, decisions) {
  const samples = []
  for (const [i, entry] of decisions.entries()) {
    const next = decisions[i + 1]
    const before = entry.obs?.player?.hp
    const after = next?.obs?.player?.hp
    const sameEncounter = entry.obs?.extras?.combat_id && entry.obs.extras.combat_id === next?.obs?.extras?.combat_id
    if (entry.phase === 'combat' && next && next.phase === 'combat' && sameEncounter
      && entry.source !== 'fallback' && !(after < before)) continue
    samples.push({ seq: entry.seq, phase: entry.phase, floor: entry.obs?.extras?.floor, hp: before,
      next_hp: after, next_seq: next?.seq, source: entry.source, failure: entry.failure,
      sent: entry.brief, reason: entry.reason, choose_index: entry.choose_index,
      combat_state: entry.phase === 'combat' ? {
        energy: entry.obs?.player?.energy, block: entry.obs?.player?.block,
        hand: list(entry.obs?.hand).map(({ index, name, cost, playable, description }) =>
          ({ index, name, cost, playable, description: clean(description, 160) })),
        enemies: list(entry.obs?.enemies).map(({ name, hp, intents }) => ({ name, hp, intents })),
      } : undefined,
      deck_before: entry.phase === 'card_reward'
        ? list(entry.obs?.player?.deck).map(card => typeof card === 'string' ? card : [card.id, card.count, card.upgrade]) : undefined,
      options: list(entry.options).slice(0, 16).map(option => ({
        index: option.index, name: option.name, description: clean(option.description ?? option.card?.description, 150),
      })),
      game_observed: sameEncounter ? list(next.obs.extras.combat_actions)
        .slice(list(entry.obs.extras.combat_actions).length).slice(0, 12) : undefined,
      deck_after: entry.phase === 'card_reward' && next?.obs?.player?.deck && next.phase !== 'combat'
        ? list(next.obs.player.deck).map(card => typeof card === 'string' ? card : [card.id, card.count, card.upgrade]) : undefined })
  }
  return { result, decisions: samples.length <= 70 ? samples : [...samples.slice(0, 15), ...samples.slice(-55)] }
}

export const reviewInstructions = [
  '复盘一局杀戮尖塔2。区分 sent（下发决策）和 game_observed（游戏确认发生的操作）。deck_before/deck_after 是前后观测，不代表动作一定成功。HP变化不是因果证明。',
  '只返回 JSON：summary（一段）、turning_points（至多3个 {seq, observation, alternative}）、lessons（至多3条）。',
  '每条 lesson 为 {seq, phase, pressure, mechanic, advice, verdict}。phase 选 card_reward/shop/rest/map/relic。',
  'pressure 选 low_hp/normal/any。mechanic 选 shiv/discard/poison/exhaust/draw/block/zero_cost/multi_play 或空串。',
  'verdict 为 support 或 against，against 用于反例。已有经验适用时复用原 advice，以便合并证据。经验应为条件式假设。',
  '只引用给出的 seq。证据不足时少写，不把单局输赢归因于单个动作，也不把具体流派当成必选。',
  '备选动作须按当时能量、手牌、意图、金币和可选节点检查是否可行。若可见动作都不能避免失败，向前找有选择余地的回合。',
  '致死回合先检查立即击杀路线：把生成且能当回合打出的牌计入伤害，并核对目标血量、格挡与伤害限制。生成牌效果或伤害信息不足时，注明待验证。',
  '只有实际存在且可行的选项才能写为当时可选。楼层以证据中的 floor 为准，怪物名称用局面记录。未经尝试的锻造、路线和买牌仅作为假设。',
].join('\n')

export function validateReview(reply, evidence, knownLessons = []) {
  const summary = clean(reply?.summary, 1200)
  if (!summary) return null
  const samples = new Map(evidence.decisions.map(entry => [entry.seq, entry]))
  const turningPoints = list(reply.turning_points).filter(point => samples.has(point?.seq))
    .slice(0, 3).map(point => ({ seq: point.seq, observation: clean(point.observation, 350),
      alternative: clean(point.alternative, 350) })).filter(point => point.observation && point.alternative)
  const lessons = list(reply.lessons).slice(0, 3).flatMap(lesson => {
    const advice = clean(lesson?.advice, 180)
    const sample = samples.get(lesson?.seq)
    if (!advice || !sample || sample.phase !== lesson.phase || !strategyPhases.includes(lesson.phase)
      || !['low_hp', 'normal', 'any'].includes(lesson.pressure)
      || (lesson.mechanic !== '' && !Object.hasOwn(mechanics, lesson.mechanic ?? ''))
      || !['support', 'against'].includes(lesson.verdict)) return []
    if (lesson.verdict === 'against' && !knownLessons.some(known => known.advice === advice
      && known.phase === lesson.phase && known.pressure === lesson.pressure && known.mechanic === lesson.mechanic)) return []
    return [{ phase: lesson.phase, pressure: lesson.pressure, mechanic: lesson.mechanic, advice,
      verdict: lesson.verdict, seq: lesson.seq }]
  })
  return { summary, turningPoints, lessons }
}
