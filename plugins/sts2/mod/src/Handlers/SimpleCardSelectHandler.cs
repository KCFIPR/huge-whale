using Godot;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// “简单选卡界面”(NSimpleCardSelectScreen) 处理器，由 AutoSlayNode 的 overlay 分发流程委派调用。
/// 与 CardGridHandler 不同：这里无需二次预览确认，流程为 选一张卡→点 %Confirm→界面关闭，每次 Handle 只推进一步。
/// 双角色：有 LLM 时通过静态字段 _llmChoice 接收 AutoSlayNode 下发的 1-based 卡索引并据此点选（纯执行器）；
/// 无 LLM 时用 rng 随机选一张作兜底。
/// </summary>
public static class SimpleCardSelectHandler
{
    // 暂存 LLM 决定的卡牌索引（1-based）；null 表示无待应用选择，走随机兜底
    private static int? _llmChoice;

    /// <summary>
    /// 由 AutoSlayNode 写入 LLM 决定的 1-based 选卡索引，供下一次 Handle() 应用。
    /// </summary>
    public static void SetLlmChoice(int choice) => _llmChoice = choice;

    /// <summary>
    /// 是否尚有未被 Handle() 消费的 LLM 选择；AutoSlayNode 据此判断是否需要继续等待/请求 LLM。
    /// </summary>
    public static bool HasPendingLlmChoice => _llmChoice.HasValue;

    /// <summary>
    /// 简单选卡界面的单步执行：确认按钮可用则点击确认（选卡已完成/可跳过），否则选中一张卡。
    /// 返回值为下一帧前的节流延时（秒）：1.0=点了确认（即将关闭），0.5=已选卡或无卡可点，0=界面已失效。
    /// </summary>
    public static double Handle(NSimpleCardSelectScreen screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // If confirm is available, click it
        // 中文：确认按钮已可用，说明卡已选好（或允许直接确认），点击它推进到关闭
        var confirm = screen.GetNodeOrNull<NConfirmButton>("%Confirm");
        if (confirm?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking simple card select confirm");
            confirm.ForceClick();
            return 1.0;
        }

        var cards = AutoSlayHelpers.FindAll<NGridCardHolder>(screen);
        if (cards.Count == 0) return 0.5;

        NGridCardHolder pick;
        // 优先应用 LLM 下发的索引（须在 1..cards.Count 内），否则随机兜底；两条路径消费后都会清空 _llmChoice
        if (_llmChoice.HasValue && _llmChoice.Value >= 1 && _llmChoice.Value <= cards.Count)
        {
            pick = cards[_llmChoice.Value - 1];
            MainFile.Logger.Info($"[AutoSlay/LLM] Selecting card {_llmChoice.Value} in simple select ({cards.Count} available)");
            _llmChoice = null;
        }
        else
        {
            pick = cards[rng.Next(cards.Count)];
            MainFile.Logger.Info($"[AutoSlay] Selecting random card in simple select ({cards.Count} available)");
            _llmChoice = null;
        }

        var grid = AutoSlayHelpers.FindFirst<NCardGrid>(screen);
        if (grid != null)
        {
            // 发出 HolderPressed 信号模拟点击选中该卡，下一帧再点确认
            MainFile.Logger.Info($"[AutoSlay] Emitting HolderPressed for {pick.CardModel?.Id.Entry ?? "?"}");
            grid.EmitSignal(NCardGrid.SignalName.HolderPressed, pick);
        }
        return 0.5;
    }
}
