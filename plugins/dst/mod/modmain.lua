local G = GLOBAL
local Actor = G.require("dafeiyu_actor")
local namespace = "dafeiyu_dst"
local autonomousItems = { torch = "火把", axe = "斧头" }
local runtime
local paused
local serial = 0
local refreshHud
local speak
local loaded, config = G.pcall(G.require, "dafeiyu_bridge_config")
config = loaded and G.type(config) == "table" and config or {}
local port, token = config.port, config.token
local ready = G.type(port) == "number" and port == G.math.floor(port) and port > 0 and port < 65536
    and G.type(token) == "string" and #token >= 16 and #token <= 128 and token:match("^[%w_-]+$") ~= nil

local function surfaceServer()
    local world = G.TheWorld
    return world ~= nil and world.ismastersim and world.ismastershard and not world:HasTag("cave")
end

local function isHost(player)
    if player == nil or not player:IsValid() then return false end
    if player == G.ThePlayer and G.TheNet:GetIsServer() then return true end
    local user = player.userid and G.TheNet:GetClientTableForUser(player.userid)
    return user ~= nil and user.admin == true
end

local function notify(player, active, status, message)
    if not player:IsValid() then return end
    if player == G.ThePlayer and refreshHud ~= nil then
        refreshHud(active, status, message or "")
    elseif player.userid ~= nil and player.userid ~= "" then
        SendModRPCToClient(GetClientModRPC(namespace, "state"), player.userid, active, status, message or "")
    end
end

local function notifyTask(state, active, status, message)
    if state.objective ~= nil then
        local goal = "目标 " .. autonomousItems[state.objective.item] .. " · 入夜即停"
        message = message ~= nil and message ~= "" and (goal .. "\n" .. message) or goal
    end
    notify(state.body, active, status, message)
end

local function truncate(value, max)
    if G.type(value) ~= "string" then return "" end
    if #value <= max then return value end
    local tail = max + 1
    while tail > 1 do
        local byte = value:byte(tail)
        if byte == nil or byte < 128 or byte >= 192 then break end
        tail = tail - 1
    end
    return value:sub(1, tail - 1)
end

local function decode(value)
    if G.type(value) ~= "string" then return nil end
    local ok, data = G.pcall(G.json.decode, value)
    return ok and G.type(data) == "table" and data or nil
end

local function character(player)
    local prefab = player.prefab
    local name = G.STRINGS.NAMES[prefab:upper()] or prefab
    local descriptions = G.STRINGS.CHARACTER_DESCRIPTIONS or {}
    local result = { prefab = prefab, name = name, description = truncate(descriptions[prefab] or descriptions[prefab:upper()], 900) }
    local manager, index = G.ModManager, G.KnownModIndex
    if manager ~= nil and index ~= nil then
        local provider, ambiguous
        for _, modname in G.ipairs(manager:GetEnabledModNames()) do
            local mod = manager:GetMod(modname)
            if mod ~= nil and mod.Prefabs ~= nil and mod.Prefabs[prefab] ~= nil then
                if provider ~= nil then ambiguous = true end
                provider = modname
            end
        end
        if provider ~= nil and not ambiguous then
            local info = index:GetModInfo(provider) or {}
            local workshop = provider:match("^workshop%-(%d+)$")
            result.mod = { name = truncate(info.name or provider, 160), version = truncate(info.version, 80),
                description = truncate(info.description, 1200),
                link = workshop and ("https://steamcommunity.com/sharedfiles/filedetails/?id=" .. workshop) or nil }
        end
    end
    local manual = G.type(config.characters) == "table" and config.characters[prefab] or nil
    if G.type(manual) == "table" then
        result.mod = result.mod or {}
        for key, max in G.pairs({ name = 160, version = 80, description = 1200, link = 450 }) do
            if G.type(manual[key]) == "string" then result.mod[key] = truncate(manual[key], max) end
        end
    end
    return result
end

local function request(state, kind, fields, callback)
    local world = state.world
    if not ready or world == nil or not world:IsValid() then return end
    fields.type, fields.version, fields.token = kind, 2, token
    fields.sessionId, fields.commandId, fields.bridgeId = state.sessionId, state.id, state.bridgeId
    local settled, timer
    local function finish(data, code)
        if settled then return end
        settled = true
        if timer ~= nil then timer:Cancel() end
        if callback ~= nil then callback(data, code) end
    end
    timer = world:DoStaticTaskInTime(7, function() finish(nil, 0) end)
    local body = G.json.encode(fields)
    local map = fields.observation and fields.observation.exploredMap
    if #body > 65536 and map and map.survey then
        -- Keep the actions and receipts usable on dense maps. Missing records are not negative evidence.
        map.survey = { complete = false, reason = "payload_limit", count = map.survey.count, radius = map.survey.radius }
        body = G.json.encode(fields)
        if #body > 65536 then
            for _, target in G.ipairs(fields.observation.targets) do
                target.tileX, target.tileZ, target.terrain = nil, nil, nil
            end
            for _, tile in G.ipairs(map.tiles) do tile.terrain = nil end
            body = G.json.encode(fields)
        end
    end
    G.TheSim:QueryServer("http://127.0.0.1:" .. port .. "/command", function(text, ok, code)
        finish(ok and code == 200 and decode(text) or nil, code)
    end, "POST", body)
end

local function release(state, status, message)
    if runtime ~= state then return end
    if state.journey then state.remainingTime = G.math.max(0, state.untilStaticTime - G.GetStaticTime()) end
    runtime = nil
    state.plan = nil
    Actor.stop(state)
    Actor.detach(state)
    if state.actorTask ~= nil then state.actorTask:Cancel() end
    if state.pollTask ~= nil then state.pollTask:Cancel() end
    notifyTask(state, false, status, message)
end

local function cancel(state, message, code, status)
    if runtime ~= state then return end
    if state.journey and (code == "pause" or code == "manual_input" or code == "bridge_connection"
        or code == "dark" or code == "threat" or code == "fire" or code == "hot"
        or code == "cold" or code == "injury" or code == "unsafe") then paused = state end
    release(state, status or "cancelled", message)
    request(state, "cancel", { reason = message, code = code,
        sampledAt = state.objective ~= nil and G.GetTime() or nil })
end

local function deliverSpeech(state, say)
    if G.type(say) ~= "table" or G.type(say.id) ~= "string" or G.type(say.text) ~= "string"
        or state.sent[say.id] or state.body.userid == nil then return end
    state.sent[say.id] = true
    local message = truncate(say.text, 240)
    if state.body == G.ThePlayer and speak ~= nil then
        local sent = speak(message)
        request(state, "channel", { messageId = say.id, sent = sent })
    else
        local player = state.body
        local pending = player.dafeiyuSpeech or {}
        player.dafeiyuSpeech = pending
        pending[say.id] = state
        SendModRPCToClient(GetClientModRPC(namespace, "say"), player.userid, say.id, message)
        state.world:DoStaticTaskInTime(8, function()
            if pending[say.id] == state then
                pending[say.id] = nil
                request(state, "channel", { messageId = say.id, sent = false, detail = "未收到客户端交付回执" })
            end
        end)
    end
end

local waiting = { queued = true, ready = true, planning = true, reviewing = true }
local exchange
local function schedule(state)
    state.pollTask = state.world:DoStaticTaskInTime(state.delay, function()
        state.pollTask = nil
        if runtime ~= state then return end
        state.delay = G.math.min(4, state.delay + .6)
        exchange(state, "status", {})
    end)
end

exchange = function(state, kind, fields, retries)
    retries = retries or 0
    local revision = state.guardCount
    state.sendingResult = kind == "result"
    request(state, kind, fields, function(data, code)
        if runtime ~= state or (kind == "status" and revision ~= state.guardCount) then return end
        if data == nil or data.version ~= 2 or data.commandId ~= state.id or G.type(data.bridgeId) ~= "string" then
            if (code == nil or code == 0 or code >= 500) and retries < 2 then
                state.pollTask = state.world:DoStaticTaskInTime(1 + retries * 2, function()
                    state.pollTask = nil
                    if runtime == state then exchange(state, kind, fields, retries + 1) end
                end)
                return
            end
            local message = "dsh 任务连接已失效。"
            if code == 403 then message = "请核对游戏和 dsh 的配对令牌。" end
            if code == 409 and kind == "start" and state.resumeOf then
                return release(state, "blocked", "无法恢复原任务，请在同一世界和角色下重试。")
            end
            if code == 400 and kind == "start" and state.mode == "autonomous" then
                message = "dsh 未接受自主任务，请检查目标并同时更新两端插件。"
            end
            cancel(state, message, "bridge_connection", code == 403 and "pairing" or "offline")
            return
        end
        state.bridgeId = data.bridgeId
        state.sendingResult = false
        if kind == "start" and state.journey and data.protection then
            local p = data.protection
            state.protect, state.canMove = true, p.move == true
            state.canFuel, state.canCraft, state.canTorch, state.canEat = p.fuel, p.craft, p.torch, p.eat
        end
        if state.rescue then
            if kind == "result" and (waiting[data.status] or data.status == "acting") then
                return state.sendGuard(state.rescue)
            elseif kind == "guard" and data.status == "guarding" then
                state.rescue.ack = true
                return state.finishGuard()
            end
        end
        deliverSpeech(state, data.say)
        local plan = data.plan
        if state.stopPending ~= nil and (data.status == "acting" or waiting[data.status]) then
            local stop = state.stopPending
            return cancel(state, stop.message, stop.code, stop.status)
        end
        if data.status == "acting" and G.type(plan) == "table" and G.type(plan.steps) == "table"
            and #plan.steps >= 1 and #plan.steps <= 4 and G.type(plan.id) == "string" and state.mode ~= "chat" then
            if state.executed[plan.id] then
                cancel(state, "计划回执未更新，已停止重复执行。", "duplicate_plan", "offline")
                return
            end
            state.executed[plan.id] = true
            notifyTask(state, true, "acting", data.message)
            Actor.accept(state, plan)
        elseif waiting[data.status] then
            notifyTask(state, true, data.status, data.message)
            schedule(state)
        else
            if data.resumable and state.journey then paused = state end
            release(state, data.status, data.message)
        end
    end)
end

local function addChat(state, entry)
    if G.type(entry) ~= "table" or G.type(entry.id) ~= "string" or not entry.id:match("^[%w_.-]+$")
        or #entry.id > 100 or state.chatSeen[entry.id] then return end
    local text, speaker = truncate(entry.text, 600), truncate(entry.speaker, 160)
    if text == "" or speaker == "" then return end
    state.chatSeen[entry.id] = true
    local receivedAt = G.type(entry.receivedAt) == "number" and entry.receivedAt or G.GetStaticTime()
    G.table.insert(state.chat, { id = entry.id, text = text, speaker = speaker,
        channel = entry.channel == "whisper" and "whisper" or "public", receivedAt = receivedAt })
    if #state.chat > 12 then
        local previous = G.table.remove(state.chat, 1)
        state.chatSeen[previous.id] = nil
    end
end

local function command(player, mode, value, history, heading, explore, useTools, craftTools, trials)
    if not surfaceServer() or not isHost(player) then return end
    if mode == "cancel" or mode == "manual" then
        if runtime ~= nil and runtime.body == player then
            cancel(runtime, "玩家取消了指令。", mode == "manual" and "manual_input" or "player_cancel")
        end
        return
    end
    if not ready then return notify(player, false, "unconfigured", "请配置本机桥接。") end
    if mode ~= "execute" and mode ~= "chat" and mode ~= "auto" and mode ~= "autonomous" then return end
    if player:HasTag("playerghost") or player.components.health == nil or player.components.health:IsDead()
        or player.components.playercontroller == nil or player.components.inventory == nil then
        return notify(player, false, "blocked", "请使用活着的地表角色。")
    end
    value = truncate(value, 1000):match("^%s*(.-)%s*$")
    if value == "" then return end
    local resume
    if mode == "auto" and (value == "暂停任务" or value == "暂停") then
        if runtime ~= nil and runtime.body == player and runtime.journey then
            return cancel(runtime, "已暂停，发送「继续任务」恢复。", "pause", "paused")
        end
        return notify(player, runtime ~= nil, "blocked", "当前没有可暂停的长程任务。")
    end
    if mode == "auto" and (value == "继续任务" or value == "恢复任务") then
        if runtime ~= nil or paused == nil or paused.body ~= player or paused.world ~= G.TheWorld then
            return notify(player, runtime ~= nil, "blocked", "没有可恢复的任务，或已有任务正在运行。")
        end
        resume, value = paused, paused.command
    end
    local objective, scope
    if mode == "autonomous" then
        local name = autonomousItems[value]
        if name == nil or G.type(explore) ~= "boolean" then
            return notify(player, false, "blocked", "请选择火把或斧头及探索范围。")
        end
        objective = { kind = "inventory_at_least", item = value, count = 1 }
        scope = { explore = explore, adaptive = explore, useTools = useTools == true, craftTools = useTools == true and craftTools == true,
            trials = useTools == true and trials == true,
            untilPhase = "night", walkBudget = explore and 96 or 0,
            radius = explore and 64 or 16 }
        value = "入夜前准备一件" .. name .. (explore and "，允许探索附近。" or "，仅在起点附近备料。")
    end
    if runtime ~= nil then
        if runtime.body ~= player then return notify(player, false, "blocked", "房间里已有执行中的大肥鱼任务。") end
        cancel(runtime, "玩家发起了新指令。", "new_command")
    end
    serial = serial + 1
    local worldId = G.TheNet:GetSessionIdentifier()
    local session = ((worldId or "world"):gsub("[^%w.-]", "")):sub(1, 50)
        .. "." .. player.GUID
    local state = { body = player, world = G.TheWorld, origin = player:GetPosition(), sessionId = session,
        mode = mode, id = session .. "." .. serial .. "." .. G.math.floor(G.GetStaticTime() * 1000),
        executed = {}, sent = {}, chat = {}, chatSeen = {}, delay = 1.4 }
    if objective ~= nil then
        state.objective = objective
        state.useTools = scope.useTools
        state.craftTools = scope.craftTools
        state.trials = scope.trials
        state.madeTools = {}
        state.walk = { frontiers = scope.explore, untilPhase = scope.untilPhase, remaining = scope.walkBudget,
            adaptive = scope.adaptive, allocated = scope.walkBudget, spent = 0,
            reach = scope.radius, choices = {} }
        state.startedDay = state.world.state.cycles
        state.untilStaticTime = G.GetStaticTime() + 300
        state.onStop = function(code, message, status) cancel(state, message, code, status) end
    elseif mode ~= "chat" then
        state.journey, state.command, state.useTools = true, value, true
        state.untilStaticTime = G.GetStaticTime() + 1800
        if resume then
            state.origin, state.walk, state.resumeOf = resume.origin, resume.walk, resume.id
            state.confirmed = resume.confirmed
            state.mapStartSeen, state.mapTrail = resume.mapStartSeen, resume.mapTrail
            state.untilStaticTime = G.GetStaticTime() + (resume.remainingTime or 0)
            paused = nil
        else
            state.walk = Actor.walkScope(value, heading, true)
            if state.walk and state.walk.frontiers then
                state.walk.adaptive, state.walk.allocated, state.walk.spent = true, 96, 0
            end
        end
        state.onStop = function(code, message, status) cancel(state, message, code, status) end
    end
    local recent = G.type(history) == "string" and #history <= 14000 and decode(history) or nil
    if recent ~= nil then
        for i = G.math.max(1, #recent - 11), #recent do addChat(state, recent[i]) end
    end
    runtime = state
    if state.journey then
        Actor.attach(state)
        state.sendGuard = function(r)
            exchange(state, "guard", { planId = r.id, risk = r.code, previous = r.previous, sample = r.sample })
        end
        state.beginGuard = function(r, message)
            notifyTask(state, true, "acting", message)
            -- A pending result must be acknowledged first. A status poll may be discarded.
            if state.sendingResult then return end
            if state.pollTask then state.pollTask:Cancel(); state.pollTask = nil end
            state.sendGuard(r)
        end
        state.finishGuard = function()
            local r = state.rescue
            if not r or not r.ack or not r.done then return end
            state.rescue = nil
            if r.done.outcome == "interrupted" then
                state.stopPending = { code = "unsafe", message = r.done.detail, status = "cancelled" }
            end
            state.onResult(r.done)
        end
    end
    state.onResult = function(result)
        if runtime ~= state then return end
        if state.journey then
            state.confirmed = state.confirmed or {}
            for _, effect in G.ipairs(result.effects or {}) do
                if effect.verified then
                    if effect.food then state.confirmed.food = true end
                    if effect.kind == "place" then state.confirmed["place:" .. effect.item] = true end
                    if effect.kind == "craft" then state.confirmed["materials:" .. effect.item] = true end
                end
            end
        end
        result.observation, result.chat = Actor.observe(state), state.chat
        state.delay = 1.4
        local stop = state.stopPending
        if stop ~= nil then notifyTask(state, false, stop.status, stop.message)
        else notifyTask(state, true, "reviewing", result.detail) end
        exchange(state, "result", result)
    end
    state.actorTask = state.world:DoPeriodicTask(.2, function()
        if not player:IsValid() or player:HasTag("playerghost")
            or player.components.health == nil or player.components.health:IsDead() then
            return cancel(state, "角色已离开或死亡。", "player_unavailable")
        end
        if (state.objective ~= nil or state.journey) and (not surfaceServer() or not isHost(player)) then
            return cancel(state, "房主授权已失效。", "unauthorized")
        end
        Actor.update(state)
    end)
    notifyTask(state, true, "queued", "")
    exchange(state, "start", { command = value, mode = mode, worldId = worldId, character = character(player),
        observation = Actor.observe(state), chat = state.chat, objective = objective, scope = scope,
        journey = state.journey, resumeOf = state.resumeOf, confirmed = state.confirmed })
end

AddModRPCHandler(namespace, "command", command)
AddModRPCHandler(namespace, "chat", function(player, data)
    if runtime ~= nil and runtime.body == player and G.type(data) == "string" and #data < 1400 then
        addChat(runtime, decode(data))
    end
end)
AddModRPCHandler(namespace, "speech_ack", function(player, id, sent)
    local pending = player.dafeiyuSpeech
    local state = pending ~= nil and pending[id] or nil
    if state ~= nil then
        pending[id] = nil
        request(state, "channel", { messageId = id, sent = sent == true })
    end
end)
AddClientModRPCHandler(namespace, "state", function(active, status, message)
    if refreshHud ~= nil then refreshHud(active, status, message) end
end)
AddClientModRPCHandler(namespace, "say", function(id, message)
    local sent = speak ~= nil and speak(message) or false
    SendModRPCToServer(GetModRPC(namespace, "speech_ack"), id, sent)
end)

local controls = {
    [G.CONTROL_MOVE_UP] = true, [G.CONTROL_MOVE_DOWN] = true, [G.CONTROL_MOVE_LEFT] = true, [G.CONTROL_MOVE_RIGHT] = true,
    [G.CONTROL_PRIMARY] = true, [G.CONTROL_SECONDARY] = true, [G.CONTROL_ATTACK] = true, [G.CONTROL_ACTION] = true,
}
local pendingClient = false
local function manual(player)
    if runtime ~= nil and runtime.body == player then
        cancel(runtime, "已由玩家打断。", "manual_input")
    elseif player == G.ThePlayer and pendingClient then
        pendingClient = false
        SendModRPCToServer(GetModRPC(namespace, "command"), "manual", "", "")
    end
end

AddComponentPostInit("playercontroller", function(controller)
    local onControl = controller.OnControl
    controller.OnControl = function(self, control, down, ...)
        if down and controls[control] and self:IsEnabled() then manual(self.inst) end
        return onControl(self, control, down, ...)
    end
end)

if not G.TheNet:IsDedicated() then
    local Hud = G.require("widgets/dafeiyu_decision_hud")
    local recent, chatSerial = {}, 0
    local function send(mode, value, explore, useTools, craftTools, trials)
        local player = G.ThePlayer
        if player == nil then return end
        if not (G.TheNet:GetIsServerAdmin() or surfaceServer()) then return end
        local text = G.json.encode(recent)
        local heading = G.TheCamera ~= nil and G.TheCamera:GetHeadingTarget() or nil
        if surfaceServer() then command(player, mode, value or "", text, heading, explore, useTools, craftTools, trials)
        else
            if mode == "execute" or mode == "auto" or mode == "autonomous" then pendingClient = true end
            SendModRPCToServer(GetModRPC(namespace, "command"), mode, value or "", text, heading, explore, useTools, craftTools, trials)
        end
    end
    speak = function(text)
        if G.type(text) ~= "string" or text == "" or text:find("^%s*/") or G.ThePlayer == nil then return false end
        G.TheNet:Say("大肥鱼：" .. text, false)
        return true
    end
    refreshHud = function(active, status, message)
        pendingClient = active
        local player = G.ThePlayer
        local panel = player and player.HUD and player.HUD.dafeiyuDecision
        if panel ~= nil then panel:SetDecision(active, status, message) end
    end
    AddClassPostConstruct("screens/playerhud", function(hud)
        local function receive(entry)
            if not (G.TheNet:GetIsServerAdmin() or surfaceServer()) then return end
            if G.ChatTypes == nil or entry.type ~= G.ChatTypes.Message or entry.sender_userid == nil
                or entry.message == nil or entry.message:find("^大肥鱼：") then return end
            chatSerial = chatSerial + 1
            local line = { id = tostring(hud.inst.GUID) .. "." .. chatSerial, speaker = entry.sender or "玩家",
                text = truncate(entry.message, 600), channel = entry.localonly and "whisper" or "public",
                receivedAt = G.GetStaticTime() }
            G.table.insert(recent, line)
            if #recent > 12 then G.table.remove(recent, 1) end
            if runtime ~= nil and runtime.body == G.ThePlayer then addChat(runtime, line)
            elseif pendingClient then SendModRPCToServer(GetModRPC(namespace, "chat"), G.json.encode(line)) end
        end
        hud.inst:DoStaticTaskInTime(0, function()
            if G.TheNet:GetIsServerAdmin() or surfaceServer() then
                hud.dafeiyuDecision = hud.root:AddChild(Hud(send))
                if G.ChatHistory ~= nil then
                    recent = {}
                    G.ChatHistory:AddChatHistoryListener(receive)
                    hud.inst:ListenForEvent("onremove", function() G.ChatHistory:RemoveChatHistoryListener(receive) end)
                end
            end
        end)
    end)
end
