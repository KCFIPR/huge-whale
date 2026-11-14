using System.Collections.Generic;
using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Rewards;
using MegaCrit.Sts2.Core.Nodes.Screens;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Rewards;
using MegaCrit.Sts2.Core.Runs;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 战后奖励总览界面（NRewardsScreen）自动处理 handler。由 AutoSlayNode 在奖励阶段委派调用。
/// 职责：按队列逐个点击可领取的奖励按钮（全部领取完后点击 Proceed 继续），
/// 并在没有空药水位时跳过 PotionReward，若 Proceed 卡死则强制移除覆盖层。
/// 用 _triedRewards 记录已点过的奖励以免重复点击。本 handler 为确定性流程，未接入 LLM。
/// </summary>
public static class RewardsHandler
{
    // 记录本次奖励界面中已尝试点击过的按钮 InstanceId，防止同一奖励被反复点。
    private static readonly HashSet<ulong> _triedRewards = new();

    /// <summary>清空已尝试奖励的记录（一般在进入新奖励界面或离店等时机由外部调用）。</summary>
    public static void ClearTried() => _triedRewards.Clear();

    /// <summary>
    /// 处理奖励界面一帧：优先点击一个尚未尝试、可用且（若为药水）有空位可放的奖励按钮；
    /// 若无则点击 Proceed；若 Proceed 仍卡死则强制移除覆盖层。
    /// 返回"冷却秒数"馈入 AutoSlayNode 的 _cooldown（点击后为 1.0，界面无效时 0）。未接入 LLM。
    /// </summary>
    public static double Handle(NRewardsScreen screen)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // Skip potion rewards if no open slots (like original)
        bool hasPotionSlots = false;
        var runState = RunManager.Instance?.DebugOnlyGetState();
        if (runState != null)
        {
            var player = LocalContext.GetMe(runState);
            hasPotionSlots = player?.HasOpenPotionSlots ?? false;
        }

        var allBtns = AutoSlayHelpers.FindAll<NRewardButton>(screen);
        var btn = allBtns.FirstOrDefault(b =>
            b.IsEnabled
            && !_triedRewards.Contains(b.GetInstanceId())
            && (b.Reward is not PotionReward || hasPotionSlots));

        if (btn != null)
        {
            MainFile.Logger.Info($"[AutoSlay] Clicking reward button: {btn.Reward?.GetType().Name ?? "unknown"} (enabled={allBtns.Count(b => b.IsEnabled)}, tried={_triedRewards.Count})");
            _triedRewards.Add(btn.GetInstanceId());
            btn.ForceClick();
            return 1.0;
        }

        var proceed = AutoSlayHelpers.FindFirst<NProceedButton>(screen);
        if (proceed?.IsEnabled == true)
        {
            _triedRewards.Clear();
            proceed.ForceClick();
            return 1.0;
        }

        // Proceed stuck — force remove
        MainFile.Logger.Info("[AutoSlay] Proceed stuck, force-removing rewards overlay");
        _triedRewards.Clear();
        NOverlayStack.Instance?.Remove(screen);
        return 1.0;
    }
}
