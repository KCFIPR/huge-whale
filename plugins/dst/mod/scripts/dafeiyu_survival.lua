-- Server only. Observe native damage events and nearby sources separately: proximity
-- alone does not prove which object caused a hit.
local Survival = {}
local excluded = { "INLIMBO", "FX", "NOCLICK" }
local fuels = { log = true, pinecone = true, cutgrass = true, twigs = true, charcoal = true }
local foods = { berries = true, berries_cooked = true, berries_juicy = true, berries_juicy_cooked = true,
    carrot = true, carrot_cooked = true, seeds = true, seeds_cooked = true, meatballs = true }
local function camp(e)
    return e.prefab == "campfire" or e.prefab == "firepit"
end

function Survival.attach(state)
    local body = state.body
    state.hits = {}
    state.onDamage = function(_, data)
        if not data or not data.amount or data.amount >= 0 then return end
        local source = data.afflicter
        local cause = type(data.cause) == "string" and data.cause:sub(1, 48) or "unknown"
        local record = { at = GetTime(), cause = cause, loss = -data.amount,
            source = type(source) == "table" and source.prefab or nil }
        table.insert(state.hits, record)
        if #state.hits > 12 then table.remove(state.hits, 1) end
    end
    body:ListenForEvent("healthdelta", state.onDamage)
end

function Survival.detach(state)
    if state.onDamage and state.body:IsValid() then state.body:RemoveEventCallback("healthdelta", state.onDamage) end
    state.onDamage = nil
end

local function rate(f)
    return f.rate * f.rate_modifiers:Get()
end

function Survival.fire(entity, row)
    local f = entity.components.fueled
    row.burning = entity.components.burnable ~= nil and entity.components.burnable:IsBurning() and f.consuming == true
    row.fuelFraction, row.fuelRate = f:GetPercent(), rate(f)
    if row.burning and row.fuelRate > 0 then
        row.fuelSeconds = math.floor(f.currentfuel / row.fuelRate)
        row.capacitySeconds = math.floor(f.maxfuel / row.fuelRate)
    end
    return row
end

local function fuelSeconds(body, item, f)
    local fuel = item.components.fuel
    if not fuel or not f:CanAcceptFuelItem(item) or rate(f) <= 0 then return end
    local master = body.components.fuelmaster
    local bonus = master and master:GetBonusMult(item, f.inst) or 1
    local wet = item:GetIsWet() and TUNING.WET_FUEL_PENALTY or 1
    local mult = f.multfn and f.multfn(f.inst, item) or 1
    return math.floor(fuel.fuelvalue * f.bonusmult * bonus * wet * mult / rate(f))
end

local function provisions(body, fire, s)
    local inv, eater = body.components.inventory, body.components.eater
    local hand = inv:GetEquippedItem(EQUIPSLOTS.HANDS)
    s.fuels, s.foods = {}, {}
    inv:ForEachItem(function(item)
        local name, f = item.prefab, item.components.fueled
        if name == "torch" and f and not f:IsEmpty() then
            local seconds = rate(f) > 0 and math.floor(f.currentfuel / rate(f)) or nil
            if hand == item then s.torchSeconds = seconds
            else s.spareSeconds = math.max(s.spareSeconds or 0, seconds or 0) end
        elseif fire and fuels[name] then
            local seconds = fuelSeconds(body, item, fire.components.fueled)
            if seconds and seconds > 0 then s.fuels[name] = seconds end
        elseif foods[name] and eater and item.components.edible and eater:CanEat(item) then
            local food = item.components.edible
            if food:GetHealth(body) >= 0 and food:GetSanity(body) >= 0 and food:GetHunger(body) > 0 then
                s.foods[name] = food:GetHunger(body)
            end
        end
    end)
end

local function burning(e)
    local b = e.components.burnable
    return b and b:IsBurning()
end

local function sources(body, s)
    local p = body:GetPosition()
    local hot, enemy, fire, nearest = {}, nil, nil, math.huge
    for _, e in ipairs(TheSim:FindEntities(p.x, p.y, p.z, 12, nil, excluded)) do
        if e ~= body then
            local distance = math.sqrt(body:GetDistanceSqToInst(e))
            if e.components.combat and e.components.combat.target == body and distance < (s.enemyDistance or 7) then
                enemy, s.enemyDistance, s.enemy = e, distance, e.prefab
            end
            if burning(e) then
                if camp(e) and e.components.fueled then
                    if distance < nearest then fire, nearest = e, distance end
                else
                    table.insert(hot, e)
                    local prop = e.components.propagator
                    local range = prop and prop.damagerange or 3
                    if TheWorld.state.isspring then range = range * TUNING.SPRING_FIRE_RANGE_MOD end
                    if distance <= range + 1 then s.nearFlames = true end
                    if not s.flame or distance < s.flame.distance then
                        s.flame = { prefab = e.prefab, distance = distance, range = range }
                    end
                end
            end
        end
    end
    if fire then
        s.camp = Survival.fire(fire, { id = tostring(fire.GUID), distance = nearest, prefab = fire.prefab })
    end
    return hot, enemy, fire
end

function Survival.sample(state, full)
    local body, now = state.body, GetTime()
    local h, t = body.components.health, body.components.temperature
    local clock = TheWorld.net and TheWorld.net.components.clock
    local s = { takingFire = h.takingfiredamage == true, burning = burning(body) or false,
        freezing = t and t:IsFreezing(), overheating = t and t:IsOverheating(),
        heatLimit = t and t.overheattemp, temperature = t and t:GetCurrent(),
        fullMoon = TheWorld.state.isfullmoon, raining = TheWorld.state.israining,
        lightValue = body.LightWatcher and body.LightWatcher:GetLightValue(),
        dark = TheWorld.state.isnight and not TheWorld.state.isfullmoon and not body:IsInLight() and not CanEntitySeeInDark(body),
        untilNight = clock and clock:GetTimeUntilPhase("night"), untilDay = clock and clock:GetTimeUntilPhase("day"),
        recentLoss = 0, hits = 0 }
    for _, hit in ipairs(state.hits or {}) do
        if now - hit.at < 10 then s.lastHit = hit end
        if now - hit.at < 3 then
            s.recentLoss, s.hits = s.recentLoss + hit.loss, s.hits + 1
        end
    end
    local hot, enemy, fire = sources(body, s)
    local hunger = body.components.hunger
    s.starving = hunger and hunger:GetPercent() <= .05
    s.hot = t and s.temperature >= s.heatLimit - 8
    if full or s.starving or s.dark or TheWorld.state.isnight or (s.untilNight and s.untilNight < 10) then
        provisions(body, fire, s)
    end
    if s.takingFire or s.burning or s.nearFlames then s.risk = "fire"
    elseif enemy then s.risk = "threat"
    elseif s.dark then s.risk = "dark"
    elseif s.overheating or (s.hot and fire and s.camp.distance < 4) then s.risk = "hot"
    elseif s.freezing then s.risk = "cold"
    elseif s.starving then s.risk = "hunger"
    elseif s.hits >= 2 or s.recentLoss >= h.maxhealth * .08 then s.risk = "injury" end
    return s, hot, enemy, fire
end

-- Leave room around a new open fire. A legal placement may still ignite trees or a base.
function Survival.clearSite(point)
    for _, e in ipairs(TheSim:FindEntities(point.x, point.y, point.z, 4.5, nil, excluded)) do
        if not e:HasTag("player") and (burning(e) or e.components.propagator and e.components.burnable) then
            return false
        end
    end
    return true
end

local function getaway(state, hot, enemy, fire, toward)
    local walk = state.walk
    if not state.canMove or not walk or not walk.frontiers or walk.remaining < 3 then return end
    if walk.untilPhase == "dusk" and not TheWorld.state.isday or walk.untilPhase == "night" and TheWorld.state.isnight then return end
    local origin = state.body:GetPosition()
    local best, bestScore
    for i = 0, 15 do
        local a = i * math.pi / 8
        local heading = Vector3(math.cos(a), 0, math.sin(a))
        for d = 1, math.min(8, math.floor(walk.remaining)) do
            local point = origin + heading * d
            if point:DistSq(state.origin) > walk.reach ^ 2 or not TheWorld.Map:IsPassableAtPoint(point:Get())
                or TheWorld.Map:IsOceanAtPoint(point:Get()) or TheWorld.Map:IsGroundTargetBlocked(point) then break end
            local clearance = 12
            for _, e in ipairs(hot) do clearance = math.min(clearance, math.sqrt(point:DistSq(e:GetPosition()))) end
            local threat = enemy and math.sqrt(point:DistSq(enemy:GetPosition())) or 12
            local dist = fire and math.sqrt(point:DistSq(fire:GetPosition())) or 6
            if clearance < math.min(4, d) or threat < math.min(6, d) then break end
            if d >= 3 and clearance >= 4 and threat >= 6 and (not toward or (dist >= 2.4 and dist <= 3.5)) then
                local score = math.min(8, clearance) + math.min(10, threat) - math.abs(dist - (toward and 2.5 or 6)) - d * .15
                if not bestScore or score > bestScore then best, bestScore = point, score end
            end
        end
    end
    return best
end

local function light(state, s, fire)
    if s.spareSeconds and state.canTorch then return { kind = "equip", item = "torch" } end
    if state.canTorch and state.canCraft then
        local b, r = state.body.components.builder, GetValidRecipe("torch")
        if b and r and b:KnowsRecipe(r) and b:HasIngredients(r) then return { kind = "craft", item = "torch" } end
    end
    if fire and s.camp.distance > 3.5 and not s.hot then return "warm" end
end

local function response(state, s, hot, enemy, fire)
    local rescue = state.rescue
    local risk = s.risk
    local night = TheWorld.state.isnight
    if not risk and night and not s.fullMoon and s.camp and s.camp.distance <= 4 and not s.hot
        and s.camp.fuelSeconds and s.camp.fuelSeconds <= 18 and s.untilDay and s.untilDay > s.camp.fuelSeconds
        and not s.torchSeconds and state.canFuel then
        for _, item in ipairs({ "log", "pinecone", "charcoal", "cutgrass", "twigs" }) do
            if s.fuels[item] and (not rescue or not rescue.fueled) then
                return "low_fuel", { kind = "fuel", target = s.camp.id, item = item }
            end
        end
    end
    if not risk and not s.fullMoon and not s.torchSeconds and (not s.camp or s.camp.distance > 4)
        and s.untilNight and s.untilNight <= 6 and not night and state.canTorch then
        local backup = light(state, s, fire)
        if backup then return "dusk_light", backup end
    end
    -- BUILD and ADDFUEL can leave the player on top of the fire. Keep a
    -- short illuminated standoff while idle, without interrupting a use action.
    if not risk and s.camp and s.camp.distance < 1.25 and state.canMove and state.walk and state.walk.frontiers
        and state.walk.remaining >= 3 and (not state.plan or state.plan.steps[state.plan.step].kind == "wait") then
        return "camp_close", "stand_back"
    end
    if not risk then return end
    if risk == "dark" then
        if s.torchSeconds and s.torchSeconds > 0 then return risk end
        return risk, light(state, s, fire)
    end
    if risk == "hunger" and state.canEat then
        local food, gain
        for item, value in pairs(s.foods) do
            if not gain or value > gain then food, gain = item, value end
        end
        if food then return risk, { kind = "eat", item = food } end
    end
    if risk == "cold" and fire and s.camp.distance > 3.5 then return risk, "warm" end
    if risk == "fire" or risk == "hot" or risk == "threat" then
        if risk == "hot" and (not fire or s.camp.distance > 5) then return risk end
        return risk, "escape"
    end
    return risk
end

local warnings = { fire = "火焰", hot = "过热", cold = "失温", dark = "黑暗", hunger = "饥饿", camp_close = "离营火过近",
    injury = "持续失血", threat = "敌对生物", dusk_light = "即将入夜", low_fuel = "营火燃料不足" }

function Survival.tick(state, now, api)
    local r = state.rescue
    if r and r.done then return true end
    local s, hot, enemy, fire = Survival.sample(state)
    local risk, action = response(state, s, hot, enemy, fire)
    if not r then
        if not risk then return false end
        if not state.protect then
            if risk == "injury" or risk == "hot" or risk == "cold" or risk == "fire" then
                api.halt(state, risk, warnings[risk] .. "，请接管角色。", "cancelled")
                return true
            end
            return false
        end
        api.stop(state)
        s.x, s.z = TheWorld.Map:GetTileXYAtPoint(state.body.Transform:GetWorldPosition())
        s.day = TheWorld.state.cycles + 1
        state.guardCount = (state.guardCount or 0) + 1
        r = { code = risk, id = "guard." .. state.guardCount, started = now, actions = {},
            previous = state.plan and state.plan.id, effects = state.plan and state.plan.effects or {}, sample = s }
        state.plan, state.rescue = nil, r
        state.beginGuard(r, "紧急处理：" .. warnings[risk])
    end
    local function finish(ok, reason)
        api.stop(state)
        state.plan = nil
        local text = warnings[r.code] .. "，" .. (reason or "危险已缓解，重新规划。")
        r.done = { planId = r.id, outcome = ok and "done" or "interrupted", code = ok and "stabilized" or "unsafe",
            effects = r.effects, detail = text, event = { kind = "rescue", risk = r.code, actions = r.actions,
                before = r.sample, elapsed = now - r.started, success = ok } }
        state.finishGuard()
        return true
    end
    if now - r.started > 12 or state.guardCount > 16 then return finish(false, "避险已到上限，请接管。") end
    if r.moving then
        local pos = state.body:GetPosition()
        local delta = math.sqrt(pos:DistSq(r.last))
        local walk = state.walk
        walk.remaining = math.max(0, walk.remaining - delta)
        walk.spent = (walk.spent or 0) + delta
        r.last = pos
        if pos:DistSq(r.moving) <= 1.5 or walk.remaining <= 0 or now >= r.moveUntil then
            api.stop(state)
            r.moving, r.settle = nil, now + .6
        end
        return true
    end
    if state.plan then
        if (risk == "fire" or risk == "threat") then
            api.stop(state)
            state.plan = nil
        else
            if state.op == nil and not state.body.components.playercontroller:IsBusy() and not state.body:GetBufferedAction() then
                api.perform(state, state.plan.steps[1])
            end
            return true
        end
    end
    if r.settle and now < r.settle then return true end
    if not risk then return finish(true) end
    -- The light watcher can lag behind a newly equipped torch. Require real
    -- light before handing control back, and never manufacture a second one here.
    if risk == "dark" and s.torchSeconds and s.torchSeconds > 0 and now - r.started < 2.5 then return true end
    if r.error or #r.actions >= 4 then return finish(false, (r.error or "危险持续") .. "，请接管。") end
    if action == "warm" or action == "escape" or action == "stand_back" then
        if (r.moves or 0) >= 2 then return finish(false, "仍未脱险，请接管。") end
        local point = getaway(state, hot, enemy, fire, action ~= "escape")
        if not point then return finish(false, "没有允许的安全路径，请接管。") end
        r.moving, r.last, r.moves, r.moveUntil = point, state.body:GetPosition(), (r.moves or 0) + 1, now + 3
        table.insert(r.actions, action)
        api.move(state, nil, point, function() end)
    elseif action then
        table.insert(r.actions, action.kind .. " " .. action.item)
        if action.kind == "fuel" then r.fueled = true end
        state.plan = { steps = { action }, step = 1, effects = r.effects, localGuard = true }
    elseif s.hits > 0 and now - r.started < 3.2 and (risk == "injury" or #r.actions > 0) then
        return true
    else
        return finish(false, "缺少安全手段，请接管。")
    end
    return true
end

return Survival
