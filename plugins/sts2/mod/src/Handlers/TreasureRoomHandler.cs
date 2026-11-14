using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Screens.TreasureRoomRelic;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 藏宝室/宝箱房处理器：当游戏进入宝箱房（<c>NTreasureRoom</c>）时由 AutoSlayNode
/// 委派至此。以 <see cref="_chestOpened"/> 作为阶段状态，按固定顺序推进三步：
/// 1) 先点击宝箱触发开箱动画；2) 逐个拾取宝箱里掉落的遗物；3) 点“继续”按钮离房。
/// 这是确定性流程（既无随机挑选、也未接入 LLM 决策），只需按 UI 就绪顺序点到位即可。
/// </summary>
public static class TreasureRoomHandler
{
    // 标记本房宝箱是否已被点开，用于区分“开箱前/开箱后”两个阶段
    private static bool _chestOpened;

    /// <summary>
    /// 复位阶段状态：在新一次进入宝箱房前由调用方重置，避免残留上局的开箱标记。
    /// </summary>
    public static void Reset() => _chestOpened = false;

    /// <summary>
    /// 处理一次宝箱房：按“开宝箱 → 拾取遗物 → 点继续”顺序执行当前可做的第一步，
    /// 后续步骤靠 _Process 轮询再次进入本方法继续推进。
    /// </summary>
    /// <param name="room">当前宝箱房节点。</param>
    /// <returns>馈入 AutoSlayNode 的 <c>_cooldown</c> 的等待秒数；无有效实例时返回 0。</returns>
    public static double Handle(NTreasureRoom room)
    {
        if (!GodotObject.IsInstanceValid(room)) return 0;

        // Step 1: Open chest first (matching official AutoSlay flow)
        if (!_chestOpened)
        {
            var chest = room.GetNodeOrNull<NClickableControl>("Chest");
            if (chest != null && GodotObject.IsInstanceValid(chest) && chest.IsEnabled)
            {
                MainFile.Logger.Info("[AutoSlay] Opening chest");
                chest.ForceClick();
                _chestOpened = true;
                return 2.0;
            }
        }

        // Step 2: Pick up relics
        var relics = AutoSlayHelpers.FindAll<NTreasureRoomRelicHolder>(room)
            .Where(r => r.IsEnabled && r.Visible)
            .ToList();
        if (relics.Count > 0)
        {
            MainFile.Logger.Info($"[AutoSlay] Picking up relic ({relics.Count} available)");
            relics[0].ForceClick();
            return 1.0;
        }

        // Step 3: Proceed
        var proceed = room.ProceedButton;
        if (proceed?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking treasure room proceed");
            proceed.ForceClick();
            _chestOpened = false;
            return 1.5;
        }

        MainFile.Logger.Info("[AutoSlay] Treasure room: waiting");
        return 0.5;
    }
}
