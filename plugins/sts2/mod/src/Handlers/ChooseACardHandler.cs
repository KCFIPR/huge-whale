using Godot;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// “Choose a Card”(NChooseACardSelectionScreen) 选卡界面处理器，由 AutoSlayNode 的 overlay 分发流程委派调用。
/// 单次点击型界面：从界面内所有 NCardHolder 中随机挑一张，发出其 Pressed 信号即完成选择（该信号本身即触发确认）。
/// 说明：本类无 _llmChoice 注入字段，故不参与 LLM 决策路径，无论是否启用 LLM 均按随机方式执行。
/// </summary>
public static class ChooseACardHandler
{
    /// <summary>
    /// 随机选中并点击一张卡。返回值为节流延时（秒）：1.0=已点击选择，0.5=暂无卡可点（等下一帧），0=界面已失效。
    /// </summary>
    public static double Handle(NChooseACardSelectionScreen screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;
        var holders = AutoSlayHelpers.FindAll<NCardHolder>(screen);
        if (holders.Count == 0) return 0.5;
        // 随机挑一个卡槽并发出 Pressed 信号模拟点击（一次即完成）
        var pick = holders[rng.Next(holders.Count)];
        pick.EmitSignal(NCardHolder.SignalName.Pressed, pick);
        return 1.0;
    }
}
