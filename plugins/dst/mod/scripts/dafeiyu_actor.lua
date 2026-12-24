local Actor = {}
local Walk = require("dafeiyu_walk")
local Scan = require("dafeiyu_scan")
local ExploredMap = require("dafeiyu_map")
local Watch = require("dafeiyu_watch")
local Work = require("dafeiyu_work")
local Survival = require("dafeiyu_survival")
Actor.attach, Actor.detach = Survival.attach, Survival.detach
local radius = 16
local excluded = { "INLIMBO", "FX", "NOCLICK", "player" }
local capabilities = { "gather", "pickup", "pick", "chop", "mine", "dig", "approach",
    "craft", "place", "equip", "unequip", "fuel", "eat", "give", "cook", "open", "take", "store", "attack", "retreat" }
local storage = { treasurechest = true, dragonflychest = true, icebox = true, saltbox = true }
local recipes = { axe = "craft", pickaxe = "craft", shovel = "craft", torch = "craft",
    backpack = "craft", campfire = "place", firepit = "place", science_machine = "place" }
local verbs = { pickup = ACTIONS.PICKUP, pick = ACTIONS.PICK, chop = ACTIONS.CHOP, mine = ACTIONS.MINE, dig = ACTIONS.DIG }
local workVerbs = { [ACTIONS.CHOP] = "chop", [ACTIONS.MINE] = "mine", [ACTIONS.DIG] = "dig" }
local slots = { hands = EQUIPSLOTS.HANDS, head = EQUIPSLOTS.HEAD, body = EQUIPSLOTS.BODY }
Actor.walkScope = Walk.scope

local function reach(state)
    return state.walk ~= nil and state.walk.reach or radius
end

local function component(body, name)
    return body.components[name]
end

local function percent(body, name)
    local value = component(body, name)
    return value ~= nil and value.GetPercent ~= nil and value:GetPercent() or nil
end

local function gear(body)
    local inv, equipped = component(body, "inventory"), {}
    for name, slot in pairs(slots) do
        local item = inv:GetEquippedItem(slot)
        if item ~= nil then equipped[name] = item.prefab end
    end
    return equipped
end

local function stackSize(item)
    local stack = component(item, "stackable")
    return stack ~= nil and stack:StackSize() or 1
end

local function count(body, prefab)
    local total = 0
    component(body, "inventory"):ForEachItem(function(item)
        if item.prefab == prefab then total = total + stackSize(item) end
    end)
    return total
end

local function owned(body, prefab)
    local item
    component(body, "inventory"):ForEachItem(function(candidate)
        if item == nil and candidate.prefab == prefab then item = candidate end
    end)
    return item
end

local function ingredientCost(builder, ingredient)
    return math.max(1, RoundBiasedUp(ingredient.amount * builder.ingredientmod))
end

local function inventorySpace(inv)
    local overflow = inv:GetOverflowContainer()
    return not inv:IsFull() or (overflow ~= nil and not overflow:IsFull())
end

local function craftSpace(inv, builder, recipe)
    if inventorySpace(inv) then return true end
    if builder.freebuildmode then return false end
    -- The native builder may free a pocket slot while consuming its selected ingredients.
    local selected = builder:GetIngredients(recipe.name)
    if selected == nil then return false end
    for _, entities in pairs(selected) do
        for entity, amount in pairs(entities) do
            if amount >= stackSize(entity) then
                for _, pocket in pairs(inv.itemslots) do
                    if pocket == entity then return true end
                end
            end
        end
    end
    return false
end

local function gatherSpace(inv, candidate)
    if candidate.kind == "pickup" then return inv:CanAcceptCount(candidate.entity, 1) > 0 end
    if inventorySpace(inv) then return true end
    local available = false
    inv:ForEachItem(function(item)
        if not available and item.prefab == candidate.item then available = inv:CanAcceptCount(item, 1) > 0 end
    end)
    return available
end

local function describe(entity)
    if entity:HasTag("player") then
        if not entity:HasTag("playerghost") and component(entity, "trader") ~= nil then return "give", entity.prefab end
        return nil
    end
    local pick = component(entity, "pickable")
    local pickup = component(entity, "inventoryitem")
    local work = component(entity, "workable")
    local fire = component(entity, "fueled")
    if pickup ~= nil and pickup.owner == nil and pickup.canbepickedup and not entity:HasTag("heavy") then
        return "pickup", entity.prefab
    end
    if pick ~= nil and pick.product ~= nil and pick:CanBePicked() and not entity:HasTag("burnt") then
        return "pick", pick.product
    end
    if work ~= nil and work:CanBeWorked() and not entity:HasTag("burnt") then
        local kind = workVerbs[work:GetWorkAction()]
        if kind ~= nil then return kind, entity.prefab end
    end
    if fire ~= nil and (entity.prefab == "campfire" or entity.prefab == "firepit") and not fire:IsEmpty() then
        return "fuel", entity.prefab
    end
    if storage[entity.prefab] and component(entity, "container") ~= nil then return "open", entity.prefab end
    local health = component(entity, "health")
    if (entity:HasTag("hostile") or entity:HasTag("monster")) and health ~= nil and not health:IsDead()
        and component(entity, "combat") ~= nil then return "attack", entity.prefab end
end

local function inScope(state, target)
    return target ~= nil and target ~= state.body and target:IsValid() and not target:HasTag("INLIMBO")
        and target:GetDistanceSqToPoint(state.origin:Get()) <= reach(state) ^ 2
        and state.body:GetDistanceSqToInst(target) <= radius * radius
end

local function targets(state)
    local body = state.body
    local x, y, z = body.Transform:GetWorldPosition()
    local result = {}
    for _, entity in ipairs(TheSim:FindEntities(x, y, z, radius, nil, excluded)) do
        if inScope(state, entity)
            and (state.objective == nil or ExploredMap.visible(body, entity:GetPosition()) ~= false) then
            local kind, item = describe(entity)
            if kind ~= nil then
                table.insert(result, { entity = entity, kind = kind, item = item, distance = body:GetDistanceSqToInst(entity) })
            end
            local scanId = Scan.target(body, entity)
            if scanId ~= nil then
                table.insert(result, { entity = entity, kind = "scan", item = entity.prefab, distance = body:GetDistanceSqToInst(entity) })
            end
        end
    end
    for _, player in ipairs(AllPlayers) do
        if inScope(state, player) and describe(player) == "give" then
            table.insert(result, { entity = player, kind = "give", item = player.prefab, distance = body:GetDistanceSqToInst(player) })
        end
    end
    table.sort(result, function(a, b)
        return a.distance == b.distance and a.entity.GUID < b.entity.GUID or a.distance < b.distance
    end)
    return result
end

local function warning(code)
    if code == "fire" then return "角色正在受到火焰伤害，已停止，请立即手动远离火源！" end
    return "当前环境有危险，已停止，请手动操作。"
end

local function threat(body, intentionalTarget)
    local health = component(body, "health")
    if health and health.takingfiredamage then return "fire" end
    local state = TheWorld.state
    if state.isnight and not state.isfullmoon and not body:IsInLight() and not CanEntitySeeInDark(body) then return "dark" end
    local x, y, z = body.Transform:GetWorldPosition()
    for _, entity in ipairs(TheSim:FindEntities(x, y, z, 7, nil, excluded)) do
        local combat = component(entity, "combat")
        if entity ~= intentionalTarget and combat ~= nil and combat.target == body then return "threat" end
    end
end

local function completion(state, outcome, code, detail, event)
    local plan = state.plan
    state.plan = nil
    Actor.stop(state)
    if plan and plan.localGuard then
        state.rescue.settle = GetTime() + .4
        if outcome ~= "done" then state.rescue.error = detail end
        return
    end
    if plan ~= nil then
        if event ~= nil and event.kind == "entity_seen" then state.lastSighting = event.target end
        state.onResult({ planId = plan.id, outcome = outcome, code = code, detail = detail,
            effects = plan.effects, event = event })
    end
end

function Actor.stop(state)
    local operation = state.op
    state.op = nil
    local body = state.body
    if operation == nil then return end
    if operation.cleanup ~= nil then operation.cleanup() end
    if not body:IsValid() then return end
    local locomotor = component(body, "locomotor")
    if operation.scan ~= nil then operation.scan:stop() end
    if locomotor == nil then return end
    if operation.move or (operation.buffered ~= nil
        and (body:GetBufferedAction() == operation.buffered or locomotor.bufferedaction == operation.buffered)) then
        if body:GetBufferedAction() == operation.buffered then body:ClearBufferedAction() end
        locomotor:Clear()
        locomotor:Stop()
    end
end

local function submit(state, verb, target, item, point, recipe, after, cleanup)
    local body = state.body
    local buffered = BufferedAction(body, target, verb, item, point, recipe)
    local op = { buffered = buffered, target = target, untilTime = GetTime() + 12, cleanup = cleanup }
    state.op = op
    op.finish = function(ok, code)
        if state.op ~= op then return end
        Actor.stop(state)
        after(ok, code)
    end
    buffered:AddSuccessAction(function() op.finish(true) end)
    buffered:AddFailAction(function() op.finish(false, "action_failed") end)
    component(body, "playercontroller"):DoAction(buffered)
end

local function placement(state, recipe)
    local body = state.body
    local origin = body:GetPosition()
    -- The nearest ring is often entirely inside the spread radius of the
    -- stump we just harvested. Search farther before declaring the site blocked.
    local camp = recipe.name == "campfire"
    local limit = camp and state.walk and state.walk.frontiers and state.canMove and math.min(9, state.walk.remaining) or 3
    for distance = 3, math.max(3, limit), 3 do
        for i = 0, 7 do
            local theta = i * math.pi / 4
            local point = origin + Vector3(math.cos(theta) * distance, 0, math.sin(theta) * distance)
            if point:DistSq(state.origin) <= reach(state) ^ 2 and TheWorld.Map:IsPassableAtPoint(point:Get())
                and not TheWorld.Map:IsGroundTargetBlocked(point)
                and (not camp or Survival.clearSite(point))
                and TheWorld.Map:CanDeployRecipeAtPoint(point, recipe, 0, body) then return point end
        end
    end
end

local function workTool(body, verb, target)
    local held = component(body, "inventory"):GetEquippedItem(EQUIPSLOTS.HANDS)
    return Work.supports(body, held, verb) and target ~= nil and held or nil
end

local function advance(state)
    state.plan.step = state.plan.step + 1
    state.plan.gatherStart = nil
    if state.plan.steps[state.plan.step] == nil then
        completion(state, "done", "segment_done", "这一段动作已完成。")
    end
end

local function move(state, target, point, after, travel)
    local now = GetTime()
    local op = { move = true, target = target, point = point, untilTime = now + (travel ~= nil and travel.seconds or 10),
        travel = travel }
    state.op = op
    op.finish = function(ok, code, event)
        if state.op ~= op then return end
        Actor.stop(state)
        after(ok, code, event)
    end
    local locomotor = component(state.body, "locomotor")
    if point ~= nil then locomotor:GoToPoint(point, nil, true)
    else locomotor:GoToEntity(target, nil, true) end
end

local watchMessages = {
    entity_seen = "途中发现了指定目标。",
    new_tiles = "已揭示指定数量的新地块。",
    water = "已到达水边。",
    dusk = "已到黄昏，停止移动。",
    night = "已入夜，停止移动。",
    walk_limit = "已用完本次指令的移动预算。",
}

local function testable(state, entity, kind)
    return state.trials and not state.trialSpent and Work.trialSource(entity, kind)
        and ExploredMap.visible(state.body, entity:GetPosition()) == true
end

local function watchedTravel(state, step)
    local now, origin = GetTime(), state.body:GetPosition()
    local conditions = {}
    for _, condition in ipairs(step.stopWhen or {}) do table.insert(conditions, condition) end
    if step.stopAt == "water" then table.insert(conditions, { kind = "water" }) end
    local filter
    if state.objective ~= nil then
        filter = function(entity)
            if not inScope(state, entity) then return false end
            local kind = describe(entity)
            return kind == "pick" or kind == "pickup" or (state.useTools and Work.material(entity, kind) ~= nil)
                or testable(state, entity, kind)
        end
    elseif state.journey then
        filter = function(entity)
            if not inScope(state, entity) then return false end
            local pick = component(entity, "pickable")
            if pick ~= nil and (not pick:CanBePicked() or entity:HasTag("burnt")) then return false end
            local pickup = component(entity, "inventoryitem")
            if pickup ~= nil and (pickup.owner ~= nil or not pickup.canbepickedup or entity:HasTag("heavy")) then return false end
            return true
        end
    end
    local watcher, watchError = Watch.start(state.body, conditions, filter)
    if watchError ~= nil then return completion(state, "failed", watchError, "当前角色的地图观测暂不可用。") end
    local initialHit = Watch.check(watcher, state.body)
    if initialHit ~= nil then return completion(state, "done", initialHit.kind, watchMessages[initialHit.kind], initialHit) end
    if state.walk == nil or state.walk.remaining < 1 then
        return completion(state, "failed", "walk_limit", watchMessages.walk_limit)
    end

    local point, code, detail, route
    if step.kind == "walk_to" then
        if not state.walk.frontiers then
            return completion(state, "failed", "walk_not_authorized", "此指令没有授权向地图目标移动。")
        end
        route = ExploredMap.route(state, step.target)
        if route == nil or #route == 0 or route[1]:DistSq(origin) > 49 then
            return completion(state, "failed", "map_target_unavailable", "这个地图目标的已知路线已失效。")
        end
        point = route[1]
    else
        point, code, detail = Walk.next(state, step)
        if code == "water_reached" then
            return completion(state, "done", "water", watchMessages.water, { kind = "water" })
        end
        if point == nil then return completion(state, "failed", code, detail) end
    end

    local travel = { route = route, index = 1, watcher = watcher, seconds = step.maxSeconds or (route ~= nil and 18 or 10),
        lastPosition = origin, lastProgressAt = now, travelled = 0 }
    ExploredMap.noteTravel(state, origin)
    move(state, nil, point, function(ok, failure, event)
        local destination = state.body:GetPosition()
        if travel.travelled > .5 then
            table.insert(state.plan.effects, { kind = step.kind, target = step.target, direction = step.direction,
                distance = travel.travelled, nearWater = Walk.nearWater(destination), verified = true })
        end
        if event ~= nil then
            return completion(state, "done", event.kind, watchMessages[event.kind], event)
        end
        if not ok then
            if step.target ~= nil then
                state.blockedFrontiers = state.blockedFrontiers or {}
                state.blockedFrontiers[step.target] = true
            end
            local message = failure == "move_timeout" and "已到这段移动的时限。" or "这段路受阻，无法到达选定目标。"
            return completion(state, "failed", failure, message)
        end
        advance(state)
    end, travel)
end

local function updateTravel(state, op, now)
    local travel, body = op.travel, state.body
    local position = body:GetPosition()
    local distance = math.sqrt(position:DistSq(travel.lastPosition))
    travel.lastPosition = position
    travel.travelled = travel.travelled + distance
    state.walk.remaining = math.max(0, state.walk.remaining - distance)
    if state.walk.adaptive then state.walk.spent = state.walk.spent + distance end
    if distance > .05 then
        travel.lastProgressAt = now
        ExploredMap.noteTravel(state, position)
    end
    local reached = position:DistSq(op.point) <= 1.5
    local nextPoint = travel.route ~= nil and travel.route[travel.index + 1] or nil
    local event = Watch.check(travel.watcher, body)
    if event ~= nil then return op.finish(true, event.kind, event) end
    if state.walk.remaining <= 0 then return op.finish(true, "walk_limit", { kind = "walk_limit" }) end
    if now >= op.untilTime then return op.finish(false, "move_timeout") end
    if reached then
        if nextPoint == nil then return op.finish(true) end
        travel.index = travel.index + 1
        op.point = nextPoint
        travel.lastProgressAt = now
        component(body, "locomotor"):GoToPoint(nextPoint, nil, true)
    elseif now - travel.lastProgressAt >= 3.5 then
        return op.finish(false, "not_reachable")
    end
end

local function explorationStop(state)
    local scope = state.walk
    if scope == nil then return nil end
    if scope.untilPhase == "dusk" and (TheWorld.state.isdusk or TheWorld.state.isnight) then return "dusk" end
    if scope.untilPhase == "night" and TheWorld.state.isnight then return "night" end
end

local function walkWasHalted(state)
    local stop = explorationStop(state)
    if stop ~= nil then return stop end
    if state.walk ~= nil and state.walk.remaining < 1 then return "walk_limit" end
end

local function stopExploration(state, kind)
    local event = { kind = kind }
    local op = state.op
    if op ~= nil and op.travel ~= nil then
        op.finish(true, kind, event)
    else
        completion(state, "done", kind, watchMessages[kind], event)
    end
end

-- An exploration deadline applies to the whole command, including pickup or gather steps.
local function applyExplorationDeadline(state)
    local stop = explorationStop(state)
    if stop == nil then return false end
    stopExploration(state, stop)
    return true
end

local function scan(state, step, target)
    local body = state.body
    local tool = owned(body, "wx78_scanner_item")
    local setup, code, detail = Scan.prepare(body, target, tool)
    if setup == nil then return completion(state, "failed", code, detail) end
    submit(state, ACTIONS.DEPLOY, nil, tool, setup.point, nil, function(ok, failure)
        if not ok then return completion(state, "failed", failure, "原版扫描器部署没有完成。") end
        local watcher = Scan.afterDeploy(body, setup)
        if watcher == nil then return completion(state, "failed", "scanner_missing", "没找到刚部署的扫描器。") end
        local op = { scan = watcher, untilTime = GetTime() + 36 }
        state.op = op
        op.finish = function(scanned, resultCode, message)
            if state.op ~= op then return end
            Actor.stop(state)
            if not scanned then return completion(state, "failed", resultCode, message) end
            table.insert(state.plan.effects, { kind = "scan", item = setup.id, target = step.target, verified = true })
            advance(state)
        end
    end)
end

local function transfer(state, step, target, initial)
    local body = state.body
    local container = component(target, "container")
    if not container:IsOpenedBy(body) or body:GetDistanceSqToInst(target) > 16 then
        return completion(state, "failed", "container_closed", "请先打开指定箱子并站在旁边。")
    end
    local taking = step.kind == "take"
    local from = taking and container or component(body, "inventory")
    for slot = 1, from:GetNumSlots() do
        local item = from:GetItemInSlot(slot)
        if item ~= nil and item.prefab == step.item then
            local quantity = math.min(step.count, stackSize(item))
            if taking then from:MoveItemFromCountOfSlot(slot, body, quantity, body)
            else from:MoveItemFromCountOfSlot(slot, target, quantity) end
            local updated = count(body, step.item)
            if (taking and updated > initial) or (not taking and updated < initial) then
                table.insert(state.plan.effects, { kind = step.kind, item = step.item, target = step.target,
                    before = initial, after = updated, verified = true })
                return advance(state)
            end
            return completion(state, "failed", "transfer_blocked", "原版容器操作没有移动指定物品。")
        end
    end
    return completion(state, "failed", "missing_item", "来源中没有指定物品。")
end

local function perform(state, step)
    local body, plan = state.body, state.plan
    local inv = component(body, "inventory")
    local kind, item = step.kind, step.item
    local target = step.target ~= nil and Ents[tonumber(step.target) or -1] or nil
    local currentKind, product
    if inScope(state, target) then currentKind, product = describe(target) end
    if kind == "wait" and state.journey and type(step.seconds) == "number" and step.seconds >= 1 and step.seconds <= 30 then
        local now = GetTime()
        if plan.waitUntil == nil then
            plan.waitUntil, plan.waitPhase, plan.waitLight = now + step.seconds, TheWorld.state.phase, body:IsInLight()
        end
        if now >= plan.waitUntil or plan.waitPhase ~= TheWorld.state.phase or plan.waitLight ~= body:IsInLight() then
            plan.waitUntil = nil
            return completion(state, "done", "observed", "等待结束或环境已变化，重新检查。")
        end
        return
    end
    if kind == "walk" or kind == "walk_to" then return watchedTravel(state, step) end
    if kind == "scan" then
        if not inScope(state, target) then return completion(state, "failed", "target_missing", "扫描目标已离开附近范围。") end
        return scan(state, step, target)
    end
    local verb, tool, point, recipe, gatherPrefab, gatherAction
    local gathering = kind == "gather"
    local initial = item ~= nil and count(body, item) or nil
    local gatherTarget
    if gathering then
        plan.gatherStart = plan.gatherStart or initial
        gatherTarget = step.bestEffort and math.max(step.count, plan.gatherStart + 1) or step.count
        if initial >= gatherTarget then return advance(state) end
        for _, candidate in ipairs(targets(state)) do
            if candidate.item == item and (candidate.kind == "pickup" or candidate.kind == "pick")
                and (state.objective == nil or gatherSpace(inv, candidate)) then
                target, verb = candidate.entity, verbs[candidate.kind]
                gatherPrefab, gatherAction = target.prefab, candidate.kind
                break
            end
        end
        if verb == nil then
            if step.bestEffort and initial > plan.gatherStart then
                return completion(state, "done", "available_gathered", "已采到现有资源，附近暂无更多。")
            end
            return completion(state, "failed", "target_missing", "指令范围内缺少可采集的 " .. item)
        end
    elseif kind == "approach" or kind == "retreat" then
        if currentKind == nil and not (kind == "approach" and inScope(state, target) and Scan.target(body, target) ~= nil) then
            return completion(state, "failed", "target_missing", "指定目标已失效或不在指令范围内。")
        end
        if kind == "retreat" then
            if currentKind ~= "attack" then return completion(state, "failed", "unsupported", "撤离需指定附近的威胁。") end
            local away = body:GetPosition() - target:GetPosition()
            if away:LengthSq() > .01 then point = body:GetPosition() + away:GetNormalized() * 5 end
            if point == nil or point:DistSq(state.origin) > radius * radius or not TheWorld.Map:IsPassableAtPoint(point:Get())
                or TheWorld.Map:IsGroundTargetBlocked(point) then
                return completion(state, "failed", "not_reachable", "附近没有可用的撤离位置。")
            end
        elseif body:GetDistanceSqToInst(target) <= 9 then return advance(state) end
        move(state, target, point, function(ok, code)
            if not ok then return completion(state, "failed", code, "未能走到指定目标。") end
            table.insert(plan.effects, { kind = kind, target = step.target, verified = true })
            advance(state)
        end)
        return
    elseif verbs[kind] ~= nil then
        if currentKind ~= kind then return completion(state, "failed", "target_missing", "指定目标的动作已失效。") end
        verb = verbs[kind]
        if workVerbs[verb] ~= nil then
            tool = workTool(body, verb, target)
            if tool == nil then return completion(state, "failed", plan.job and "tool_broken" or "missing_tool", "需先装备适合这个动作的工具。") end
            return Work.hit(state, step, target, tool, verb, targets, submit, advance, completion)
        else
            item, initial = product, count(body, product)
            gatherPrefab, gatherAction = target.prefab, kind
        end
    elseif kind == "craft" or kind == "place" then
        recipe = recipes[item] == kind and GetValidRecipe(item) or nil
        local builder = component(body, "builder")
        if recipe == nil or builder == nil or not builder:KnowsRecipe(recipe) then
            return completion(state, "failed", "recipe_unavailable", "配方或科技条件不可用。")
        end
        if not builder:HasIngredients(recipe) then
            return completion(state, "failed", "missing_ingredients", "材料不足。")
        end
        if state.objective ~= nil and not craftSpace(inv, builder, recipe) then
            return completion(state, "failed", "inventory_full", "背包没有可用的收纳空间。")
        end
        if kind == "place" then
            point = placement(state, recipe)
            if point == nil then return completion(state, "failed", "placement_blocked", "附近没有可放置的位置。") end
        else
            point = body:GetPosition()
        end
        recipe, verb = item, ACTIONS.BUILD
    elseif kind == "fuel" or kind == "give" or kind == "cook" then
        tool = owned(body, item)
        if tool == nil or currentKind ~= (kind == "cook" and "fuel" or kind) then
            return completion(state, "failed", "missing_item_or_target", "指定物品或目标不可用。")
        end
        if kind == "fuel" and component(tool, "fuel") ~= nil then
            local f = component(target, "fueled")
            if not f:CanAcceptFuelItem(tool) or f:GetPercent() >= .95 then
                return completion(state, "failed", "fuel_rejected", "燃料不匹配或营火已满。")
            end
            if state.protect and (f:GetPercent() >= .7 or Survival.sample(state).hot) then
                return completion(state, "failed", "fuel_unsafe", "营火燃料充足或体温过高，停止添柴。")
            end
            verb = ACTIONS.ADDFUEL
        elseif kind == "give" then verb = ACTIONS.GIVETOPLAYER
        elseif kind == "cook" and component(target, "cooker") ~= nil and not tool:HasTag("alive")
            and component(target, "cooker"):CanCook(tool, body) then verb = ACTIONS.COOK
        else return completion(state, "failed", "invalid_item", "指定物品无法用于这一步。") end
    elseif kind == "open" or kind == "take" or kind == "store" then
        if currentKind ~= "open" then return completion(state, "failed", "target_missing", "指定储物箱不可用。") end
        local container = component(target, "container")
        if kind ~= "open" then return transfer(state, step, target, initial) end
        if container:IsOpenedBy(body) then return advance(state) end
        if not container:CanOpen() then return completion(state, "failed", "container_closed", "当前无法打开指定箱子。") end
        verb = ACTIONS.RUMMAGE
    elseif kind == "attack" then
        local combat = component(body, "combat")
        if currentKind ~= "attack" or combat == nil or not combat:CanTarget(target) or combat:GetWeapon() == nil then
            return completion(state, "failed", "invalid_attack", "指定目标无法攻击或角色未装备武器。")
        end
        tool, verb = combat:GetWeapon(), ACTIONS.ATTACK
    elseif kind == "equip" or kind == "unequip" or kind == "eat" then
        if kind == "unequip" then
            tool = slots[step.slot] ~= nil and inv:GetEquippedItem(slots[step.slot]) or nil
            if tool == nil then return advance(state) end
            if inv:IsFull() or not component(tool, "inventoryitem").cangoincontainer then
                return completion(state, "failed", "inventory_full", "需要空位保存卸下的装备。")
            end
            verb = ACTIONS.UNEQUIP
        else
            tool = owned(body, item)
            if tool == nil then return completion(state, "failed", "missing_item", "背包没有指定物品。") end
            if kind == "eat" then
                local eater = component(body, "eater")
                if eater == nil or not eater:CanEat(tool) then
                    return completion(state, "failed", "not_edible", "当前角色无法吃这个物品。")
                end
                verb = ACTIONS.EAT
            else
                local equippable = component(tool, "equippable")
                if equippable == nil or (step.slot ~= nil and slots[step.slot] ~= equippable.equipslot) then
                    return completion(state, "failed", "unsupported_equip", "物品不能装备在指定位置。")
                end
                local current = inv:GetEquippedItem(equippable.equipslot)
                if current == tool then return advance(state) end
                if current ~= nil and inv:IsFull() then
                    return completion(state, "failed", "inventory_full", "需要空位保存替下的装备。")
                end
                verb = ACTIONS.EQUIP
            end
        end
    else
        return completion(state, "failed", "unsupported", "当前版本不支持这个动作。")
    end
    local oldFuel = kind == "fuel" and target.components.fueled.currentfuel or nil
    local targetHealth = kind == "attack" and component(target, "health").currenthealth or nil
    local gatherId = gatherAction and tostring(target.GUID) or nil
    submit(state, verb, target, tool, point, recipe, function(ok, code)
        if not ok then return completion(state, "failed", code, "原版游戏动作没有完成。") end
        local after = item ~= nil and count(body, item) or nil
        if (gathering or kind == "craft" or kind == "pickup" or kind == "pick") and after <= initial then
            return completion(state, "failed", "no_inventory_change", "动作回执未显示背包新增目标物品。")
        end
        if kind == "equip" and inv:GetEquippedItem(tool.components.equippable.equipslot) ~= tool then
            return completion(state, "failed", "equip_failed", "装备栏没有出现指定工具。")
        end
        if (kind == "give" or kind == "cook" or kind == "fuel" or kind == "eat") and after >= initial then
            return completion(state, "failed", "no_inventory_change", "动作回执未显示指定物品被使用。")
        end
        local currentHealth = targetHealth ~= nil and target:IsValid() and component(target, "health") or nil
        if currentHealth ~= nil and currentHealth.currenthealth >= targetHealth then
            return completion(state, "failed", "no_hit", "攻击没有造成可验证的效果。")
        end
        local effect = { kind = kind, item = item, target = step.target, before = initial, after = after, verified = true }
        if kind == "fuel" then
            local f = target:IsValid() and target.components.fueled
            if not f or f.currentfuel <= oldFuel then
                return completion(state, "failed", "fuel_unconfirmed", "未确认燃料增加，请重新检查。")
            end
            effect.fuelBefore, effect.fuelAfter = oldFuel, f.currentfuel
        end
        if kind == "place" and point ~= nil then
            effect.tileX, effect.tileZ = TheWorld.Map:GetTileXYAtPoint(point:Get())
        end
        if gatherAction ~= nil then
            effect.prefab, effect.action, effect.sourceId = gatherPrefab, gatherAction, gatherId
            local acquired = owned(body, item)
            local edible = acquired and component(acquired, "edible")
            local eater = component(body, "eater")
            effect.food = edible and eater and eater:CanEat(acquired) and (edible.hungervalue or 0) > 0 or nil
        end
        if state.objective ~= nil and kind == "craft" then
            if item ~= state.objective.item then state.madeTools[item] = true end
            effect.sampledAt = GetTime()
            effect.day, effect.phase = TheWorld.state.cycles + 1, TheWorld.state.phase
        end
        table.insert(plan.effects, effect)
        if #plan.effects >= 18 and gathering and after < gatherTarget then
            return completion(state, "done", "partial_batch", "已完成一段采集，仍需根据背包核对余量。")
        end
        if not gathering or after >= gatherTarget then advance(state) end
    end)
end

local toolRecipes = { chop = "axe", mine = "pickaxe" }

local function activeRecipe(state, step)
    local product = state.objective.item
    if step.dependencies == nil then return product end
    if not state.craftTools or not state.useTools or type(step.dependencies) ~= "table"
        or #step.dependencies < 1 or #step.dependencies > 2 or step.kind == "walk_to" then return nil end
    local used = { [product] = true }
    for _, link in ipairs(step.dependencies) do
        if type(link) ~= "table" or type(link.tool) ~= "string" or used[link.tool]
            or toolRecipes[link.action] ~= link.tool or state.madeTools[link.tool]
            or type(link.targets) ~= "table" or #link.targets < 1 or #link.targets > 3 then return nil end
        used[link.tool] = true
        product = link.tool
    end
    return product
end

local function recipeCost(builder, recipe, item)
    for _, ingredient in ipairs(recipe.ingredients or {}) do
        if ingredient.type == item then return ingredientCost(builder, ingredient) end
    end
    return 0
end

-- Recheck the entire justification before spending resources, including every work swing.
-- Only source IDs actually offered in this observation are valid. Ignore predicted JS yields.
local function liveRecipe(state, step, builder)
    local parent = GetValidRecipe(state.objective.item)
    if parent == nil or not builder:KnowsRecipe(parent) then return nil end
    if step.dependencies == nil then return parent end
    local inv = component(state.body, "inventory")
    local seen, reserved = {}, {}
    for _, link in ipairs(step.dependencies) do
        local child = GetValidRecipe(link.tool)
        if child == nil or not builder:KnowsRecipe(child) or builder:HasIngredients(parent) then return nil end
        local existing = false
        inv:ForEachItem(function(item)
            if item.prefab == link.tool or Work.supports(state.body, item, verbs[link.action]) then existing = true end
        end)
        if existing then return nil end
        local needed = recipeCost(builder, parent, link.material)
        if needed == 0 then return nil end
        local _, have = inv:Has(link.material, needed, true)
        local cost = recipeCost(builder, child, link.material)
        if have >= needed or have < cost then return nil end
        for item, kept in pairs(reserved) do
            local spent = recipeCost(builder, child, item)
            if spent > 0 and not inv:Has(item, kept + spent, true) then return nil end
        end
        reserved[link.material] = cost
        -- A direct pickup or harvest may have appeared while dsh was planning.
        if step.kind == "craft" then
            for _, entry in ipairs(targets(state)) do
                if entry.item == link.material and (entry.kind == "pickup" or entry.kind == "pick")
                    and gatherSpace(inv, entry) then return nil end
            end
        end
        local supply = 0
        for _, id in ipairs(link.targets) do
            if type(id) ~= "string" or seen[id] or not state.workSources[id] then return nil end
            seen[id] = true
            local entity = Ents[tonumber(id) or -1]
            if not inScope(state, entity) or describe(entity) ~= link.action
                or ExploredMap.visible(state.body, entity:GetPosition()) == false then return nil end
            local material, amount = Work.material(entity, link.action)
            if material == nil or material ~= link.material then return nil end
            supply = supply + amount
        end
        if have - cost + supply < needed then return nil end
        parent = child
    end
    return parent
end

local function authorizedStep(state, step)
    if type(step) ~= "table" then return false end
    if step.trial ~= nil then
        local id = step.workTarget or step.target
        if step.trial ~= true or not state.trials or state.trialSpent or step.dependencies ~= nil
            or (step.kind ~= "equip" and step.kind ~= "chop" and step.kind ~= "mine")
            or not state.trialSources[id] or (state.trialTarget and state.trialTarget ~= id) then return false end
    end
    local product = activeRecipe(state, step)
    if product == nil then return false end
    if step.kind == "craft" then return step.item == product end
    if step.kind == "walk_to" then
        return state.walk.frontiers and type(step.target) == "string" and type(step.maxSeconds) == "number"
            and step.maxSeconds >= 2 and step.maxSeconds <= 16
    end
    if state.useTools and (step.kind == "equip" or step.kind == "chop" or step.kind == "mine") then
        local equip = step.kind == "equip"
        local target = equip and step.workTarget or step.target
        if type(target) ~= "string" or not target:match("^%d+$") then return false end
        if equip and (step.slot ~= "hands" or type(step.item) ~= "string" or step.target ~= nil) then return false end
        if not equip and (step.finish ~= true or step.workTarget ~= nil) then return false end
        return step.material == "twigs" or step.material == "flint"
    end
    if step.kind ~= "gather" or step.bestEffort or type(step.item) ~= "string" or type(step.count) ~= "number"
        or step.count < 1 or step.count > 40 or step.count ~= math.floor(step.count) then return false end
    local recipe = GetValidRecipe(product)
    for _, ingredient in ipairs(recipe ~= nil and recipe.ingredients or {}) do
        if ingredient.type == step.item then return true end
    end
    return false
end

local function freshStep(state, plan, now)
    if not plan.started and (type(plan.sampledAt) ~= "number" or type(plan.maxAge) ~= "number" or plan.maxAge <= 0
        or math.abs(plan.sampledAt - state.sampledAt) > .001 or now - plan.sampledAt > math.min(10, plan.maxAge)
        or plan.sampledAt - now > .001) then return false end
    local step = plan.steps[1]
    local body = state.body
    if state.objective.kind == "inventory_at_least" and count(body, state.objective.item) >= state.objective.count then
        return false
    end
    local builder = component(body, "builder")
    local recipe = builder ~= nil and liveRecipe(state, step, builder) or nil
    if recipe == nil then return false end
    local materials = builder:HasIngredients(recipe)
    if step.kind == "craft" then return materials and craftSpace(component(body, "inventory"), builder, recipe) end
    if materials then return false end
    if step.kind == "walk_to" then return true end
    local work = step.kind == "equip" or step.kind == "chop" or step.kind == "mine"
    if work then
        local entity = Ents[tonumber(step.workTarget or step.target) or -1]
        if not state.useTools or not inScope(state, entity) or not inventorySpace(component(body, "inventory"))
            or ExploredMap.visible(body, entity:GetPosition()) == false then return false end
        local kind = describe(entity)
        if step.trial then
            local offered = state.trialSources[step.workTarget or step.target]
            local clock = TheWorld.net and TheWorld.net.components.clock
            local growth = component(entity, "growable")
            if not offered or not Work.trialSource(entity, kind) or entity.prefab ~= offered.prefab
                or ExploredMap.visible(body, entity:GetPosition()) ~= true
                or offered.stage ~= (growth and growth.stage) or offered.kind ~= kind
                or not TheWorld.state.isday or clock == nil or clock:GetTimeUntilPhase("night") < 60
                or not (kind == "chop" and step.material == "twigs" or kind == "mine" and step.material == "flint") then return false end
            if not plan.started then
                for _, entry in ipairs(targets(state)) do
                    if entry.item == step.material and (entry.kind == "pickup" or entry.kind == "pick") then return false end
                end
            end
        elseif Work.material(entity, kind) ~= step.material then return false end
        if step.kind == "equip" then
            if not Work.supports(body, owned(body, step.item), verbs[kind]) then return false end
        elseif step.kind ~= kind or workTool(body, verbs[kind], entity) == nil then return false end
    end
    for _, ingredient in ipairs(recipe.ingredients) do
        if ingredient.type == (work and step.material or step.item) then
            local needed = ingredientCost(builder, ingredient)
            local _, have = component(body, "inventory"):Has(ingredient.type, needed, true)
            return have < needed and (work or step.count <= count(body, step.item) + needed - have)
        end
    end
    return false
end

local function haltAutonomous(state, code, message, status)
    if state.plan == nil or state.rescue then return state.onStop(code, message, status) end
    state.stopPending = { code = code, message = message, status = status }
    if code == "night" then
        if state.op ~= nil and state.op.travel ~= nil then return stopExploration(state, code) end
        return completion(state, "expired", code, message, { kind = "night" })
    end
    completion(state, status == "cancelled" and "interrupted" or status, code, message)
end

function Actor.accept(state, plan)
    plan.step = 1
    plan.effects = {}
    plan.untilTime = GetTime() + 60
    state.plan = plan
    if state.objective ~= nil and (#plan.steps ~= 1 or not authorizedStep(state, plan.steps[1])) then
        return haltAutonomous(state, "unauthorized_step", "收到超出自主任务授权的动作。", "cancelled")
    end
end

local guardAPI = { move = move, perform = perform, stop = Actor.stop, halt = haltAutonomous }

function Actor.update(state)
    local autonomous = state.objective ~= nil
    if state.stopPending ~= nil or (state.plan == nil and not autonomous and not state.journey) then return end
    local body, now = state.body, GetTime()
    local controller = component(body, "playercontroller")
    if controller == nil or controller.directwalking or controller.dragwalking then
        if autonomous or state.journey then return haltAutonomous(state, "manual_input", "已由玩家打断。", "cancelled") end
        return completion(state, "interrupted", "manual_input", "检测到玩家移动，已停止执行。")
    end
    if body:GetDistanceSqToPoint(state.origin:Get()) > reach(state) ^ 2 + 1 then
        if autonomous or state.journey then return haltAutonomous(state, "out_of_scope", "角色已离开本条指令的范围。", "cancelled") end
        return completion(state, "interrupted", "out_of_scope", "角色已离开本条指令的范围。")
    end
    if autonomous then
        if TheWorld.state.isnight or TheWorld.state.cycles ~= state.startedDay then
            return haltAutonomous(state, "night", "已入夜，自主任务已停止。", "expired")
        end
        local hazard = threat(body)
        if hazard ~= nil then
            return haltAutonomous(state, hazard, warning(hazard), "cancelled")
        end
        if GetStaticTime() >= state.untilStaticTime then
            return haltAutonomous(state, "wall_budget", "自主任务已到总时限。", "expired")
        end
        if state.plan == nil then return end
    end
    if state.journey then
        if GetStaticTime() >= state.untilStaticTime then
            return haltAutonomous(state, "wall_budget", "长程任务已到总时限。", "expired")
        end
        if state.hits and Survival.tick(state, now, guardAPI) then return end
        if state.plan == nil then
            local danger = threat(body)
            if danger then return state.onStop(danger, warning(danger), "cancelled") end
            return
        end
    end
    if applyExplorationDeadline(state) then return end
    local step = state.plan.steps[state.plan.step]
    local intentional = (step.kind == "attack" or step.kind == "retreat") and Ents[tonumber(step.target) or -1] or nil
    local danger = not autonomous and threat(body, intentional) or nil
    if danger ~= nil then return completion(state, "interrupted", danger, warning(danger)) end
    if now >= state.plan.untilTime then return completion(state, "expired", "plan_timeout", "这一段动作已到时限。") end
    local op = state.op
    if op ~= nil then
        if op.travel ~= nil then
            updateTravel(state, op, now)
        elseif op.scan ~= nil then
            local ok, code, detail = op.scan:result()
            if ok ~= nil then op.finish(ok, code, detail)
            elseif now >= op.untilTime then op.finish(false, "scan_timeout", "扫描尚未完成，请查看扫描器和附近目标。") end
        elseif op.target ~= nil and not inScope(state, op.target) then
            op.finish(false, "target_missing")
        elseif op.move and (op.point ~= nil and body:GetDistanceSqToPoint(op.point:Get()) <= 1.5
            or op.point == nil and body:GetDistanceSqToInst(op.target) <= 9) then
            op.finish(true)
        elseif now >= op.untilTime then
            op.finish(false, "not_reachable")
        end
        return
    end
    if Work.settle(state, now, targets, advance) then return end
    if body:GetBufferedAction() ~= nil or controller:IsBusy() then return end
    -- The native work event fires before the state graph accepts the next swing.
    if body.sg ~= nil and (body.sg:HasStateTag("prechop") or body.sg:HasStateTag("premine")
        or body.sg:HasStateTag("predig") or body.sg:HasStateTag("prespin")) then return end
    if autonomous and (not state.plan.started or state.plan.job ~= nil or step.dependencies ~= nil) then
        if not freshStep(state, state.plan, now) then
            return completion(state, "failed", "stale_observation", "游戏快照或动作前提已变化，正在重新核对。")
        end
        if step.trial then
            state.trialTarget = step.workTarget or step.target
            if step.kind ~= "equip" then state.trialSpent = true end
        end
        state.plan.started = true
    end
    perform(state, state.plan.steps[state.plan.step])
end

-- Only the host extends an autonomous exploration. No model step can grant
-- distance. Keep the original origin, deadline and all safety checks.
local function explorationBudget(state, body)
    local walk = state.walk
    if not (walk and walk.adaptive and (state.objective or state.journey)) then return end
    local seen = ExploredMap.count(body)
    local gain = seen and walk.previousSeen and math.max(0, seen - walk.previousSeen) or 0
    walk.previousSeen = seen
    walk.recent = walk.recent or {}
    if walk.spent > (walk.lastSample or 0) then
        table.insert(walk.recent, gain)
        if #walk.recent > 3 then table.remove(walk.recent, 1) end
    end
    walk.lastSample = walk.spent
    local progress = 0
    for _, n in ipairs(walk.recent) do progress = progress + n end
    local nearEdge = walk.reach < 192 and body:GetDistanceSqToPoint(state.origin:Get()) >= (walk.reach - 20)^2
    local addition, reason = 0, "within_budget"
    if walk.remaining < 32 or nearEdge then
        local clock = TheWorld.net and TheWorld.net.components.clock
        local builder = component(body, "builder")
        local recipe = state.objective and GetValidRecipe(state.objective.item)
        if walk.allocated >= 384 then reason = "cap"
        elseif state.stopPending or threat(body) ~= nil then reason = "interrupted"
        elseif state.objective and (not builder or not recipe or builder:HasIngredients(recipe)
            or (state.objective.kind == "inventory_at_least" and count(body, state.objective.item) >= state.objective.count)) then
            reason = "no_need"
        elseif not clock or TheWorld.state.isnight or clock:GetTimeUntilPhase("night") < 60
            or state.untilStaticTime - GetStaticTime() < 20 then reason = "deadline"
        elseif (percent(body, "health") or 0) < .35 or (percent(body, "hunger") or 0) < .20
            or (percent(body, "sanity") or 0) < .15 then reason = "vitals"
        elseif progress < 8 then reason = "low_gain"
        else
            addition = math.min(96, 384 - walk.allocated)
            walk.allocated = walk.allocated + addition
            walk.remaining = walk.remaining + addition
            walk.reach = math.min(192, walk.reach + 64)
            walk.recent = {}
            reason = nearEdge and "extend_radius" or "extend_distance"
        end
    end
    return { allocated = walk.allocated, spent = walk.spent, remaining = math.floor(walk.remaining),
        radius = walk.reach, maximum = 384, added = addition, recentGain = progress, reason = reason }
end

function Actor.observe(state)
    local body = state.body
    local inv = component(body, "inventory")
    local supplies, detail, tools = {}, {}, {}
    inv:ForEachItem(function(item)
        if component(item, "tool") ~= nil and tools[item.prefab] == nil then
            tools[item.prefab] = Work.capabilities(body, item, workVerbs)
        end
        supplies[item.prefab] = (supplies[item.prefab] or 0) + stackSize(item)
        local uses = component(item, "finiteuses") or component(item, "fueled") or component(item, "armor")
        local perish = component(item, "perishable")
        if detail[item.prefab] == nil and (uses ~= nil or perish ~= nil) then
            detail[item.prefab] = { durability = uses ~= nil and uses.GetPercent ~= nil and uses:GetPercent() or nil,
                freshness = perish ~= nil and perish:GetPercent() or nil }
        end
    end)
    local list, counts, resourceCounts, gatherRoom = {}, {}, {}, {}
    state.workSources = {}
    state.trialSources = {}
    local budget = explorationBudget(state, body)
    local nearby = targets(state)
    -- Sample the same entities before applying the action menu's per-kind and total limits.
    local explored = ExploredMap.capture(state, nearby, radius, reach(state))
    local full = inv:IsFull()
    if state.objective ~= nil then full = not inventorySpace(inv) end
    if state.lastSighting ~= nil then
        for i, entry in ipairs(nearby) do
            if tostring(entry.entity.GUID) == state.lastSighting then
                table.remove(nearby, i)
                table.insert(nearby, 1, entry)
                break
            end
        end
    end
    for _, entry in ipairs(nearby) do
        local key = entry.kind .. ":" .. entry.item
        if entry.kind == "pickup" or entry.kind == "pick" then
            resourceCounts[entry.item] = (resourceCounts[entry.item] or 0)
                + (entry.kind == "pickup" and stackSize(entry.entity) or 1)
            if (state.objective ~= nil or state.journey) and full and not gatherRoom[entry.item] then
                gatherRoom[entry.item] = gatherSpace(inv, entry)
            end
        end
        if (counts[key] or 0) < 3 and #list < 30 then
            counts[key] = (counts[key] or 0) + 1
            local entity = entry.entity
            local angle = (body:GetAngleToPoint(entity:GetPosition():Get()) - body:GetRotation() + 180) % 360 - 180
            local candidate = { id = tostring(entity.GUID), kind = entry.kind, item = entry.item,
                prefab = entity.prefab, distance = math.floor(math.sqrt(entry.distance) * 10) / 10,
                relativeAngle = math.floor(angle + .5) }
            if entry.tile then
                candidate.tileX, candidate.tileZ, candidate.terrain = entry.tile.x, entry.tile.z, entry.tile.terrain
            end
            if entry.kind == "give" then candidate.name = entity.name end
            if entry.kind == "pick" then
                candidate.delivery = component(entity, "pickable").droppicked and "ground" or "inventory"
            elseif entry.kind == "chop" or entry.kind == "mine" or entry.kind == "dig" then
                local growth = component(entity, "growable")
                candidate.stage = growth ~= nil and growth.stage or nil
                candidate.workLeft = component(entity, "workable"):GetWorkLeft()
                if state.useTools then candidate.workFor = Work.material(entity, entry.kind) end
                if state.journey and entry.kind == "chop" and Work.trialSource(entity, entry.kind) and candidate.workFor == nil then
                    candidate.workFor = "log"
                end
                if candidate.workFor ~= nil then state.workSources[candidate.id] = true end
                if testable(state, entity, entry.kind) then
                    candidate.testable = true
                    state.trialSources[candidate.id] = candidate
                end
            end
            if entry.kind == "fuel" then
                candidate.cooks = component(entity, "cooker") ~= nil
                Survival.fire(entity, candidate)
            end
            if entry.kind == "open" then
                local container = component(entity, "container")
                candidate.opened = container:IsOpenedBy(body)
                if candidate.opened then
                    candidate.contents = {}
                    for slot = 1, container:GetNumSlots() do
                        local item = container:GetItemInSlot(slot)
                        if item ~= nil then
                            candidate.contents[item.prefab] = (candidate.contents[item.prefab] or 0) + stackSize(item)
                        end
                    end
                end
            end
            table.insert(list, candidate)
        end
    end
    local known = {}
    local builder = component(body, "builder")
    for name, kind in pairs(recipes) do
        local recipe = GetValidRecipe(name)
        if recipe ~= nil and builder ~= nil then
            local track = state.journey or state.objective ~= nil and (name == state.objective.item
                or state.craftTools and (name == "axe" or name == "pickaxe"))
            local ingredients, availableIngredients = {}, {}
            for _, ingredient in ipairs(recipe.ingredients or {}) do
                if ingredient.type ~= nil then
                    if track then
                        local needed = ingredientCost(builder, ingredient)
                        ingredients[ingredient.type] = needed
                        local _, have = inv:Has(ingredient.type, needed, true)
                        availableIngredients[ingredient.type] = have
                    else
                        ingredients[ingredient.type] = ingredientCost(builder, ingredient)
                    end
                end
            end
            known[name] = { kind = kind, known = builder:KnowsRecipe(recipe), materials = builder:HasIngredients(recipe),
                ingredients = ingredients }
            if track then
                known[name].available = availableIngredients
                known[name].space = known[name].materials and craftSpace(inv, builder, recipe)
            end
        end
    end
    local world = TheWorld.state
    local clock = TheWorld.net ~= nil and TheWorld.net.components.clock or nil
    local halted = walkWasHalted(state)
    local available = {}
    if state.objective ~= nil then
        available = { "gather", "craft" }
        if state.useTools then
            table.insert(available, "equip")
            table.insert(available, "chop")
            table.insert(available, "mine")
        end
    else
        for _, capability in ipairs(capabilities) do table.insert(available, capability) end
        if state.journey then table.insert(available, "wait") end
        if Scan.available(body) and supplies.wx78_scanner_item ~= nil then table.insert(available, "scan") end
    end
    if state.walk ~= nil and halted == nil then
        if #state.walk.choices > 0 then table.insert(available, "walk") end
        if state.walk.frontiers and explored ~= nil and (#explored.frontiers > 0 or #explored.waypoints > 0) then
            table.insert(available, "walk_to")
        end
    end
    local held = inv:GetEquippedItem(EQUIPSLOTS.HANDS)
    local handActions = {}
    for action, name in pairs(workVerbs) do
        handActions[string.upper(name)] = Work.supports(body, held, action)
    end
    state.sampledAt = GetTime()
    return { day = world.cycles + 1, phase = world.phase, secondsToNight = clock ~= nil and clock:GetTimeUntilPhase("night") or nil,
        actor = body.prefab, season = world.season, handActions = handActions, tools = tools,
        sampledAt = state.sampledAt, inventory = supplies, items = detail, inventoryFull = full, equipment = gear(body),
        gatherSpace = (state.objective ~= nil or state.journey) and gatherRoom or nil,
        targets = list, resourceCounts = resourceCounts, recipes = known, capabilities = available, health = percent(body, "health"),
        hunger = percent(body, "hunger"), sanity = percent(body, "sanity"),
        temperature = component(body, "temperature") ~= nil and component(body, "temperature"):GetCurrent() or nil,
        wetness = percent(body, "moisture"), inLight = body:IsInLight(), danger = threat(body), radius = reach(state),
        survival = state.journey and Survival.sample(state, true) or nil,
        walkDirections = state.walk ~= nil and state.walk.choices or nil,
        walkRemaining = state.walk ~= nil and math.floor(state.walk.remaining) or nil, travelStopped = halted,
        exploredMap = explored, explorationBudget = budget,
        nearbyWater = Walk.nearWater(body:GetPosition()) }
end

return Actor
