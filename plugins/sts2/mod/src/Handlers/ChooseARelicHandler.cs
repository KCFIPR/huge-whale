using Godot;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.Screens;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 选遗物界面（NChooseARelicSelection）自动处理 handler。由 AutoSlayNode 在该阶段委派调用。
/// 职责：在界面内所有可点击控件中随机挑一个点击，即随机选取一件遗物。
/// 本 handler 为纯随机兜底逻辑，未接入 LLM。
/// </summary>
public static class ChooseARelicHandler
{
    /// <summary>
    /// 随机点击一个可点击控件以选取遗物。screen 无效返回 0；尚无可点控件返回 0.5（稍后重试）；
    /// 成功点击返回 1.0。返回值作为"冷却秒数"馈入 AutoSlayNode 的 _cooldown。rng 用于随机选择。
    /// </summary>
    public static double Handle(NChooseARelicSelection screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;
        var clickables = AutoSlayHelpers.FindAll<NClickableControl>(screen);
        if (clickables.Count == 0) return 0.5;

        var pick = clickables[rng.Next(clickables.Count)];
        MainFile.Logger.Info("[AutoSlay] Selecting relic");
        pick.ForceClick();
        return 1.0;
    }
}
