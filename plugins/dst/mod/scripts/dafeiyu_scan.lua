local Scan = {}
local getDefinition = require("wx78_moduledefs").GetCreatureScanDataDefinition

function Scan.available(body)
    return body.components.dataanalyzer ~= nil and body.components.upgrademoduleowner ~= nil
end

function Scan.target(body, target)
    if not Scan.available(body) or target:HasAnyTag("player", "INLIMBO", "NOCLICK", "DECOR", "FX")
        or (target.components.health ~= nil and target.components.health:IsDead()) then return nil end
    local definition, scanId = getDefinition(target)
    if definition ~= nil then return scanId end
end

function Scan.prepare(body, target, tool)
    local scanId = Scan.target(body, target)
    if scanId == nil or body.components.dataanalyzer:GetData(target) <= 0 then
        return nil, "no_scan_data", "目标没有可采集的扫描数据。"
    end
    local deployable = tool ~= nil and tool.components.deployable or nil
    if deployable == nil then return nil, "scanner_missing", "背包没有可部署的 WX-78 扫描器。" end
    local from = body:GetPosition()
    local offset = target:GetPosition() - from
    if offset:LengthSq() > TUNING.WX78_SCANNER_RANGE * TUNING.WX78_SCANNER_RANGE then
        return nil, "scan_too_far", "目标离部署位置太远，可以先走近。"
    end
    local point = offset:LengthSq() > 1 and from + offset:GetNormalized() * 1.25 or from
    if not TheWorld.Map:IsPassableAtPoint(point:Get()) or TheWorld.Map:IsGroundTargetBlocked(point)
        or not deployable:CanDeploy(point, nil, body, 0) then
        return nil, "scan_placement", "附近没有可部署扫描器的地面。"
    end
    return { point = point, id = scanId, target = target }
end

function Scan.afterDeploy(body, setup)
    local scanner
    local x, y, z = setup.point:Get()
    for _, entity in ipairs(TheSim:FindEntities(x, y, z, 3, nil, { "INLIMBO", "FX" })) do
        if entity.prefab == "wx78_scanner" and entity.components.follower ~= nil
            and entity.components.follower:GetLeader() == body then
            scanner = entity
            break
        end
    end
    if scanner == nil then return nil end

    local watcher = { scanner = scanner, target = setup.target, expected = setup.id }
    local function completed(inst)
        watcher.scanned = inst._scanned_id
    end
    scanner:ListenForEvent("scan_success", completed)
    function watcher:stop()
        if scanner:IsValid() then scanner:RemoveEventCallback("scan_success", completed) end
    end
    function watcher:result()
        local found = self.scanned or (scanner:IsValid() and scanner._donescanning and scanner._scanned_id) or nil
        if found ~= nil then
            if found == self.expected then return true end
            return false, "scan_other_target", "扫描器自动锁定了另一个物种。"
        end
        if not scanner:IsValid() or not self.target:IsValid() then
            return false, "scan_target_lost", "扫描器或目标已经离开。"
        end
    end
    return watcher
end

return Scan
