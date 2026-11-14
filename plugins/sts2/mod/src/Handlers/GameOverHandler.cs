using Godot;
using MegaCrit.Sts2.Core.Nodes.Screens.GameOverScreen;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 游戏结束界面处理器：当一局结束进入结算界面（<c>NGameOverScreen</c>）时由
/// AutoSlayNode 委派至此。负责把结算界面点过去——优先点击（续玩动画后才会出现的）
/// “返回主菜单”按钮，其次点击“继续”按钮，两者都不可点时说明结算动画仍在播放，
/// 返回较短冷却等待下一帧重试。属于确定性 UI 点击流程（无随机选择、也未接入 LLM）。
/// </summary>
public static class GameOverHandler
{
    /// <summary>
    /// 处理一次游戏结束界面：按“返回主菜单 &gt; 继续按钮 &gt; 等待动画”顺序尝试点击
    /// 当前可用的按钮，每帧只推进一步。
    /// </summary>
    /// <param name="screen">当前游戏结束界面节点。</param>
    /// <returns>馈入 AutoSlayNode 的 <c>_cooldown</c> 的等待秒数；无有效实例时返回 0。</returns>
    public static double Handle(NGameOverScreen screen)
    {
        if (!GodotObject.IsInstanceValid(screen)) return 0;

        // Try main menu button first (appears after continue animation)
        var mainMenuBtn = AutoSlayHelpers.FindFirst<NReturnToMainMenuButton>(screen);
        if (mainMenuBtn != null && mainMenuBtn.Visible && mainMenuBtn.IsEnabled)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking return to main menu");
            mainMenuBtn.ForceClick();
            return 2.0;
        }

        // Try continue button
        var continueBtn = AutoSlayHelpers.FindFirst<NGameOverContinueButton>(screen);
        if (continueBtn?.IsEnabled == true)
        {
            MainFile.Logger.Info("[AutoSlay] Clicking game over continue");
            continueBtn.ForceClick();
            return 2.0;
        }

        // Waiting for animation
        return 1.0;
    }
}
