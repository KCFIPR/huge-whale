using System.Collections.Generic;
using System.Linq;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Models;

namespace Sts2Adhesive.Handlers;

/// <summary>
/// 药水使用/目标判定的复用工具类（非独立游戏场景），供各 handler 调用。
/// 职责：根据 PotionModel 的 TargetType 解析出该药水应作用的目标 Creature，
/// 逻辑对齐官方 CombatRoomHandler.GetPotionTarget：敌方目标随机选一个可命中敌人，友方/自身目标选首个存活己方单位。
/// 本工具为确定性/随机兜底的目标解析，未接入 LLM。
/// </summary>
public static class PotionHelper
{
    /// <summary>
    /// 依据药水的 TargetType 解析其目标：AnyEnemy 走 RandomEnemy；AnyAlly/AnyPlayer/Self 取首个存活己方生物；
    /// 其余或战斗状态为空时返回 null。rng 为空时敌方目标退化为列表首个。
    /// </summary>
    public static Creature? GetTarget(PotionModel potion, ICombatState? combatState, System.Random? rng = null)
    {
        if (combatState == null) return null;
        return potion.TargetType switch
        {
            TargetType.AnyEnemy => RandomEnemy(combatState, rng),
            TargetType.AnyAlly or TargetType.AnyPlayer or TargetType.Self =>
                combatState.PlayerCreatures.FirstOrDefault(c => c.IsAlive),
            _ => null,
        };
    }

    /// <summary>从当前可命中的敌人中随机返回一个作为药水目标；无敌人时返回 null，rng 为空则取首个。</summary>
    private static Creature? RandomEnemy(ICombatState combatState, System.Random? rng)
    {
        var enemies = combatState.HittableEnemies.ToList();
        if (enemies.Count == 0) return null;
        return enemies[rng?.Next(enemies.Count) ?? 0];
    }
}
