local ExploredMap = {}
local sampleRadius = 8
local maximumFrontiers = 8
local maximumResources = 96
local cardinal = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } }
local terrainNames = {}
for _, name in ipairs({ "GRASS", "SAVANNA", "ROCKY", "FOREST", "DIRT", "DECIDUOUS", "MARSH",
    "DESERT_DIRT", "PEBBLEBEACH", "SHELLBEACH", "MONKEY_GROUND", "LUNAR_MARSH", "SHADOW_MARSH", "ROAD" }) do
    local tile = WORLD_TILES[name]
    if tile ~= nil then terrainNames[tile] = string.lower(name) end
end
local resourceActions = { pick = true, pickup = true, chop = true, mine = true, dig = true }

local function explorer(body)
    return body.player_classified ~= nil and body.player_classified.MapExplorer or nil
end

local function tileId(x, z)
    return "f:" .. x .. ":" .. z
end

local function inside(x, z, width, height)
    return x >= 0 and z >= 0 and x < width and z < height
end

function ExploredMap.count(body)
    local native = explorer(body)
    return native ~= nil and native.GetSeeableTileCount ~= nil and native:GetSeeableTileCount() or nil
end

function ExploredMap.visible(body, point)
    local native = explorer(body)
    if native == nil or native.IsTileSeeable == nil then return nil end
    local map = TheWorld.Map
    local x, z = map:GetTileXYAtPoint(point:Get())
    local width, height = map:GetSize()
    return x ~= nil and z ~= nil and inside(x, z, width, height) and native:IsTileSeeable(x, z) or false
end

function ExploredMap.noteTravel(state, point)
    if ExploredMap.visible(state.body, point) ~= true then return end
    local x, z = TheWorld.Map:GetTileXYAtPoint(point:Get())
    local trail = state.mapTrail or {}
    state.mapTrail = trail
    local last = trail[#trail]
    if last ~= nil and last.x == x and last.z == z then return end
    table.insert(trail, { x = x, z = z })
    if #trail > 48 then table.remove(trail, 1) end
end

local function cellAt(native, map, x, z)
    if not native:IsTileSeeable(x, z) then return nil end
    local wx, wy, wz = map:GetTileCenterPoint(x, z)
    if wx == nil or wz == nil then return nil end
    local tile = map:GetTile(x, z)
    local point = Vector3(wx, wy or 0, wz)
    local terrain = terrainNames[tile] or "ground"
    local kind = terrain
    if map:IsOceanAtPoint(point:Get()) then kind, terrain = "water", "water"
    elseif not map:IsPassableAtPoint(point:Get()) or map:IsGroundTargetBlocked(point) then kind = "blocked"
    elseif (RoadManager ~= nil and RoadManager:IsOnRoad(point:Get()))
        or (GROUND_ROADWAYS ~= nil and GROUND_ROADWAYS[tile]) then kind = "road" end
    return { x = x, z = z, point = point, kind = kind, terrain = terrain }
end

local function walkable(cell)
    return cell ~= nil and cell.kind ~= "water" and cell.kind ~= "blocked"
end

local function routeTo(cell)
    local reversed, route = {}, {}
    while cell.parent ~= nil do
        table.insert(reversed, cell)
        cell = cell.parent
    end
    for i = #reversed, 1, -1 do table.insert(route, reversed[i]) end
    return route
end

-- The farthest corner must be inside both circles used by targets(). A partial
-- tile may yield a positive sighting but cannot support an absence claim.
local function covered(point, center, radius)
    local dx = math.abs(point.x - center.x) + HALF_TILE_SCALE
    local dz = math.abs(point.z - center.z) + HALF_TILE_SCALE
    return dx * dx + dz * dz <= radius * radius
end

local function survey(map, cells, nearby, origin, radius, start, reach)
    local records, seen, count = {}, {}, 0
    for _, entry in ipairs(nearby) do
        if resourceActions[entry.kind] then
            local entity = entry.entity
            local x, z = map:GetTileXYAtPoint(entity.Transform:GetWorldPosition())
            local cell = x and z and cells[tileId(x, z)]
            if cell then
                entry.tile = cell
                local id = tostring(entity.GUID)
                if not seen[id] then
                    seen[id] = true
                    count = count + 1
                    if count <= maximumResources then
                        local growth = entity.components.growable
                        local stack = entity.components.stackable
                        table.insert(records, { id = id, prefab = entity.prefab, kind = entry.kind, item = entry.item,
                            x = x, z = z, terrain = cell.terrain, stage = growth and growth.stage or nil,
                            workDrop = entity.dafeiyuWorkDrop,
                            stack = stack and stack:StackSize() or nil })
                    end
                end
            end
        end
    end
    local result = { radius = radius, resources = records, count = count, complete = count <= maximumResources }
    if not result.complete then
        result.reason = "resource_limit"
        return result
    end
    result.covered = {}
    for _, cell in pairs(cells) do
        if walkable(cell) and covered(cell.point, origin, radius) and covered(cell.point, start, reach) then
            table.insert(result.covered, { x = cell.x, z = cell.z })
        end
    end
    return result
end

function ExploredMap.capture(state, nearby, radius, reach)
    state.frontierRoutes = {}
    local body = state.body
    local native, map = explorer(body), TheWorld.Map
    if native == nil or native.IsTileSeeable == nil then return nil end
    local origin = body:GetPosition()
    local x, z = map:GetTileXYAtPoint(origin:Get())
    local width, height = map:GetSize()
    if x == nil or z == nil or not inside(x, z, width, height) then return nil end
    local cells, tiles = {}, {}
    for dx = -sampleRadius, sampleRadius do
        for dz = -sampleRadius, sampleRadius do
            local cx, cz = x + dx, z + dz
            local cell = inside(cx, cz, width, height) and cellAt(native, map, cx, cz) or nil
            if cell ~= nil then
                cells[tileId(cx, cz)] = cell
                table.insert(tiles, { x = dx, z = dz, kind = cell.kind,
                    terrain = cell.kind ~= cell.terrain and cell.terrain or nil })
            end
        end
    end

    local seen = ExploredMap.count(body)
    local snapshot = { x = x, z = z, radius = sampleRadius, seen = seen, tiles = tiles, frontiers = {}, waypoints = {} }
    if nearby then snapshot.survey = survey(map, cells, nearby, origin, radius, state.origin, reach) end
    if state.mapTrail ~= nil then
        snapshot.trail = {}
        for _, visited in ipairs(state.mapTrail) do
            table.insert(snapshot.trail, { x = visited.x - x, z = visited.z - z })
        end
    end
    if seen ~= nil then
        state.mapStartSeen = state.mapStartSeen or seen
        snapshot.newTiles = math.max(0, seen - state.mapStartSeen)
    end
    local start = cells[tileId(x, z)]
    if start == nil or start.kind == "water" or not map:IsPassableAtPoint(origin:Get()) then return snapshot end
    local queue, visited, candidates, roads = { start }, { [tileId(x, z)] = true }, {}, {}
    local scope = state.walk
    local adaptive = scope and scope.adaptive
    local partial, returns, partialIds = {}, {}, {}
    local first = 1
    start.distance = 0
    start.roadSteps = 0
    start.inRange = true
    while first <= #queue do
        local cell = queue[first]
        first = first + 1
        local unknown = 0
        for _, direction in ipairs(cardinal) do
            local nx, nz = cell.x + direction[1], cell.z + direction[2]
            local key = tileId(nx, nz)
            local nextCell = cells[key]
            if nextCell == nil then
                if inside(nx, nz, width, height) and not native:IsTileSeeable(nx, nz) then unknown = unknown + 1 end
            elseif walkable(nextCell) and not visited[key] then
                visited[key] = true
                nextCell.parent = cell
                local from = cell == start and origin or cell.point
                nextCell.distance = cell.distance + math.sqrt(from:DistSq(nextCell.point))
                nextCell.inRange = (not adaptive or cell.inRange) and (not scope or (nextCell.distance <= (adaptive and math.floor(scope.remaining) or scope.remaining)
                    and nextCell.point:DistSq(state.origin) <= scope.reach ^ 2))
                nextCell.roadSteps = cell.roadSteps + (nextCell.kind == "road" and 1 or 0)
                table.insert(queue, nextCell)
            end
        end
        if cell ~= start and cell.inRange then
            if unknown > 0 then table.insert(candidates, { id = tileId(cell.x, cell.z), cell = cell, unknown = unknown }) end
            if cell.kind == "road" and cell.distance >= 4 then
                table.insert(roads, { id = "r:" .. cell.x .. ":" .. cell.z, cell = cell })
            end
            if adaptive and cell.distance >= 6 and cell.distance <= 16 then
                table.insert(returns, { id = tileId(cell.x, cell.z), cell = cell, recovery = "return" })
            end
        elseif adaptive and unknown > 0 and cell ~= start then
            -- Advertise the last reachable prefix, never a path beyond the present grant.
            local prefix = cell.parent
            while prefix and not prefix.inRange do prefix = prefix.parent end
            if prefix and prefix ~= start then
                local id = tileId(prefix.x, prefix.z)
                if not partialIds[id] then
                    partialIds[id] = true
                    table.insert(partial, { id = id, cell = prefix, recovery = "partial" })
                end
            end
        end
    end

    local function nearest(a, b)
        if a.cell.distance == b.cell.distance then return a.id < b.id end
        return a.cell.distance < b.cell.distance
    end
    local function advertise(options, destination, limit)
        if #destination >= limit then return end
        table.sort(options, nearest)
        for _, candidate in ipairs(options) do
            local cell = candidate.cell
            local xOffset, zOffset = cell.x - x, cell.z - z
            local separated = state.blockedFrontiers == nil or not state.blockedFrontiers[candidate.id]
            for _, saved in ipairs(destination) do
                if math.abs(saved.x - xOffset) + math.abs(saved.z - zOffset) <= 2 then
                    separated = false
                    break
                end
            end
            if separated then
                state.frontierRoutes[candidate.id] = routeTo(cell)
                table.insert(destination, { id = candidate.id, x = xOffset, z = zOffset,
                    terrain = cell.terrain, recovery = candidate.recovery,
                    distance = math.floor(cell.distance + .5), roadSteps = cell.roadSteps,
                    unknownNeighbors = candidate.unknown,
                    relativeAngle = math.floor((body:GetAngleToPoint(cell.point:Get()) - body:GetRotation() + 180) % 360 - 180 + .5) })
                if #destination >= limit then break end
            end
        end
    end
    advertise(candidates, snapshot.frontiers, maximumFrontiers)
    advertise(roads, snapshot.waypoints, 4)
    if adaptive then
        advertise(partial, snapshot.frontiers, maximumFrontiers)
        if #snapshot.frontiers == 0 or state.blockedFrontiers then
            advertise(returns, snapshot.frontiers, 6)
        end
    end
    return snapshot
end

function ExploredMap.route(state, id)
    local selected = state.frontierRoutes ~= nil and state.frontierRoutes[id] or nil
    if selected == nil then return nil end
    local native = explorer(state.body)
    if native == nil or native.IsTileSeeable == nil then return nil end
    local map, points = TheWorld.Map, {}
    for _, waypoint in ipairs(selected) do
        local cell = cellAt(native, map, waypoint.x, waypoint.z)
        if not walkable(cell) or cell.point:DistSq(state.origin) > state.walk.reach ^ 2 then return nil end
        table.insert(points, cell.point)
    end
    return points
end

return ExploredMap
