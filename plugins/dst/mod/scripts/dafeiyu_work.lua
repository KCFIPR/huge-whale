local Work = {}
local rocks = { rock1 = true, rock2 = true, rock_moon = true, rock_moon_shell = true }

function Work.trialSource(entity, kind)
    if kind ~= "chop" and kind ~= "mine" then return false end
    if entity:HasTag("burnt") or entity:HasTag("stump") or entity:HasTag("fire")
        or entity:HasTag("structure") or entity:HasTag("player") or entity:HasTag("hostile")
        or entity.components.inventoryitem ~= nil or entity.components.combat ~= nil
        or entity.components.lootdropper == nil then return false end
    local work = entity.components.workable
    if work == nil or not work:CanBeWorked() or work:GetWorkLeft() > 20 then return false end
    return kind == "chop" and entity:HasTag("tree") or kind == "mine" and entity:HasTag("boulder")
end

-- This is the host-side allowlist for the two preparation goals, independent of dsh.
function Work.material(entity, kind)
    if kind == "chop" and entity.prefab == "twiggytree" then
        local growth = entity.components.growable
        if growth ~= nil and (growth.stage == 1 or growth.stage == 2 or growth.stage == 3) then
            return "twigs", growth.stage == 3 and 2 or 1
        end
    elseif kind == "mine" and rocks[entity.prefab] then
        return "flint", 1
    end
end

function Work.supports(body, item, action)
    if item == nil or not item:IsValid() then return false end
    local tool, equipment = item.components.tool, item.components.equippable
    local uses = item.components.finiteuses
    return tool ~= nil and equipment ~= nil and equipment.equipslot == EQUIPSLOTS.HANDS
        and not equipment:IsRestricted(body) and (uses == nil or uses:GetUses() > 0)
        and tool:CanDoAction(action) == true
end

function Work.capabilities(body, item, verbs)
    local result = {}
    for verb, name in pairs(verbs) do
        if Work.supports(body, item, verb) then result[string.upper(name)] = true end
    end
    return next(result) ~= nil and result or nil
end

local function ground(state, targets, point)
    local items = {}
    for _, entry in ipairs(targets(state)) do
        if entry.kind == "pickup" and entry.entity:GetDistanceSqToPoint(point:Get()) <= 36 then
            local stack = entry.entity.components.stackable
            items[tostring(entry.entity.GUID)] = { item = entry.item, count = stack ~= nil and stack:StackSize() or 1 }
        end
    end
    return items
end

-- Verify each hit from the target's native worked event, including the last hit
-- where the entity can be removed or change its workable action before success.
function Work.hit(state, step, target, tool, verb, targets, submit, advance, completion)
    local body, plan = state.body, state.plan
    local before = target.components.workable:GetWorkLeft()
    local job = plan.job
    if job == nil then
        local point = target:GetPosition()
        job = { point = point, ground = ground(state, targets, point), tool = tool, spawned = {},
            effect = { kind = step.kind, target = step.target, prefab = target.prefab,
                tool = tool.prefab, workBefore = before, hits = 0, finished = false } }
        plan.job = job
    end
    local effect = job.effect
    if tool ~= job.tool or (effect.workAfter ~= nil and before ~= effect.workAfter) then
        return completion(state, "failed", "work_changed", "工具或目标工作量已变化，重新观察。")
    end
    local left
    local function onWorked(_, data)
        if data ~= nil and data.worker == body then left = data.workleft end
    end
    local function onSpawned(_, data)
        local loot = data and data.loot
        if left == 0 and loot ~= nil and loot:IsValid() then
            loot.dafeiyuWorkDrop = true
            local stack = loot.components.stackable
            job.spawned[tostring(loot.GUID)] = { item = loot.prefab, count = stack and stack:StackSize() or 1 }
        end
    end
    body:ListenForEvent("worked", onWorked, target)
    body:ListenForEvent("loot_prefab_spawned", onSpawned, target)
    local function cleanup()
        body:RemoveEventCallback("worked", onWorked, target)
        body:RemoveEventCallback("loot_prefab_spawned", onSpawned, target)
    end
    submit(state, verb, target, tool, nil, nil, function(ok, code)
        if not ok then return completion(state, "failed", code, "作业动作没有完成。") end
        if type(left) ~= "number" or left < 0 or left >= before then
            return completion(state, "failed", "no_work_progress", "没有观察到本角色减少目标工作量。")
        end
        if effect.hits == 0 then table.insert(plan.effects, effect) end
        effect.hits = effect.hits + 1
        effect.workAfter, effect.finished, effect.verified = left, left == 0, true
        if effect.finished then
            -- Allow airborne loot to land before resampling. Never credit it to inventory here.
            job.settleAt = GetTime() + 1
        elseif not step.finish then
            plan.job = nil
            advance(state)
        elseif not Work.supports(body, tool, verb) then
            completion(state, "failed", "tool_broken", "工具已耗尽，重新核对剩余工作量。")
        elseif effect.hits >= 40 then
            completion(state, "failed", "work_limit", "单次作业已到次数上限。")
        end
    end, cleanup)
end

function Work.settle(state, now, targets, advance)
    local plan = state.plan
    local job = plan.job
    if job == nil or job.settleAt == nil then return false end
    if now >= job.settleAt then
        local drops, attributed = {}, {}
        local complete = next(job.spawned) ~= nil
        for id, stack in pairs(ground(state, targets, job.point)) do
            local old = job.ground[id]
            local delta = stack.count - (old ~= nil and old.item == stack.item and old.count or 0)
            if delta > 0 then drops[stack.item] = (drops[stack.item] or 0) + delta end
            local spawn = job.spawned[id]
            if delta > 0 and spawn and spawn.item == stack.item then
                attributed[stack.item] = (attributed[stack.item] or 0) + math.min(delta, spawn.count)
                job.spawned[id] = nil
            end
        end
        job.effect.nearbyDrops = drops
        job.effect.sourceDrops = attributed
        job.effect.allDropsSeen = complete and next(job.spawned) == nil
        plan.job = nil
        advance(state)
    end
    return true
end

return Work
