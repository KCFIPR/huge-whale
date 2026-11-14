using System.Linq;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 地图选路处理器：当游戏处于大地图阶段（<c>NMapScreen</c>）时，由 AutoSlayNode 的
/// 状态机轮询委派至此，负责在当前房间的可选地图节点中挑一个并进入。
/// 属于纯随机兜底实现（本文件未接入 LLM 决策路径）：直接以 <c>rng</c>
/// 在所有已启用（IsEnabled）的 <c>NMapPoint</c> 中等概率随机选一个。
/// </summary>
public static class MapHandler
{
    /// <summary>
    /// 处理一次地图界面：收集所有可用地图点，随机选一个并通过
    /// <c>OnMapPointSelectedLocally</c> 触发进入。
    /// 返回值馈入 AutoSlayNode 的 <c>_cooldown</c>，表示下次轮询前需等待的秒数。
    /// </summary>
    /// <param name="mapScreen">当前打开的地图界面节点。</param>
    /// <param name="rng">随机数源，用于在多个可选节点间随机选择。</param>
    /// <returns>下一次轮询前的冷却秒数（固定 2.0，留出地图切换动画时间）。</returns>
    public static double Handle(NMapScreen mapScreen, System.Random rng)
    {
        // 仅保留可点击（已启用）的地图节点作为候选
        var points = AutoSlayHelpers.FindAll<NMapPoint>(mapScreen)
            .Where(p => p.IsEnabled)
            .ToList();

        MainFile.Logger.Info($"[AutoSlay] Map open, {points.Count} enabled point(s)");

        if (points.Count > 0)
        {
            // 在候选节点中等概率随机选一个并模拟本地点击
            var point = points[rng.Next(points.Count)];
            MainFile.Logger.Info($"[AutoSlay] Selecting map point at ({point.Point.coord.row},{point.Point.coord.col})");
            mapScreen.OnMapPointSelectedLocally(point);
        }

        return 2.0;
    }
}
