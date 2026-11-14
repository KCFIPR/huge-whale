namespace Sts2Adhesive;

/// <summary>
/// 历史占位类。曾经用 Harmony postfix 挂在 <c>NGame._Ready</c> 上来附加 <see cref="AutoSlayNode"/>，
/// 但游戏 v0.107.1 之后该 postfix 不再触发（NGame 把整个启动流程都塞进了 _EnterTree / GameStartup /
/// _Notification，_Ready 不再走被 patch 的托管路径）。因此改由 <c>MainFile.Initialize()</c> 直接挂载节点，
/// 这个补丁已被有意移除，此处仅保留空类作为记录。
/// </summary>
public static class AttachAutoSlayNodePatch
{
}
