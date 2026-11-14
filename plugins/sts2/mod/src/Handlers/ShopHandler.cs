using System.Linq;
using System.Threading.Tasks;
using Godot;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Screens.Shops;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 商店（NMerchantRoom）自动处理 handler。由 AutoSlayNode 在检测到商人房间阶段时委派调用。
/// 职责：打开背包、随机购买若干件买得起的商品（排除移除服务 NMerchantCardRemoval），
/// 最后点返回按钮并点击 Proceed 离开商店。本 handler 为纯随机兜底逻辑，未接入 LLM。
/// </summary>
public static class ShopHandler
{
    /// <summary>
    /// 异步执行一次完整的商店流程：最多尝试 50 次随机购买在售且金币充足的商品，
    /// 随后点击 NBackButton 收起背包、再点击 ProceedButton 离店。
    /// room 为当前商人房间，rng 用于随机挑选购买槽位；无返回值（Task）。
    /// </summary>
    public static async Task HandleAsync(NMerchantRoom room, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(room)) return;
        room.OpenInventory();
        await Task.Delay(500);

        int attempts = 0;
        while (attempts++ < 50 && GodotObject.IsInstanceValid(room))
        {
            var slots = room.Inventory.GetAllSlots()
                .Where(s => s is not NMerchantCardRemoval
                         && s.Entry.IsStocked
                         && s.Entry.EnoughGold)
                .ToList();
            if (slots.Count == 0) break;

            await slots[rng.Next(slots.Count)].Entry.OnTryPurchaseWrapper(
                room.Inventory.Inventory);
            await Task.Delay(300);
        }

        if (!GodotObject.IsInstanceValid(room)) return;
        AutoSlayHelpers.FindFirst<NBackButton>(room)?.ForceClick();
        await Task.Delay(300);
        if (GodotObject.IsInstanceValid(room))
            room.ProceedButton?.ForceClick();
    }
}
