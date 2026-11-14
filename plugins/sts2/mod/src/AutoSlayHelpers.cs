using System.Collections.Generic;
using Godot;

namespace Sts2Adhesive;

/// <summary>
/// Godot 节点树查找工具。给定一个起始 <see cref="Node"/>，递归地按类型 T 收集/命中子节点，
/// 供各阶段 Handler 与 <see cref="Llm.GameStateSerializer"/> 抓取按钮、卡持者(NCardHolder)、
/// 标签等 UI 节点。所有遍历都用 <c>GodotObject.IsInstanceValid</c> 跳过已被释放的节点，避免崩溃。
/// </summary>
public static class AutoSlayHelpers
{
    /// <summary>递归收集以 <paramref name="start"/> 为根的整棵子树中所有类型为 T 的节点。</summary>
    public static List<T> FindAll<T>(Node start) where T : Node
    {
        var result = new List<T>();
        FindAllRecursive(start, result);
        return result;
    }

    /// <summary>
    /// <see cref="FindAll{T}"/> 的递归实现：先校验节点有效，命中 T 就入队，再深度优先遍历所有子节点。
    /// </summary>
    private static void FindAllRecursive<T>(Node node, List<T> found) where T : Node
    {
        if (!GodotObject.IsInstanceValid(node)) return;
        if (node is T item) found.Add(item);
        foreach (var child in node.GetChildren())
            FindAllRecursive(child, found);
    }

    /// <summary>
    /// 深度优先查找，返回子树中第一个类型为 T 的节点（找不到返回 null）。用于只关心“有没有某个控件”的场景。
    /// </summary>
    public static T? FindFirst<T>(Node start) where T : Node
    {
        if (!GodotObject.IsInstanceValid(start)) return null;
        if (start is T result) return result;
        foreach (var child in start.GetChildren())
        {
            var found = FindFirst<T>(child);
            if (found != null) return found;
        }
        return null;
    }
}
