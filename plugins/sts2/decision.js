export const phases = ['combat', 'card_reward', 'card_select', 'map', 'event', 'rest', 'shop', 'rewards', 'relic']

const itemName = item => item?.name ?? item?.id
const list = value => Array.isArray(value) ? value : []
const validIndex = value => Number.isSafeInteger(value) && value > 0
const choiceOp = (phase, option) => {
  if (option.kind === 'proceed') return phase === 'shop' ? 'leave_shop' : 'proceed'
  if (phase === 'shop') return 'buy_item'
  if (phase === 'rewards') return 'take_reward'
  if (phase === 'card_reward') return 'pick_card_reward'
  if (phase === 'relic') return 'pick_relic'
  return 'choose_option'
}

export function validateDecision(observation, candidate) {
  if (!phases.includes(observation.phase)) return null
  if (observation.phase !== 'combat') {
    const options = list(observation.options)
    const min = observation.extras?.min_select ?? (observation.extras?.allow_skip === false ? 1 : 0)
    const max = observation.extras?.max_select ?? 1
    const choices = candidate?.choose_indices ?? (candidate?.choose_index === 0 ? [] : [candidate?.choose_index])
    if (!Array.isArray(choices) || choices.length < min || choices.length > max || new Set(choices).size !== choices.length
      || !choices.every(choice => validIndex(choice) && options.some(option => option?.index === choice))) return null
    return {
      choose_index: choices[0] ?? 0,
      ...(max !== 1 ? { choose_indices: choices } : {}),
      actions: choices.map(choice => ({
        op: choiceOp(observation.phase, options.find(option => option.index === choice)),
        option_index: choice,
      })),
    }
  }

  if (!Array.isArray(candidate?.actions) || candidate.actions.length > 20) return null
  let energy = Number.isInteger(observation.player?.energy) ? Math.max(0, observation.player.energy) : undefined
  let stars = Number.isInteger(observation.player?.stars) ? Math.max(0, observation.player.stars) : undefined
  const cards = new Map(list(observation.hand).filter(card => validIndex(card?.index)).map(card => [card.index, card]))
  const potions = new Map(list(observation.player?.potions)
    .filter(potion => validIndex(potion?.index)).map(potion => [potion.index, potion]))
  const enemies = new Set(list(observation.enemies).map(enemy => enemy?.slot).filter(slot => /^[A-Z]$/.test(slot ?? '')))
  const actions = []
  let endTurn = false
  for (const action of candidate.actions) {
    const op = action?.op ?? action?.type ?? action?.action
    if (op === 'end_turn') {
      endTurn = true
      break
    }
    const isCard = op === 'play_card'
    if (!isCard && op !== 'use_potion') continue
    const index = isCard ? action.card_index : action.potion_index
    const available = isCard ? cards : potions
    const item = available.get(index)
    if (!item || item.playable === false) continue
    const target = action.target_slot
    if (item.target === 'single_enemy' && !enemies.has(target)) continue
    if (isCard) {
      const cost = item.cost?.energy
      const starCost = item.cost?.stars
      if (energy !== undefined && (item.cost?.x ? energy === 0 : Number.isInteger(cost) && cost > energy)) continue
      if (stars !== undefined && Number.isInteger(starCost) && starCost > stars) continue
      if (energy !== undefined) energy = item.cost?.x ? 0 : energy - (Number.isInteger(cost) ? Math.max(0, cost) : 0)
      if (stars !== undefined && Number.isInteger(starCost)) stars -= Math.max(0, starCost)
    }
    available.delete(index)
    actions.push({
      op, [isCard ? 'card_index' : 'potion_index']: index,
      ...(item.target === 'single_enemy' ? { target_slot: target } : {}),
    })
  }
  if (actions.length === 0 && !endTurn) return null
  if (endTurn) actions.push({ op: 'end_turn' })
  return { actions }
}

export function synchronousDecision(observation) {
  if (observation.phase !== 'card_reward' || observation.extras?.synchronous !== true) return null
  const card = list(observation.options).find(option => option?.kind === 'card'
    && option.type !== 'Curse' && option.type !== 'Status')
  return { choose_index: card?.index ?? 0, reason: '游戏同步选牌接口使用 dsh 本地规则。' }
}

export function summarizeAction(observation, decision) {
  if (decision.choose_index === 0) return '跳过选择'
  return decision.actions.map(action => {
    if (action.op === 'end_turn') return '结束回合'
    if (action.op === 'play_card') {
      return `打出 ${itemName(list(observation.hand).find(card => card?.index === action.card_index)) ?? action.card_index}`
        + (action.target_slot ? ` → ${action.target_slot}` : '')
    }
    if (action.op === 'use_potion') {
      return `使用药水 ${itemName(list(observation.player?.potions).find(potion => potion?.index === action.potion_index)) ?? action.potion_index}`
        + (action.target_slot ? ` → ${action.target_slot}` : '')
    }
    return `选择 ${itemName(list(observation.options).find(option => option?.index === action.option_index)) ?? action.option_index}`
  }).join('；')
}

const pileNames = ['draw', 'discard', 'exhaust', 'deck']

export function inspectPiles(observation, query) {
  const combat = observation.phase === 'combat' ? observation
    : observation.phase === 'card_select' ? observation.extras?.selection_combat_status : undefined
  if (!combat?.piles || !Array.isArray(query) || query.length === 0
    || query.some(pile => !pileNames.includes(pile))) return null
  const piles = Object.fromEntries([...new Set(query)].map(pile => [pile,
    list(combat.piles[pile]).map(entry => {
      const card = combat.card_definitions?.[entry.ref]
      return card ? { ...card, count: entry.count } : entry
    }),
  ]))
  return { tool: 'inspect_piles', piles }
}

function combatStatus(combat) {
  const { phase, character, player, hand, enemies, extras } = combat
  const { relics, ...currentPlayer } = player ?? {}
  return { phase, character, floor: extras?.floor, turn: extras?.turn, player: player && currentPlayer, hand, enemies,
    pile_counts: combat.piles && Object.fromEntries(pileNames.map(pile => [pile,
      list(combat.piles[pile]).reduce((count, entry) => count + (entry.count ?? 1), 0)])) }
}

export function decisionMessages(observation, strategy = {}, toolResults = []) {
  const { phase, character, player, options, extras } = observation
  const combat = phase === 'combat' ? observation : phase === 'card_select' ? extras?.selection_combat_status : undefined
  const parts = []
  if (combat) {
    const { combat_id, combat_actions, floor } = combat.extras ?? {}
    const operations = [...list(combat_actions), ...toolResults].map(action => JSON.stringify(action))
    if (combat.player?.relics?.length)
      parts.push({ role: 'user', name: 'user-relics', content: '[user-relics]\n' + JSON.stringify(combat.player.relics) })
    parts.push(
      { role: 'user', name: 'user-combat',
        content: ['[user-combat]', JSON.stringify({ combat_id, character, floor }), ...operations].join('\n') },
    )
  }
  const { screen, floor, ascension, allow_skip, min_select, max_select, map } = extras ?? {}
  const status = phase === 'combat' ? combatStatus(observation) : {
    phase, character, player: combat ? undefined : player, options, screen, floor, ascension,
    allow_skip, min_select, max_select, map, selection_combat_status: combat && combatStatus(combat), ...strategy,
  }
  parts.push({ role: 'user', name: 'user-status', content: '[user-status]\n' + JSON.stringify(status) })
  return parts
}

export const instructions = [
  '你负责《杀戮尖塔 2》的单人游戏决策。输入是局面数据。只返回一个 JSON 对象。',
  'combat 返回 actions 数组。每个动作的类型字段固定为 op。按执行顺序列出 play_card（card_index）、use_potion（potion_index）和 end_turn。',
  '战斗 JSON 示例：{"actions":[{"op":"play_card","card_index":1,"target_slot":"A"},{"op":"end_turn"}]}。',
  'user-combat 是本场已执行的操作。user-status 是当前局面。动作序号必须引用最新的 user-status。',
  '先执行确定的动作。若将抽牌、生成牌、弃牌、改变资源或触发选择，建议在该动作后停止计划并省略 end_turn。游戏结算后会在同一回合送来新局面。',
  '只有确定要结束回合时才返回 end_turn。若仍有合法行动，避免空 actions。',
  '单体敌方目标用 target_slot，必须存在于 enemies。牌、药水和选项使用输入里的 index。考虑剩余能量、星星和可出牌状态。',
  '其他阶段从 options 选一个，返回 choose_index。仅在允许跳过时用 0；离店或结束领取时选对应的明确选项。',
  '有 extras.min_select / max_select 的选牌用 choose_indices 数组，满足数量区间。',
  '地图可参考 map.nodes 的连线和 map.current，choose_index 仍从 options 选择。',
  '除非遗物或其他效果明确保留能量，剩余能量不会带到下回合。手牌上限为10张。',
  'user-relics 提供固定遗物说明。user-status 中的 relic_state 是当前计数和耗用状态。',
  '仅在抽牌、召回或操作牌堆的效果会影响决策时查询。返回 {"tool":"inspect_piles","piles":["draw"]}，可选 draw/discard/exhaust/deck；一次可查多个。查询只读，请与动作分开提交。draw 返回成员及数量，顺序未知。',
  '查询结果追加到 user-combat，仅对应当前状态。每次观察最多查询两次，之后必须返回动作或选择。',
  '构筑时比较当前牌组、短期生存、跳过及候选配合。in_deck=false 的牌是未来可能遇到的组件，不能当作已拥有。经验只是可被反例推翻的参考。',
  '有 strategy.build 时沿用或修订本局构筑想法。build.review_due 为真时可用顶层 build_idea 返回一句话，说明已有配合、近期缺口及转向条件。',
  '可以在顶层附加简短、可公开的 reason。没有理由时可省略。',
].join('\n')
