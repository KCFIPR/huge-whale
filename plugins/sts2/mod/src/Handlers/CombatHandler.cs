using System.Collections.Generic;
using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Commands;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Runs;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 战斗阶段处理器。由 AutoSlayNode._Process 在检测到 CombatManager.IsInProgress 且处于玩家回合时委派调用，
/// 负责“出牌 / 嗑药 / 结束回合”等战斗内决策与执行。
/// 双角色说明：本类主要承担【无 LLM 的随机兜底】路径——UsePotionsIfNeeded 与 PlayOneCard 仅在 _llm == null 时被调用，
/// 用随机方式选卡、选目标并逐步执行（每次 _Process 只出一张牌，靠返回值做节流延时）。
/// 当启用 LLM 时，整回合方案由 AutoSlayNode 直接向 LLM 请求并经游戏命令协议执行，不再走这里的随机出牌逻辑；
/// 而 OnCombatEnded / OnNonPlayPhase 作为状态复位入口则在两种模式下都会被调用。
/// </summary>
public static class CombatHandler
{
    // 本场战斗的药水是否已消耗完（保证只在进入玩家回合时用一次）
    private static bool _potionsUsed;
    // 本回合内已尝试打出过的卡，避免对同一张牌反复尝试；无牌可打时清空并结束回合
    private static readonly HashSet<CardModel> _attemptedCards = new();

    /// <summary>
    /// 战斗结束时复位药水使用标记和已尝试出牌的记录。
    /// 由 AutoSlayNode 在检测到战斗不再进行时调用。
    /// </summary>
    public static void OnCombatEnded()
    {
        _potionsUsed = false;
        _attemptedCards.Clear();
    }

    /// <summary>
    /// 处于非玩家回合（敌方行动等）时清空“已尝试出牌”记录，
    /// 以便下一回合重新允许尝试手里的所有牌。
    /// </summary>
    public static void OnNonPlayPhase()
    {
        _attemptedCards.Clear();
    }

    /// <summary>
    /// 随机兜底路径：进入玩家回合后一次性把背包里的药水全部嗑掉（受 _potionsUsed 保护，只跑一轮）。
    /// 会校验战斗仍在进行且处于己方回合；需要单体的药水若无合法目标则跳过。目标选择委托 PotionHelper.GetTarget（用 rng 随机）。
    /// </summary>
    public static void UsePotionsIfNeeded(System.Random rng)
    {
        if (_potionsUsed) return;
        var cm = CombatManager.Instance;
        if (cm == null || !cm.IsInProgress || cm.DebugOnlyGetState().CurrentSide != CombatSide.Player) return;

        var runState = RunManager.Instance?.DebugOnlyGetState();
        var player = runState != null ? LocalContext.GetMe(runState) : null;
        if (player == null) return;

        var potions = player.Potions.ToList();
        if (potions.Count == 0) { _potionsUsed = true; return; }

        var combatState = player.Creature.CombatState;

        // 逐瓶处理：每瓶前重新确认仍是己方回合且战斗未结束（用药水可能改变回合状态）
        foreach (var potion in potions)
        {
            if (cm.DebugOnlyGetState().CurrentSide != CombatSide.Player || !cm.IsInProgress) break;

            Creature? target = PotionHelper.GetTarget(potion, combatState, rng);
            // 单体目标药水若找不到合法目标则跳过该瓶（群体/无目标药水 target 为 null 仍照常使用）
            if (target == null && potion.TargetType.IsSingleTarget())
            {
                MainFile.Logger.Info($"[AutoSlay] Skipping potion {potion.Id.Entry}: no valid target");
                continue;
            }

            MainFile.Logger.Info($"[AutoSlay] Using potion: {potion.Id.Entry}");
            potion.EnqueueManualUse(target);
        }
        _potionsUsed = true;
    }

    /// <summary>
    /// 随机兜底路径的核心出牌步骤：每次调用只处理一张牌（由 AutoSlayNode 每帧轮询反复驱动）。
    /// 从手牌中过滤出“未尝试过且 CanPlay”的卡随机选一张；若需选敌方目标则随机挑一个可被命中的敌人后 TryManualPlay。
    /// 返回值为下一帧前的节流延时（秒）：0.4=刚出一张牌，0.5=无牌可打已发送 EndTurn，0=无需继续（玩家不在行动/无法定位角色）。
    /// </summary>
    public static double PlayOneCard(CombatManager cm, System.Random rng)
    {
        var runState = RunManager.Instance?.DebugOnlyGetState();
        var player = runState != null ? LocalContext.GetMe(runState) : null;
        if (player == null) return 0;

        // 只挑没试过、且当前满足打出条件的卡；_attemptedCards 用于跳过本回合已判定打不出的卡
        var playable = PileType.Hand.GetPile(player).Cards
            .Where(c => !_attemptedCards.Contains(c) && c.CanPlay(out _, out _))
            .ToList();

        if (playable.Count == 0)
        {
            // 手牌全部打尽：清空尝试记录并结束本回合（canBackOut:false 表示不可反悔）
            if (cm.DebugOnlyGetState().CurrentSide == CombatSide.Player && cm.IsInProgress)
            {
                _attemptedCards.Clear();
                PlayerCmd.EndTurn(player, canBackOut: false);
                return 0.5;
            }
            return 0;
        }

        // 随机选一张可打出的牌并登记，避免下一帧重复尝试
        var card = playable[rng.Next(playable.Count)];
        _attemptedCards.Add(card);

        // 需要指定敌方目标的卡，从可被命中的敌人里随机挑一个
        Creature? target = null;
        if (card.TargetType == TargetType.AnyEnemy)
        {
            var enemies = card.CombatState?.HittableEnemies.ToList() ?? new List<Creature>();
            if (enemies.Count > 0) target = enemies[rng.Next(enemies.Count)];
        }

        card.TryManualPlay(target);
        return 0.4;
    }

}
