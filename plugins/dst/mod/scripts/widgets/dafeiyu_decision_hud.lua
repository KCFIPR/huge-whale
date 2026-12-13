local Widget = require("widgets/widget")
local Image = require("widgets/image")
local Text = require("widgets/text")
local TextButton = require("widgets/textbutton")
local ChatInputScreen = require("screens/chatinputscreen")

local captions = {
    idle = "等待指令", queued = "连接 dsh", planning = "正在规划", acting = "正在执行",
    ready = "准备执行", reviewing = "正在核对结果", done = "任务完成", cancelled = "已取消",
    failed = "请求失败", blocked = "任务受阻", clarify = "需要确认", reply = "已回复",
    ignore = "本次略过", offline = "dsh 已断开", pairing = "配对令牌无效",
    unconfigured = "请配置本机桥接", expired = "任务已到时限", paused = "已暂停",
}

local function label(parent, value, size, x, y)
    local widget = parent:AddChild(Text(CHATFONT or UIFONT, size, value))
    widget:SetPosition(x, y)
    widget:SetClickable(false)
    return widget
end

local function button(parent, caption, x, y, click)
    local widget = parent:AddChild(TextButton())
    widget:SetFont(CHATFONT or UIFONT)
    widget:SetTextSize(17)
    widget:SetText(caption)
    widget:SetPosition(x, y)
    widget:SetOnClick(click)
    return widget
end

local function prompt(send)
    local screen = ChatInputScreen(false)
    screen.chat_type:SetFont(CHATFONT or UIFONT)
    screen.chat_type:SetString("对大肥鱼说")
    screen.Run = function(self)
        local value = self.chat_edit:GetString():match("^%s*(.-)%s*$")
        if value ~= "" then send("auto", value) end
    end
    TheFrontEnd:PushScreen(screen)
end

local DecisionHud = Class(Widget, function(self, send)
    Widget._ctor(self, "DafeiyuDecisionHud")
    self:SetHAnchor(ANCHOR_LEFT)
    self:SetVAnchor(ANCHOR_TOP)
    self:SetScaleMode(SCALEMODE_PROPORTIONAL)
    self:SetPosition(64, -118)

    local panel = self:AddChild(Widget("command"))
    self.panel = panel
    panel:SetPosition(195, -65)
    local background = panel:AddChild(Image("images/global.xml", "square.tex"))
    background:SetSize(390, 132)
    background:SetTint(.055, .07, .085, .8)
    background:SetClickable(false)
    label(panel, "大肥鱼", 21, -138, 43):SetColour(.98, .85, .62, 1)
    self.status = label(panel, "", 17, 10, 43)
    self.status:SetColour(.72, .84, .89, 1)
    self.reason = label(panel, "", 18, 0, 2)
    self.reason:SetColour(.98, .96, .90, 1)
    self.reason:SetHAlign(ANCHOR_LEFT)
    button(panel, "发消息", -142, -43, function() prompt(send) end)
    button(panel, "看看频道", -51, -43, function() send("chat", "读一下最近的频道聊天，判断是否需要回复。") end)
    self.cancel = button(panel, "取消任务", 141, -43, function() send("cancel") end)

    local picker = panel:AddChild(Widget("autonomous"))
    local pickerBackground = picker:AddChild(Image("images/global.xml", "square.tex"))
    pickerBackground:SetSize(390, 132)
    pickerBackground:SetTint(.055, .07, .085, 1)
    label(picker, "自主准备", 21, -130, 43):SetColour(.98, .85, .62, 1)
    label(picker, "入夜即停", 16, -44, 43)
    local useTools, craftTools, trials = true, true, false
    local tools, crafting, trialButton
    trialButton = button(picker, "试验：关", 61, 43, function()
        trials = not trials
        trialButton:SetText(trials and "试验：开" or "试验：关")
    end)
    tools = button(picker, "砍树采矿：开", -91, 9, function()
        useTools = not useTools
        tools:SetText(useTools and "砍树采矿：开" or "砍树采矿：关")
        if useTools then crafting:Show(); trialButton:Show()
        else crafting:Hide(); trialButton:Hide() end
    end)
    crafting = button(picker, "缺工具时制作：开", 83, 9, function()
        craftTools = not craftTools
        crafting:SetText(craftTools and "缺工具时制作：开" or "缺工具时制作：关")
    end)
    local explore = false
    local exploration
    exploration = button(picker, "探索：关", 0, -25, function()
        explore = not explore
        exploration:SetText(explore and "探索：开" or "探索：关")
    end)
    local function prepare(item)
        picker:Hide()
        send("autonomous", item, explore, useTools, useTools and craftTools, useTools and trials)
    end
    button(picker, "准备火把", -122, -25, function() prepare("torch") end)
    button(picker, "准备斧头", 122, -25, function() prepare("axe") end)
    button(picker, "返回", 154, 43, function() picker:Hide() end)
    picker:Hide()
    button(panel, "自主准备", 45, -43, function()
        picker:MoveToFront()
        picker:Show()
    end)
    button(panel, "收起", 154, 43, function()
        panel:Hide()
        self.open:Show()
    end)
    self.open = button(self, "大肥鱼", 45, -16, function()
        self.open:Hide()
        panel:Show()
    end)
    self.open:Hide()
    self:SetDecision(false, "idle", "")
end)

function DecisionHud:SetDecision(active, status, message)
    self.status:SetString(captions[status] or status or captions.idle)
    local text = message ~= nil and message ~= "" and message or "发消息提问、执行指令，或启动自主准备。"
    self.reason:SetMultilineTruncatedString(text, 3, 350, nil, true)
    if active then self.cancel:Show() else self.cancel:Hide() end
end

return DecisionHud
