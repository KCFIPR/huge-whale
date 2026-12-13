local Walk = {}
local directions = {
    left = { angle = -90, terms = { "往左", "向左", "朝左", "左走", "左边走" } },
    right = { angle = 90, terms = { "往右", "向右", "朝右", "右走", "右边走" } },
    up = { angle = 180, terms = { "往上", "向上", "朝上", "往前", "向前", "朝前", "前走", "直走" } },
    down = { angle = 0, terms = { "往下", "向下", "朝下", "往后", "向后", "朝后", "后走" } },
    survey = { terms = { "四处", "逛逛", "转转", "走走", "探路", "搜索附近", "到处找", "附近找找" } },
}
local surveyAngles = { 180, 210, 150, 270, 90, 315, 45, 0 }
local mapTerms = { "开图", "探图", "探一圈", "探索", "探路", "沿路", "沿这条路", "沿着这条路",
    "沿着路", "顺着路", "沿海岸", "沿着海岸", "顺路找", "四处", "逛逛" }
local duskTerms = { "黄昏前", "到黄昏", "黄昏停", "黄昏就停", "入夜之前停" }
local nightTerms = { "天黑前", "天黑就停", "到天黑" }

local function contains(command, terms)
    for _, term in ipairs(terms) do
        if command:find(term, 1, true) then return true end
    end
    return false
end

function Walk.scope(command, heading, journey)
    if journey and contains(command, { "不要探索", "不探索", "不用探索", "别探索", "不要走", "别走", "不移动", "别移动", "原地", "只在附近", "仅在附近" }) then return nil end
    local hasHeading = type(heading) == "number" and heading == heading and math.abs(heading) <= 3600
    local permitted, choices = {}, {}
    if hasHeading then
        for direction, spec in pairs(directions) do
            if contains(command, spec.terms) then
                permitted[direction] = true
                table.insert(choices, direction)
            end
        end
    end
    local frontiers = contains(command, mapTerms) or (journey and #choices == 0)
    if #choices == 0 and not frontiers then return nil end
    table.sort(choices)
    local untilPhase = contains(command, duskTerms) and "dusk" or (contains(command, nightTerms) and "night" or nil)
    return { heading = heading, choices = choices, permitted = permitted, remaining = frontiers and 96 or 40,
        reach = frontiers and 64 or 36, survey = 0, frontiers = frontiers, untilPhase = untilPhase }
end

local function pondNear(point, radius)
    local x, y, z = point:Get()
    for _, pond in ipairs(TheSim:FindEntities(x, y, z, radius, { "pond" }, { "INLIMBO" })) do
        if pond:IsValid() and not pond:HasTag("frozen") then return true end
    end
    return false
end

function Walk.nearWater(point)
    if pondNear(point, 3.5) then return true end
    for i = 0, 7 do
        local angle = i * math.pi / 4
        local probe = point + Vector3(2.5 * math.cos(angle), 0, 2.5 * math.sin(angle))
        if TheWorld.Map:IsOceanAtPoint(probe:Get()) then return true end
    end
    return false
end

function Walk.next(state, step)
    local scope = state.walk
    if scope == nil or not scope.permitted[step.direction] then
        return nil, "walk_not_authorized", "这条指令没有授权往这个方向走。"
    end
    if scope.remaining < 1 then return nil, "walk_limit", "已走完这条指令的搜索范围。" end
    local origin = state.body:GetPosition()
    local offset = directions[step.direction].angle
    if offset == nil then
        scope.survey = scope.survey + 1
        offset = surveyAngles[(scope.survey - 1) % #surveyAngles + 1]
    end
    local angle = (scope.heading + offset) * DEGREES
    local heading = Vector3(math.cos(angle), 0, math.sin(angle))
    local destination
    for i = 1, math.min(step.distance, math.floor(scope.remaining)) do
        local probe = origin + heading * i
        if probe:DistSq(state.origin) > scope.reach * scope.reach then break end
        if TheWorld.Map:IsOceanAtPoint(probe:Get()) or pondNear(probe, 1.6) then break end
        if not TheWorld.Map:IsPassableAtPoint(probe:Get()) or TheWorld.Map:IsGroundTargetBlocked(probe) then break end
        destination = probe
    end
    if destination == nil then
        if step.stopAt == "water" and Walk.nearWater(origin) then return nil, "water_reached", "已经走到水边。" end
        return nil, "path_blocked", "指定方向的近处路径受阻或已到范围边界。"
    end
    return destination
end

return Walk
