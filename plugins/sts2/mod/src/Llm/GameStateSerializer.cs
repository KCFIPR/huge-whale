using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.MonsterMoves.Intents;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Runs;

namespace Sts2Adhesive.Llm;

/// <summary>
/// “游戏内对象 → 结构化 observation(JSON)” 的构造器：供进程外 Python 大脑（sts2_decision）渲染提示词使用。
/// 仅保留大脑路径所需的 <c>Build*Observation</c> 及其私有 helper；旧的进程内 LLM 文本序列化
/// （<c>Serialize*</c> 拼提示词）已随 LlmClient 一并移除。卡牌/遗物/药水的描述经
/// <see cref="SafeGetDescription"/>/<c>StripBBCode</c> 等清洗，保证不含游戏内部富文本标记。
/// </summary>
public static class GameStateSerializer
{
    internal static JsonObject BuildPlayerStatus(MegaCrit.Sts2.Core.Entities.Players.Player player)
    {
        var relics = new JsonArray();
        foreach (var relic in player.Relics) relics.Add(RelicDefinition(relic));
        var potions = new JsonArray();
        foreach (var potion in player.Potions.Where(potion => !potion.IsQueued)) potions.Add(potion.Id.Entry);
        return new JsonObject
        {
            ["hp"] = player.Creature.CurrentHp, ["max_hp"] = player.Creature.MaxHp,
            ["gold"] = player.Gold, ["deck"] = GroupCards(player.Deck.Cards), ["relics"] = relics, ["potions"] = potions,
        };
    }

    internal static JsonArray BuildRewardPool(Player player, RunState state, bool includeColorless)
    {
        var cards = player.Character.CardPool.GetUnlockedCards(state.UnlockState, CardMultiplayerConstraint.None);
        if (includeColorless)
            cards = cards.Concat(ModelDb.AllSharedCardPools.Where(pool => pool.IsColorless)
                .SelectMany(pool => pool.GetUnlockedCards(state.UnlockState, CardMultiplayerConstraint.None)));
        var pool = new JsonArray();
        foreach (var card in cards.Where(card => card.MultiplayerConstraint != CardMultiplayerConstraint.MultiplayerOnly
            && card.Rarity is CardRarity.Common or CardRarity.Uncommon or CardRarity.Rare)
            .DistinctBy(card => card.Id).OrderBy(card => card.Id.Entry, StringComparer.Ordinal))
            pool.Add(CardDefinition(card));
        return pool;
    }

    private static string P(string key) => PromptStrings.Get(key);

    /// <summary>
    /// 把卡牌奖励界面序列化成 <b>结构化 observation</b>（契约 observation.schema.json 的 card_reward 形状），
    /// 供进程外 Python 大脑（sts2_decision）渲染提示词。输出 JSON：每张候选卡是一个 option（带稳定 id 便于
    /// 记忆检索），末尾附一个“跳过”项。字段对齐大脑 prompt._render_card_reward 所读：index/name/id/type/rarity/cost.energy/description。
    /// </summary>
    public static JsonObject BuildCardRewardObservation(NCardRewardSelectionScreen screen, string? character)
    {
        var options = new JsonArray();
        var holders = AutoSlayHelpers.FindAll<NCardHolder>(screen);
        int idx = 1;
        for (int i = 0; i < holders.Count; i++, idx++)
        {
            try
            {
                var card = holders[i].CardModel;
                if (card == null)
                {
                    options.Add(new JsonObject
                    {
                        ["index"] = idx,
                        ["kind"] = "card",
                        ["id"] = $"unknown_{idx}",
                        ["name"] = P("UnknownCard"),
                    });
                    continue;
                }

                var cost = new JsonObject { ["x"] = card.EnergyCost.CostsX };
                if (!card.EnergyCost.CostsX) cost["energy"] = card.EnergyCost.Canonical;
                if (card.CanonicalStarCost > 0) cost["stars"] = card.CanonicalStarCost;

                options.Add(new JsonObject
                {
                    ["index"] = idx,
                    ["kind"] = "card",
                    ["id"] = card.Id.Entry,
                    ["name"] = CardName(card),
                    ["type"] = card.Type.ToString(),
                    ["rarity"] = card.Rarity.ToString(),
                    ["playable"] = true,
                    ["cost"] = cost,
                    ["description"] = SafeGetDescription(card),
                });
            }
            catch (System.Exception ex)
            {
                MainFile.Logger.Info($"[AutoSlay/Brain] card_reward option #{idx} 序列化失败: {ex.Message}");
                options.Add(new JsonObject { ["index"] = idx, ["kind"] = "card", ["id"] = $"err_{idx}", ["name"] = "?" });
            }
        }

        // 末尾“跳过”项：kind=proceed；大脑 choose_index 指向它 → 壳侧视为跳过（与旧文本路径一致）。
        options.Add(new JsonObject
        {
            ["index"] = idx,
            ["kind"] = "proceed",
            ["id"] = "skip",
            ["name"] = P("SkipCard"),
        });

        return new JsonObject
        {
            ["phase"] = "card_reward",
            ["character"] = character,
            ["options"] = options,
        };
    }

    /// <summary>
    /// 卡格/简单选牌界面（卡组升级/转化/附魔/移除，以及喝药后弹出的 NSimpleCardSelectScreen）的结构化观测。
    /// phase=card_select。序号严格对齐 CardGridHandler / SimpleCardSelectHandler.SetLlmChoice 的 1-based 口径
    /// （即 AutoSlayHelpers.FindAll&lt;NGridCardHolder&gt; 的原序位置），大脑回的 CHOOSE n 可直接被执行。
    /// 若界面标题里带数字（如“选择2张牌来移除。”），解析为 extras.select_count 供大脑提示需要选几张。
    /// </summary>
    public static JsonObject BuildCardSelectObservation(Node screen, string? character)
    {
        var options = new JsonArray();
        var holders = AutoSlayHelpers.FindAll<NGridCardHolder>(screen);
        int idx = 1;
        foreach (var h in holders)
        {
            try
            {
                var card = h.CardModel;
                if (card == null)
                {
                    options.Add(new JsonObject { ["index"] = idx, ["kind"] = "card", ["id"] = $"unknown_{idx}", ["name"] = P("UnknownCard") });
                    idx++;
                    continue;
                }
                var cost = new JsonObject { ["x"] = card.EnergyCost.CostsX };
                // 同手牌：用 GetResolved()（本回合实际结算费用），避免 Canonical 对动态费用牌返回 -1。
                if (!card.EnergyCost.CostsX) cost["energy"] = card.EnergyCost.GetResolved();
                options.Add(new JsonObject
                {
                    ["index"] = idx,
                    ["kind"] = "card",
                    ["id"] = card.Id.Entry,
                    ["name"] = CardName(card),
                    ["type"] = card.Type.ToString(),
                    ["cost"] = cost,
                    ["description"] = SafeGetDescription(card),
                });
            }
            catch (System.Exception ex)
            {
                MainFile.Logger.Info($"[AutoSlay/Brain] card_select 选项 #{idx} 序列化失败: {ex.Message}");
                options.Add(new JsonObject { ["index"] = idx, ["kind"] = "card", ["id"] = $"err_{idx}", ["name"] = "?" });
            }
            idx++;
        }

        var obs = new JsonObject
        {
            ["phase"] = "card_select",
            ["character"] = character,
            ["options"] = options,
        };
        // 从界面标题里抽取首个数字作为需选择张数（拿不到就不带 extras）。
        try
        {
            var label = ReadScreenLabel(screen) ?? "";
            foreach (var ch in label)
            {
                if (ch >= '0' && ch <= '9')
                {
                    obs["extras"] = new JsonObject { ["select_count"] = ch - '0' };
                    break;
                }
            }
        }
        catch { /* 标题解析失败无所谓，省略 extras */ }
        return obs;
    }

    /// <summary>
    /// 把战斗局面序列化成 <b>结构化 observation</b>（契约 combat 形状），供进程外大脑 sts2_decision 渲染提示词。
    /// 为保证"大脑回传的序号可直接执行"，三类集合严格对齐 <c>AutoSlayNode.ParseAndStartCombatPlan</c> 的解析口径：
    /// 手牌取 <c>PileType.Hand</c> 原序（index 从 1）、药水取 <c>Potions.Where(!IsQueued)</c>（P 序号从 1）、
    /// 敌人取 <c>Enemies.Where(IsAlive)</c> 并按存活顺序分配 A/B/C…（与 ParseEnemyTarget 一致）。
    /// 字段命名对齐大脑 prompt._render_combat / actions.validate 所读（player/hand/piles/enemies + cost/target/playable/slot/intents）。
    /// </summary>
    public static JsonObject BuildCombatObservation(CombatManager cm, string? character)
    {
        var runState = RunManager.Instance?.DebugOnlyGetState();
        var player = runState != null ? LocalContext.GetMe(runState) : null;
        if (player == null)
            return new JsonObject { ["phase"] = "combat", ["character"] = character };

        var creature = player.Creature;
        var pcs = player.PlayerCombatState;

        // 星能：仅当卡组里存在需要星能的牌时才下发（避免给无星能角色制造噪声）。
        var allCards = player.Deck?.Cards?.ToList();
        bool useStars = allCards?.Any(c => c.CanonicalStarCost >= 0) ?? false;

        var playerObj = new JsonObject
        {
            ["hp"] = creature.CurrentHp,
            ["max_hp"] = creature.MaxHp,
            ["block"] = creature.Block,
            ["energy"] = pcs?.Energy ?? 0,
            ["max_energy"] = player.MaxEnergy,
        };
        if (useStars) playerObj["stars"] = pcs?.Stars ?? 0;

        var relics = player.Relics?.ToList();
        if (relics != null && relics.Count > 0)
        {
            var rarr = new JsonArray();
            foreach (var r in relics)
                rarr.Add(RelicDefinition(r));
            playerObj["relics"] = rarr;
            var counters = new JsonArray();
            foreach (var r in relics.Where(r => r.ShowCounter || r.IsUsedUp))
                counters.Add(new JsonObject { ["id"] = r.Id.Entry, ["counter"] = r.DisplayAmount, ["used_up"] = r.IsUsedUp });
            playerObj["relic_state"] = counters;
        }

        playerObj["powers"] = PowersArray(creature.Powers.ToList());

        // 药水：严格用 ParseAndStartCombatPlan 的过滤（!IsQueued），P 序号 = 位置 + 1。
        var potions = player.Potions.Where(p => !p.IsQueued).ToList();
        if (potions.Count > 0)
        {
            var parr = new JsonArray();
            for (int i = 0; i < potions.Count; i++)
            {
                var p = potions[i];
                var desc = StripBBCode(p.DynamicDescription?.GetFormattedText() ?? "");
                // 暴露药水目标类型（与手牌的 "single_enemy" 约定一致）：
                // 只有敌方目标药水才需要模型给敌人槽位；自身/友方/无目标药水都不该带 "-> 槽位"，
                // 否则会把敌人误传给增益类药水，导致 EnqueueManualUse 收到类型非法目标而静默不生效。
                string? pTarget = p.TargetType switch
                {
                    TargetType.AnyEnemy => "single_enemy",
                    TargetType.AnyAlly or TargetType.AnyPlayer => "single_ally",
                    TargetType.Self => "self",
                    _ => null,
                };
                var pObj = new JsonObject
                {
                    ["index"] = i + 1,
                    ["id"] = p.Id.Entry,
                    ["name"] = p.Id.Entry,
                    ["description"] = desc,
                };
                if (pTarget != null) pObj["target"] = pTarget;
                parr.Add(pObj);
            }
            playerObj["potions"] = parr;
        }

        // 手牌：原序，index 从 1（与解析器 hand[n-1] 对齐）。
        var hand = PileType.Hand.GetPile(player).Cards.ToList();
        var handArr = new JsonArray();
        for (int i = 0; i < hand.Count; i++)
            handArr.Add(HandCardObject(hand[i], i + 1));

        // 牌堆（只给 id/name，供记忆与"抽/弃/耗"上下文）。
        var definitions = new JsonObject();
        var definitionKeys = new Dictionary<string, string>();
        var piles = new JsonObject
        {
            ["draw"] = PileReferences(PileType.Draw.GetPile(player).Cards, definitions, definitionKeys),
            ["discard"] = PileReferences(PileType.Discard.GetPile(player).Cards, definitions, definitionKeys),
            ["exhaust"] = PileReferences(PileType.Exhaust.GetPile(player).Cards, definitions, definitionKeys),
            ["deck"] = PileReferences(player.Deck?.Cards ?? Array.Empty<CardModel>(), definitions, definitionKeys),
        };

        // 敌人：存活顺序分配槽位字母 A/B/C…（与 ParseEnemyTarget 对齐）。
        var combatState = cm.DebugOnlyGetState();
        var enemies = combatState?.Enemies.Where(e => e.IsAlive).ToList() ?? new List<Creature>();
        var enemyArr = new JsonArray();
        char slot = 'A';
        foreach (var e in enemies)
        {
            enemyArr.Add(new JsonObject
            {
                ["slot"] = slot.ToString(),
                ["id"] = e.Monster?.Id.Entry ?? "unknown",
                ["name"] = Localized(() => e.Monster?.Title.GetFormattedText()) ?? e.Monster?.Id.Entry ?? "unknown",
                ["hp"] = e.CurrentHp,
                ["max_hp"] = e.MaxHp,
                ["block"] = e.Block,
                ["powers"] = PowersArray(e.Powers.ToList()),
                ["intents"] = IntentsArray(e),
            });
            slot++;
        }

        return new JsonObject
        {
            ["phase"] = "combat",
            ["character"] = character,
            ["extras"] = new JsonObject { ["floor"] = runState?.TotalFloor, ["turn"] = pcs?.TurnNumber },
            ["player"] = playerObj,
            ["hand"] = handArr,
            ["piles"] = piles,
            ["card_definitions"] = definitions,
            ["enemies"] = enemyArr,
        };
    }

    private static JsonArray PowersArray(List<PowerModel> powers)
    {
        var arr = new JsonArray();
        foreach (var p in powers.Where(power => power.IsVisible))
        {
            var power = new JsonObject
            {
                ["id"] = p.Id.Entry, ["name"] = Localized(() => p.Title.GetFormattedText()) ?? p.Id.Entry,
                ["stacks"] = p.DisplayAmount,
            };
            var description = Localized(() => p.HoverTips.OfType<MegaCrit.Sts2.Core.HoverTips.HoverTip>().FirstOrDefault().Description)
                ?? Localized(() => p.DumbHoverTip.Description);
            if (description != null) power["description"] = description;
            arr.Add(power);
        }
        return arr;
    }

    internal static JsonObject HandCardObject(CardModel card, int index)
    {
        var cost = new JsonObject { ["x"] = card.EnergyCost.CostsX };
        // 用 GetResolved()（本回合实际结算费用），而非 Canonical——后者对带动态/特殊费用的牌会返回 -1，
        // 会污染大脑的算术块与能量预算校验，导致超能耗出牌漏过去。
        if (!card.EnergyCost.CostsX) cost["energy"] = card.EnergyCost.GetResolved();
        try
        {
            var starCost = card.GetStarCostWithModifiers();
            if (starCost > 0) cost["stars"] = starCost;
        }
        catch { /* 取不到就不带 stars */ }

        bool playable;
        try { playable = card.CanPlay(out _, out _); }
        catch { playable = false; }

        var obj = new JsonObject
        {
            ["index"] = index,
            ["id"] = card.Id.Entry,
            ["name"] = CardName(card),
            ["type"] = card.Type.ToString(),
            ["rarity"] = card.Rarity.ToString(),
            ["cost"] = cost,
            ["playable"] = playable,
            ["description"] = SafeGetDescription(card),
        };
        if (card.TargetType == TargetType.AnyEnemy) obj["target"] = "single_enemy";
        return obj;
    }

    internal static JsonObject ChoiceCardObject(CardModel card, int index)
    {
        var cost = new JsonObject { ["x"] = card.EnergyCost.CostsX };
        if (!card.EnergyCost.CostsX) cost["energy"] = card.EnergyCost.Canonical;
        if (card.CanonicalStarCost > 0) cost["stars"] = card.CanonicalStarCost;
        return new JsonObject
        {
            ["index"] = index, ["kind"] = "card", ["id"] = card.Id.Entry,
            ["name"] = CardName(card), ["type"] = card.Type.ToString(), ["rarity"] = card.Rarity.ToString(),
            ["cost"] = cost, ["description"] = SafeGetDescription(card),
        };
    }

    private static JsonObject CardDefinition(CardModel card)
    {
        var data = ChoiceCardObject(card, 0);
        data.Remove("index");
        data.Remove("kind");
        data["upgrade"] = card.CurrentUpgradeLevel;
        var keywords = new JsonArray();
        foreach (var keyword in card.Keywords.OrderBy(keyword => keyword.ToString(), StringComparer.Ordinal))
            keywords.Add(keyword.ToString());
        data["keywords"] = keywords;
        return data;
    }

    private static JsonArray GroupCards(IEnumerable<CardModel> cards)
    {
        var arr = new JsonArray();
        foreach (var group in cards.Select(CardDefinition).GroupBy(card => card.ToJsonString()))
        {
            var card = group.First();
            card["count"] = group.Count();
            arr.Add(card);
        }
        return arr;
    }

    private static JsonArray PileReferences(IEnumerable<CardModel> cards, JsonObject definitions,
        Dictionary<string, string> definitionKeys)
    {
        var arr = new JsonArray();
        foreach (var card in GroupCards(cards.OrderBy(card => card.Id.Entry, StringComparer.Ordinal)
            .ThenBy(card => card.CurrentUpgradeLevel)).OfType<JsonObject>())
        {
            int count = card["count"]!.GetValue<int>();
            card.Remove("count");
            var signature = card.ToJsonString();
            if (!definitionKeys.TryGetValue(signature, out var key))
            {
                key = (definitions.Count + 1).ToString();
                definitionKeys.Add(signature, key);
                definitions[key] = card.DeepClone();
            }
            arr.Add(new JsonObject { ["ref"] = key, ["count"] = count });
        }
        return arr;
    }

    private static JsonObject RelicDefinition(RelicModel relic) => new()
    {
        ["id"] = relic.Id.Entry,
        ["name"] = Localized(() => relic.Title.GetFormattedText()) ?? relic.Id.Entry,
        ["description"] = Localized(() => relic.HoverTip.Description),
        ["stacks"] = relic.StackCount,
    };

    private static string? Localized(Func<string?> read)
    {
        try
        {
            var value = StripBBCode(read() ?? "");
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }
        catch (Exception) { return null; }
    }

    private static JsonArray IntentsArray(Creature enemy)
    {
        var arr = new JsonArray();
        var intents = enemy.Monster?.NextMove?.Intents;
        if (intents == null) return arr;
        foreach (var intent in intents)
        {
            var targets = enemy.CombatState?.PlayerCreatures ?? new List<Creature>();
            var data = new JsonObject { ["kind"] = intent.IntentType.ToString().ToLowerInvariant() };
            var title = Localized(() => intent.GetHoverTip(targets, enemy).Title);
            var description = Localized(() => intent.GetHoverTip(targets, enemy).Description);
            if (title != null) data["name"] = title;
            if (description != null) data["description"] = description;
            if (intent is AttackIntent attack)
            {
                int? dmg = null;
                try
                {
                    dmg = attack.GetTotalDamage(targets, enemy);
                    int single = attack.GetSingleDamage(targets, enemy);
                    data["damage_per_hit"] = single;
                    if (single > 0 && dmg % single == 0) data["hits"] = dmg / single;
                }
                catch { /* 取不到伤害就不带 value */ }
                data["kind"] = "attack";
                data["value"] = dmg;
            }
            arr.Add(data);
        }
        return arr;
    }

    /// <summary>从界面节点上尽力读取其标题/说明文本（读不到返回空串），供 card_select 观测抽取需选张数。</summary>
    public static string ReadScreenLabel(Node screen)
    {
        try
        {
            var label = screen.GetNodeOrNull<Godot.RichTextLabel>("%BottomLabel");
            if (label != null)
            {
                var raw = label.Text ?? "";
                var stripped = StripBBCode(raw);
                MainFile.Logger.Info($"[AutoSlay/DBG] ScreenLabel raw='{raw}' stripped='{stripped}'");
                return stripped;
            }
        }
        catch { /* ignore */ }
        return "";
    }

    internal static string CardName(CardModel card)
    {
        try
        {
            var name = card.TitleLocString.GetFormattedText();
            if (card.IsUpgraded)
                name += card.MaxUpgradeLevel > 1 ? $"+{card.CurrentUpgradeLevel}" : "+";
            return name;
        }
        catch (Exception ex)
        {
            MainFile.Logger.Info($"[AutoSlay/DBG] CardName failed for {card.Id.Entry}: {ex.Message}");
            return card.Id.Entry + (card.IsUpgraded ? "+" : "");
        }
    }

    private static string SafeGetDescription(CardModel card)
    {
        string raw;
        try { raw = card.GetDescriptionForPile(PileType.Hand) ?? ""; }
        catch
        {
            try { raw = card.Description?.GetFormattedText() ?? ""; }
            catch { return ""; }
        }
        return StripBBCode(raw);
    }

    private static string StripBBCode(string text)
    {
        if (string.IsNullOrEmpty(text)) return text;
        // Debug: log any [img] tags we're about to process
        // Replace energy icon images with text: consecutive icons → count + "energy"
        text = System.Text.RegularExpressions.Regex.Replace(text,
            @"(\[img\]res://images/packed/sprite_fonts/\w+_energy_icon\.png\[/img\])+",
            m => {
                int count = System.Text.RegularExpressions.Regex.Matches(m.Value, @"\[img\]").Count;
                return $"{count}{P("Energy")}";
            });
        // Replace star icon images with text: consecutive icons → count + "stars"
        text = System.Text.RegularExpressions.Regex.Replace(text,
            @"(\[img\]res://images/packed/sprite_fonts/star_icon\.png\[/img\])+",
            m => {
                int count = System.Text.RegularExpressions.Regex.Matches(m.Value, @"\[img\]").Count;
                return $"{count}{P("Stars")}";
            });
        // Remove remaining [img]...[/img] entirely
        text = System.Text.RegularExpressions.Regex.Replace(text, @"\[img\].*?\[/img\]", "");
        // Remove [tag] and [/tag] but keep inner text
        text = System.Text.RegularExpressions.Regex.Replace(text, @"\[/?[^\]]+\]", "");
        return text.Trim();
    }
}
