// Basic self-rescue applies to actionable long-running tasks unless opted out.
// Explicit overnight watch (survive_night) still requires the player's overnight intent.
export const isNightGoal = command => /(?:度过(?:这|第[一1]|一)?(?:个)?(?:夜|晚)|过(?:完|好|去)?(?:这|第[一1]|一)?(?:个)?夜|过(?:这|第[一1]|一)晚|活到(?:明天|天亮|次日|第二天)|撑到天亮|整夜生存)/.test(command)

const noRescue = command => /[?？]|怎么|如何|是否|吗|讲解|攻略|建议|能否|不要操作|别操作|只回答|(?:不要|不必|不用|无需|别|不需要|禁止).{0,5}(?:生存|自救|避险)/.test(command)
  || /^(?:现在|目前|当前)?(?:缺什么|有什么|还差什么)[。！!]?$/.test(command.trim())

const forbidsNight = command => /(?:不要|不必|不用|无需|别|不需要|禁止).{0,5}(?:过夜|度过|过第|活到|撑到)/.test(command)

export function protectionFor(command) {
  if (!command || noRescue(command)) return
  const allows = terms => !new RegExp('(?:不|别|禁止|无需|勿)[^，。；,;]{0,9}(?:' + terms + ')').test(command)
  return {
    overnight: isNightGoal(command) && !forbidsNight(command),
    move: !/原地/.test(command) && allows('移动|走|离开'),
    fuel: allows('燃料|加柴|添柴|加火|添火|烧|用木|生火|营火|火堆'),
    torch: allows('火把|照明|装备'), craft: allows('制作|制造|合成|做|造'),
    eat: allows('吃|进食|食用|食物'), camp: allows('生火|建造|营火|火堆|篝火'),
  }
}

export const risks = new Set(['fire', 'hot', 'cold', 'injury', 'hunger', 'threat', 'dark', 'dusk_light', 'low_fuel', 'camp_close'])

export function permitted(step, policy) {
  if (!policy) return true
  if (step.kind === 'fuel') return policy.fuel
  if (step.kind === 'eat') return policy.eat
  if (['craft', 'place', 'prepare'].includes(step.kind) && !policy.craft) return false
  if (['walk', 'walk_to', 'approach', 'retreat'].includes(step.kind) && !policy.move) return false
  if (step.item === 'torch' && ['prepare', 'equip', 'craft'].includes(step.kind)) return policy.torch
  if (['campfire', 'firepit'].includes(step.item) && ['prepare', 'place'].includes(step.kind)) return policy.camp
  return true
}

export function lighting(game, policy, previous) {
  const s = game.survival
  if (!s || !policy) return
  const night = game.phase === 'night'
  const seconds = night ? 0 : game.secondsToNight
  const dawn = night || game.phase === 'dusk' ? s.untilDay : undefined
  const fire = s.camp?.burning && s.camp.distance <= 4 ? s.camp : undefined
  const torch = game.equipment?.hands === 'torch' && s.torchSeconds > 0
  const spare = policy.torch && s.spareSeconds > 0
  const recipe = name => game.recipes?.[name]?.known && game.recipes[name].materials && game.recipes[name].space !== false
  const provision = (step, reason) => ({ step, reason })
  const wait = reason => provision({ kind: 'wait', seconds: 10 }, reason)
  if (game.hunger < .2 && policy.eat) {
    const food = Object.keys(s.foods ?? {}).filter(i => game.inventory?.[i] > 0 && s.foods[i] > 0)
      .sort((a,b) => s.foods[b] - s.foods[a])[0]
    if (food) return provision({ kind: 'eat', item: food }, '优先补充饱食度')
  }
  if (torch && !night && seconds > 12 && !game.inventoryFull && game.capabilities.includes('unequip')) {
    return provision({ kind: 'unequip', slot: 'hands' }, '天黑前收好自动装备的火把')
  }
  if (night && s.fullMoon && game.inLight) return wait('满月有光，保留燃料')
  if (policy.move && !fire && s.camp?.burning && s.camp.distance > 4 && !s.hot && seconds <= 35 && !torch
    && game.capabilities.includes('approach') && game.targets?.some(t => t.kind === 'fuel' && t.id === s.camp.id)) {
    return provision({ kind: 'approach', target: s.camp.id }, '返回当前可见的营火')
  }
  const remaining = fire?.fuelSeconds
  const enough = Number.isFinite(remaining) && Number.isFinite(dawn) && remaining >= dawn + 3
  const available = Object.entries(s.fuels ?? {}).filter(([i,n]) => n > 0 && game.inventory?.[i] > 0)
  if (fire && !enough && remaining <= 45 && fire.fuelFraction < .7 && !s.hot && policy.fuel
    && seconds <= 45 && game.targets?.some(t => t.kind === 'fuel' && t.id === fire.id)) {
    const need = Math.max(10, (dawn ?? 60) + 3 - remaining)
    // Choose the smallest adequate fuel, or the largest partial contribution.
    const cost = n => n >= need ? n - need : 10000 - n
    const [item] = available.sort((a,b) => cost(a[1]) - cost(b[1]))[0] ?? []
    if (item) return provision({ kind: 'fuel', target: fire.id, item }, '按剩余夜长补充一次燃料')
  }
  const canPlace = policy.camp && policy.craft && recipe('campfire') && previous?.code !== 'placement_blocked'
  if (!fire && !s.hot && canPlace && seconds <= 35 && !s.camp && !torch) {
    return provision({ kind: 'place', item: 'campfire' }, '临近入夜，在空地建营火')
  }
  if ((!fire || remaining <= 12 || (night && !game.inLight)) && !torch && spare && seconds <= 10) {
    return provision({ kind: 'equip', item: 'torch', slot: 'hands' }, '启用备用火把')
  }
  if (!enough && !spare && policy.torch && policy.craft && recipe('torch')
      && (!torch || s.torchSeconds < (dawn ?? 30)) && (!fire || !available.length || remaining < 45)) {
    return provision({ kind: 'craft', item: 'torch' }, '预备备用火把')
  }
  if (night && !game.inLight) return { reason: '照明不足，无法安全等待。' }
  if (!night && !fire && !torch && !spare && !canPlace) {
    return { prepare: policy.torch && policy.craft && game.recipes?.torch?.known ? 'torch' : undefined,
      reason: '没有现成照明或备用方案，需要准备材料。' }
  }
  if (night && !fire && !torch && !spare && s.camp?.distance > 4) return { reason: '需要重新接近安全光源。' }
  if (!night && Number.isFinite(seconds) && seconds > 60) {
    return { done: true, reason: '基础照明已就绪且距入夜尚早，交还决策利用剩余时间。' }
  }
  return wait(enough ? '营火预计足够，继续观察' : '持续观察照明和燃料')
}
