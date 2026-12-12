local ExploredMap = require("dafeiyu_map")
local Walk = require("dafeiyu_walk")
local Watch = {}

function Watch.start(body, conditions, filter)
    if type(conditions) ~= "table" or #conditions == 0 then return nil end
    local baseline
    for _, condition in ipairs(conditions) do
        if condition.kind == "new_tiles" then
            baseline = ExploredMap.count(body)
            if baseline == nil then return nil, "map_unavailable" end
            break
        end
    end
    return { conditions = conditions, baseline = baseline, position = body:GetPosition(), filter = filter }
end

local function entitySeen(body, condition, previous, position, filter)
    local closest, closestDistance
    local radius = math.min(math.max(condition.radius or 10, 2), 16)
    local dx, dz = position.x - previous.x, position.z - previous.z
    local movementSq = dx * dx + dz * dz
    local x, y, z = (previous + position):Get()
    for _, candidate in ipairs(TheSim:FindEntities(x * .5, y * .5, z * .5, radius + math.sqrt(movementSq) * .5,
        nil, { "INLIMBO", "NOCLICK", "FX", "DECOR" })) do
        if candidate ~= body and candidate:IsValid() and candidate.prefab == condition.prefab
            and (filter == nil or filter(candidate)) then
            local point = candidate:GetPosition()
            local along = movementSq > 0 and ((point.x - previous.x) * dx + (point.z - previous.z) * dz) / movementSq or 0
            along = math.max(0, math.min(1, along))
            local cx, cz = point.x - (previous.x + dx * along), point.z - (previous.z + dz * along)
            if cx * cx + cz * cz <= radius * radius and ExploredMap.visible(body, point) ~= false then
                local distance = body:GetDistanceSqToInst(candidate)
                if closestDistance == nil or distance < closestDistance then
                    closest, closestDistance = candidate, distance
                end
            end
        end
    end
    if closest == nil then return nil end
    local angle = body:GetAngleToPoint(closest:GetPosition():Get()) - body:GetRotation()
    return { kind = "entity_seen", prefab = closest.prefab, target = tostring(closest.GUID),
        distance = math.floor(math.sqrt(closestDistance) * 10 + .5) / 10,
        relativeAngle = math.floor((angle + 180) % 360 - 180 + .5) }
end

function Watch.check(watch, body)
    if watch == nil then return nil end
    local previous = watch.position
    watch.position = body:GetPosition()
    for _, condition in ipairs(watch.conditions) do
        if condition.kind == "entity_seen" then
            local sighting = entitySeen(body, condition, previous, watch.position, watch.filter)
            if sighting ~= nil then return sighting end
        elseif condition.kind == "new_tiles" then
            local seen = ExploredMap.count(body)
            if seen ~= nil and seen - watch.baseline >= condition.count then
                return { kind = "new_tiles", count = seen - watch.baseline }
            end
        elseif condition.kind == "water" and Walk.nearWater(body:GetPosition()) then
            return { kind = "water" }
        elseif condition.kind == "dusk" and (TheWorld.state.isdusk or TheWorld.state.isnight) then
            return { kind = "dusk" }
        end
    end
end

return Watch
