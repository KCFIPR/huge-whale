using Godot;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 战斗后“卡牌奖励”选卡界面(NCardRewardSelectionScreen) 处理器，由 AutoSlayNode 的 overlay 分发流程委派调用。
/// 逻辑与 ChooseACardHandler 类似：从界面内所有 NCardHolder 中随机挑一张并发出其 Pressed 信号完成选牌（可跳过/取牌）。
/// 说明：本类无 _llmChoice 注入字段，无论是否启用 LLM 均按随机方式执行；返回延时更长以适配奖励界面较重的动画过渡。
/// </summary>
public static class CardRewardHandler
{
    /// <summary>
    /// 随机选中并点击一张奖励卡。返回值为节流延时（秒）：1.5=已点击选择（留较长动画时间），0.5=暂无卡可点（等下一帧），0=界面已失效。
    /// </summary>
    public static double Handle(NCardRewardSelectionScreen screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;
        var holders = AutoSlayHelpers.FindAll<NCardHolder>(screen);
        if (holders.Count == 0) return 0.5;
        // 随机挑一个卡槽并发出 Pressed 信号模拟点击（一次即完成取牌）
        var pick = holders[rng.Next(holders.Count)];
        pick.EmitSignal(NCardHolder.SignalName.Pressed, pick);
        return 1.5;
    }
}
