using Godot;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 选捆绑卡组界面（NChooseABundleSelectionScreen）自动处理 handler。由 AutoSlayNode 在该阶段委派调用。
/// 职责：若确认按钮已可用则点击确认（捆绑包已选中），否则在随机挑选的一个 NCardBundle 上点击其 Hitbox 进行选取。
/// 本 handler 为纯随机兜底逻辑，未接入 LLM。
/// </summary>
public static class ChooseABundleHandler
{
    /// <summary>
    /// 分步处理选捆绑包：确认按钮可用时点击确认并返回 1.0；否则随机点击一个 bundle 的 Hitbox 并返回 0.5（等待选中生效）。
    /// screen 无效返回 0，暂无 bundle 返回 0.5。返回值作为"冷却秒数"馈入 AutoSlayNode 的 _cooldown。rng 用于随机选择。
    /// </summary>
    public static double Handle(NChooseABundleSelectionScreen screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // If confirm is visible and enabled, click it (bundle already selected)
        var confirm = AutoSlayHelpers.FindFirst<NConfirmButton>(screen);
        if (confirm?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Confirming bundle selection");
            confirm.ForceClick();
            return 1.0;
        }

        // Select a random bundle
        var bundles = AutoSlayHelpers.FindAll<NCardBundle>(screen);
        if (bundles.Count == 0) return 0.5;

        var pick = bundles[rng.Next(bundles.Count)];
        MainFile.Logger.Info("[AutoSlay] Selecting card bundle");
        pick.Hitbox?.ForceClick();
        return 0.5;
    }
}
