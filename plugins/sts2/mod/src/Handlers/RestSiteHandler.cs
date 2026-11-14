using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.RestSite;
using MegaCrit.Sts2.Core.Nodes.Rooms;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 篝火/休息处处理器：当游戏进入休息处房间（<c>NRestSiteRoom</c>）时由 AutoSlayNode
/// 委派至此。处理两类界面状态：若已选完操作出现“继续”按钮则点它离房；否则在当前
/// 可用的篝火选项（<c>NRestSiteButton</c>，如休息、锻造等，具体取决于本局提供的动作）中随机选一个。
/// 属于随机兜底实现：篝火动作通过 <c>rng</c> 等概率随机选择，本文件未接入
/// LLM 决策路径。
/// </summary>
public static class RestSiteHandler
{
    /// <summary>
    /// 处理一次篝火界面：优先点“继续”按钮离房，否则在已启用（IsEnabled）的篝火
    /// 选项中随机点一个；每帧调用只推进一步。
    /// </summary>
    /// <param name="room">当前休息处房间节点。</param>
    /// <param name="rng">随机数源，用于在多个可用篝火选项间随机选择。</param>
    /// <returns>馈入 AutoSlayNode 的 <c>_cooldown</c> 的等待秒数；无有效实例时返回 0。</returns>
    public static double Handle(NRestSiteRoom room, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(room)) return 0;

        // Check for proceed button (after choosing an option)
        var proceed = room.ProceedButton;
        if (proceed?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking rest site proceed");
            proceed.ForceClick();
            return 1.5;
        }

        // 收集当前已启用的篝火选项按钮
        var btns = AutoSlayHelpers.FindAll<NRestSiteButton>(room)
            .Where(b => b.Option.IsEnabled)
            .ToList();
        if (btns.Count == 0) return 0.5;

        // 在可用篝火选项中随机点一个（随机兜底策略）
        btns[rng.Next(btns.Count)].ForceClick();
        return 1.5;
    }
}
