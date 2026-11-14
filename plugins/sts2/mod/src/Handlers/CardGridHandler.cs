using Godot;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.CommonUi;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// Handles two-phase card grid screens: DeckUpgrade, DeckTransform, DeckEnchant, DeckCardSelect.
/// Flow: select cards -> main confirm -> preview appears -> preview confirm -> screen closes.
/// Each call does one step, relying on the _Process tick loop to call again.
/// 中文：处理“卡组网格”类二次确认界面（升级/转化/附魔/选卡等），流程为 选卡→主确认→出现预览→预览确认→关闭。
/// 每次 Handle 只推进一步，依赖 AutoSlayNode 的 _Process 轮询反复调用。
/// 双角色：有 LLM 时通过静态字段 _llmChoice 接收 AutoSlayNode 下发的 1-based 卡索引，本类仅按该索引点选（纯执行器）；
/// 无 LLM 时在选卡阶段用 rng 随机挑一张作兜底。
/// </summary>
public static class CardGridHandler
{
    // Known preview container node names across different screen types
    // 中文：不同界面里“预览容器”节点的各种可能名字，用于统一探测预览是否可见
    private static readonly string[] PreviewNames =
    {
        "%PreviewContainer",
        "%UpgradeSinglePreviewContainer",
        "%UpgradeMultiPreviewContainer",
        "%EnchantSinglePreviewContainer",
        "%EnchantMultiPreviewContainer",
    };

    // 暂存 LLM 决定的卡牌索引（1-based）；null 表示没有待应用的 LLM 选择，此时走随机兜底
    private static int? _llmChoice;

    /// <summary>
    /// Set the LLM's chosen card index (1-based). Called before Handle() on the next tick.
    /// 中文：由 AutoSlayNode 在下发 LLM 结果时调用，写入 1-based 选卡索引，供下一次 Handle() 应用。
    /// </summary>
    public static void SetLlmChoice(int choice) => _llmChoice = choice;

    /// <summary>
    /// Returns true if an LLM choice is pending (waiting to be applied by Handle()).
    /// 中文：是否有尚未被 Handle() 消费的 LLM 选择；AutoSlayNode 据此决定是否还要再向 LLM 请求。
    /// </summary>
    public static bool HasPendingLlmChoice => _llmChoice.HasValue;

    /// <summary>
    /// 网格选卡界面的单步状态机：按“预览确认→主确认→选卡”三阶段各推进一格。
    /// 返回值为下一帧前的节流延时（秒）：1.0=完成/关闭，0.5=点了主确认或无卡可点，0.3=选卡后等预览或等确认就绪，0=界面已失效。
    /// </summary>
    public static double Handle(Node screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // Phase 3: Preview visible — find and click the confirm inside it
        var visiblePreview = FindVisiblePreview(screen);
        if (visiblePreview != null)
        {
            var previewConfirm = visiblePreview.GetNodeOrNull<NConfirmButton>("Confirm")
                ?? visiblePreview.GetNodeOrNull<NConfirmButton>("%PreviewConfirm")
                ?? AutoSlayHelpers.FindFirst<NConfirmButton>(visiblePreview);
            if (previewConfirm?.IsEnabled == true)
            {
                MainFile.Logger.Info("[AutoSlay] Clicking preview confirm");
                previewConfirm.ForceClick();
                return 1.0;
            }
            // Preview visible but confirm not ready yet — wait
            return 0.3;
        }

        // Phase 2: Main confirm enabled (no preview yet) — click to trigger preview
        var mainConfirm = screen.GetNodeOrNull<NConfirmButton>("Confirm")
            ?? screen.GetNodeOrNull<NConfirmButton>("%Confirm");
        if (mainConfirm?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking main confirm to show preview");
            mainConfirm.ForceClick();
            return 0.5;
        }

        // Phase 1: Select a card
        var cards = AutoSlayHelpers.FindAll<NGridCardHolder>(screen);
        if (cards.Count == 0) return 0.5;

        NGridCardHolder pick;
        // 优先应用 LLM 下发的索引（需在 1..cards.Count 范围内），否则随机兜底；无论哪条路径消费后都清空 _llmChoice
        if (_llmChoice.HasValue && _llmChoice.Value >= 1 && _llmChoice.Value <= cards.Count)
        {
            pick = cards[_llmChoice.Value - 1];
            MainFile.Logger.Info($"[AutoSlay/LLM] Selecting card {_llmChoice.Value} in grid ({cards.Count} available)");
            _llmChoice = null;
        }
        else
        {
            pick = cards[rng.Next(cards.Count)];
            MainFile.Logger.Info($"[AutoSlay] Selecting random card in grid ({cards.Count} available)");
            _llmChoice = null;
        }

        var grid = AutoSlayHelpers.FindFirst<NCardGrid>(screen);
        if (grid != null)
        {
            // 通过发出 HolderPressed 信号模拟点击选中该卡（游戏自身的选中入口）
            MainFile.Logger.Info($"[AutoSlay] Emitting HolderPressed for {pick.CardModel?.Id.Entry ?? "?"}");
            grid.EmitSignal(NCardGrid.SignalName.HolderPressed, pick);
        }
        return 0.3;
    }

    /// <summary>
    /// 遍历 PreviewNames 探测当前是否有可见的预览容器，返回第一个 Visible 的节点（无则 null）。
    /// </summary>
    internal static Control? FindVisiblePreview(Node screen)
    {
        foreach (var name in PreviewNames)
        {
            var container = screen.GetNodeOrNull<Control>(name);
            if (container?.Visible == true)
                return container;
        }
        return null;
    }
}
