using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Events.Custom.CrystalSphere;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 水晶球事件专属选择界面（NCrystalSphereScreen）自动处理 handler。由 AutoSlayNode 在该阶段委派调用。
/// 职责：在网格中随机翻开仍隐藏的格子（点击 %Cells 下的 NCrystalSphereCell），翻完或 Proceed 可用后点击继续。
/// 若顶层弹出其他覆盖层则让位给主循环处理。本 handler 为纯随机兜底逻辑，未接入 LLM。
/// </summary>
public static class CrystalSphereHandler
{
    /// <summary>
    /// 处理水晶球界面一帧：顶层是别的覆盖层或 screen 无效时返回 0（交回主循环）；
    /// Proceed 可用则点击并在地图已开时强制移除本屏、返回 1.0；否则随机 EmitSignal 翻开一个隐藏格、返回 0.5。
    /// 返回值作为"冷却秒数"馈入 AutoSlayNode 的 _cooldown。rng 用于随机选格。
    /// </summary>
    public static double Handle(NCrystalSphereScreen screen, System.Random rng)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // If a child overlay appeared on top, let the main loop handle it
        var topOverlay = NOverlayStack.Instance?.Peek();
        if (topOverlay != null && topOverlay != (IOverlayScreen)screen)
            return 0;

        // Try proceed button
        var proceed = screen.GetNodeOrNull<NProceedButton>("%ProceedButton");
        if (proceed?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking Crystal Sphere proceed");
            proceed.ForceClick();

            // If map opened but screen lingers, force remove it (like original)
            if (NMapScreen.Instance?.IsOpen == true)
                NOverlayStack.Instance?.Remove(screen);

            return 1.0;
        }

        // Click a random hidden cell
        var cells = screen.GetNodeOrNull<Control>("%Cells");
        if (cells == null) return 0.5;

        var clickable = AutoSlayHelpers.FindAll<NCrystalSphereCell>(cells)
            .Where(c => c.Visible && c.Entity.IsHidden)
            .ToList();

        if (clickable.Count == 0)
        {
            MainFile.Logger.Info("[AutoSlay] No more hidden cells, waiting for proceed/rewards");
            return 0.5;
        }

        var pick = clickable[rng.Next(clickable.Count)];
        MainFile.Logger.Info($"[AutoSlay] Clicking crystal sphere cell, {clickable.Count} clickable remaining");
        pick.EmitSignal(NClickableControl.SignalName.Released, pick);
        return 0.5;
    }
}
