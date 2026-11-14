using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 事件房间处理器：当游戏进入事件房间（Event Room）时由 AutoSlayNode 委派至此。
/// 按优先级依次尝试三种交互：1) 点击“继续/Proceed”按钮结束事件；2) 在尚未锁定
/// （!IsLocked）的事件选项中随机挑一个点选；3) 点击 Ancient（通关首领前对话）
/// 事件专用的对话热区 <c>%DialogueHitbox</c>。
/// 属于随机兜底实现：事件选项通过 <c>rng</c> 等概率随机选择，本文件
/// 未接入 LLM 决策路径。
/// </summary>
public static class EventRoomHandler
{
    /// <summary>
    /// 处理一次事件房间：按“继续按钮 &gt; 随机事件选项 &gt; Ancient 对话热区”的顺序
    /// 执行能做的第一步，剩余步骤依赖后续 _Process 轮询继续推进。
    /// </summary>
    /// <param name="eventRoom">当前事件房间节点。</param>
    /// <param name="rng">随机数源，用于在多个可用事件选项间随机选择。</param>
    /// <returns>馈入 AutoSlayNode 的 <c>_cooldown</c> 的等待秒数；无有效实例时返回 0。</returns>
    public static double Handle(Node eventRoom, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(eventRoom)) return 0;

        // Look for proceed button first (some events have it after completion)
        var proceedBtn = AutoSlayHelpers.FindFirst<NProceedButton>(eventRoom);
        if (proceedBtn?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking event proceed button");
            proceedBtn.ForceClick();
            return 1.0;
        }

        // Try unlocked event options
        // 过滤掉被锁定（如需条件解锁）的选项，只保留可点击的
        var options = AutoSlayHelpers.FindAll<NEventOptionButton>(eventRoom)
            .Where(o => !o.Option.IsLocked)
            .ToList();

        if (options.Count > 0)
        {
            // 在解锁的事件选项中等概率随机挑一个点选（随机兜底策略）
            var pick = options[rng.Next(options.Count)];
            MainFile.Logger.Info("[AutoSlay] Selecting event option");
            pick.ForceClick();
            return 1.0;
        }

        // Try clicking dialogue hitbox (Ancient event)
        var dialogueBtn = eventRoom.GetNodeOrNull<NButton>("%DialogueHitbox");
        if (dialogueBtn != null && dialogueBtn.Visible && dialogueBtn.IsEnabled)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking Ancient event dialogue");
            dialogueBtn.EmitSignal(NClickableControl.SignalName.Released, dialogueBtn);
            return 0.5;
        }

        return 0.5;
    }
}
