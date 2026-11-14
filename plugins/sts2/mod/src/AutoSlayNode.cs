using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Combat.History.Entries;
using MegaCrit.Sts2.Core.Commands;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Entities.Merchant;
using MegaCrit.Sts2.Core.Helpers;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Nodes;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.Events.Custom.CrystalSphere;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Screens;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.GameOverScreen;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Nodes.Screens.Shops;
using MegaCrit.Sts2.Core.Nodes.RestSite;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.Saves;
using MegaCrit.Sts2.Core.Settings;
using MegaCrit.Sts2.Core.Timeline;
using MegaCrit.Sts2.Core.Unlocks;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.Rewards;
using Sts2Adhesive.Handlers;
using Sts2Adhesive.Llm;
using Sts2Adhesive.Brain;
using System.Text.Json.Nodes;

namespace Sts2Adhesive;

/// <summary>
/// Sts2Adhesive 自动化打牌的“总控状态机”。作为一个挂在 SceneTree 根上的常驻 Godot 节点，
/// 它在 <see cref="_Process"/> 里每帧轮询当前游戏处于哪个阶段（主菜单 / 地图 / 战斗 / 事件 /
/// 篝火 / 商店 / 各类 Overlay 界面），然后：
/// 把游戏内决策交给 dsh，在游戏线程应用有效动作。连接中断时等待重连。
/// 只有带 <c>--autoslay</c> 命令行参数时才会启用（见 <see cref="_Ready"/>）。
/// 每个分支处理完都会设置 <c>_cooldown</c>，避免同一帧/下一帧重复点击。
/// </summary>
public partial class AutoSlayNode : Node
{
    // ── 通用节流/日志状态 ──────────────────────────────────────────────
    private double _cooldown;          // 全局冷却秒数，>0 时不进入新的分支决策
    private double _combatCardDelay;   // 战斗中出牌/用道具后的节奏延时
    private double _combatHandWait;    // 翻到玩家侧后，等待抽牌/能量结算的累计秒数（见 combat 大脑分支）
    private double _combatHandStable;  // 手牌数"保持不变"已累计的秒数，用于判断发牌是否结束
    private int _combatPrevHand = -1;  // 上一帧的手牌张数（-1=未开始观测）
    private bool _combatHandSawGrow;   // 本轮抽牌是否已观测到手牌数增长到正数（单调守卫，防发牌空档期早抓）
    private const double CombatHandSettleMax = 4.0;  // 抽牌等待硬上限，超时即使没稳定也照发，避免死等（发牌动画有空档，放宽）
    private const double CombatHandStableSec = 1.1;  // 手牌数需连续保持不变的时长，超过即认为发牌结束（0.5 会在两张牌飞入间隙误判早抓）
    private double _logTimer;          // “Idle”日志的限流计时器
    private string? _lastLog;          // 上一条 LogOnce 文案，用于去重
    private bool _enableDebugUnlocks;
    private bool _ftueDisabled;        // 是否已关闭新手引导并解锁全内容
    private bool _hpBoosted;           // 本局是否已应用血量倍率
    private IDisposable? _cardSelectorScope; // 注册 ICardSelector 的作用域句柄（Dispose 时撤销）
    private AutoSlayCardSelector? _cardSelector; // 战斗中选卡（如武装升级）用的选择器

    // ── 大脑跨局记忆接线（Tier 0）───────────────────────────────────────
    private RunState? _lastBrainRun;
    private bool _brainRunResultSent;    // 本局 run_result 是否已上报，去重

    // ── 开局设置（可由 llm_config.json 覆盖）──────────────────────────
    private string _seed = "";                     // 固定种子，便于复现某局
    private string _character = "IRONCLAD";        // 自动选择的角色（RANDOM 时随机取一个）
    private float _hpMultiplier = 1.0f;            // 血量倍率（调试/难度调节用）

    // dsh protocol client and pending game actions.
    private BrainClient? _brain;
    private Task<DecisionReply?>? _pendingLlm;      // 正在等待回复的 LLM 请求
    private List<CombatAction>? _combatPlan; // 把 LLM 战斗回复解析成逐步执行的动作计划
    private int _combatPlanStep;             // 当前执行到计划的第几步
    private bool _combatTurnRequested; // prevent re-requesting same turn
    private bool _combatPlanEndTurn; // true if LLM explicitly said END_TURN after plays
    private HashSet<CardModel>? _combatPlanSnapshot; // 计划解析时刻冻结的手牌引用集，用于识别回合内新抽/加进来的牌
    private CombatState? _observedCombat;
    private string? _combatId;
    private bool _shopInventoryOpened;  // 是否已点开商店库存（LLM 需要看到货架才能决策）
    private bool _shopLeaving;          // 商店采购完毕、正在离开的状态标志

    private CancellationTokenSource? _pendingCancellation;

    private bool _autoEnabled;
    private RunState? _dialogueRun;
    private bool _askedThisRun;
    private sealed record DecisionReply(string Command, string? Reason, string? Failure = null);
        /// <summary>
    /// 节点就绪时的一次性初始化：先检查 <c>--autoslay</c> 命令行开关，没有就彻底关闭本帧循环；
    /// 有则加载 <see cref="LlmConfig"/>（有配置就走 LLM 决策，没有就走随机），
    /// 并注册 <see cref="AutoSlayCardSelector"/> 接管战斗中途的选卡界面（这类走 ICardSelector 而非 Overlay）。
    /// </summary>
    public override void _Ready()
    {
        bool active = CommandLineHelper.HasArg("autoslay");
        SetProcess(active);

        if (!active) return;

        var config = LlmConfig.Load() ?? new LlmConfig();
        _seed = config.Seed;
        _character = string.IsNullOrWhiteSpace(config.Character) ? "IRONCLAD" : config.Character.ToUpperInvariant();
        _hpMultiplier = config.HpMultiplier;



        _enableDebugUnlocks = config.EnableDebugUnlocks;
        BrainClient.LogSink = m => MainFile.Logger.Info(m);
        _brain = new BrainClient();
        _brain.Start(config.BrainHost, config.BrainPort, _character);
        _cardSelector = new AutoSlayCardSelector(() => _brain, CurrentCharacter, ShowDecisionReason, PauseForDecisionFailure);
        MainFile.Logger.Info("[AutoSlay] DSH at " + config.BrainHost + ":" + config.BrainPort);
    }

    private string CurrentCharacter() =>
        RunManager.Instance?.DebugOnlyGetState() is { } state
            ? LocalContext.GetMe(state)?.Character.Id.Entry ?? _character
            : _character;

    private void UpdateCardSelector()
    {
        // Use the native selection UI when automation is disabled.
        bool enabled = _autoEnabled && _brain?.IsReady == true;
        if (enabled && _cardSelectorScope == null && _cardSelector != null)
            _cardSelectorScope = CardSelectCmd.UseSelector(_cardSelector);
        else if (!enabled && _cardSelectorScope != null)
        {
            _cardSelector?.CancelPending();
            _cardSelectorScope.Dispose();
            _cardSelectorScope = null;
        }
    }

    /// <summary>节点移出场景树时撤销 <see cref="AutoSlayCardSelector"/> 的注册，避免残留全局钩子。</summary>
    public override void _ExitTree()
    {
        _cardSelector?.CancelPending();
        _cardSelectorScope?.Dispose();
        _cardSelectorScope = null;
        ClearPendingDecision();
        _brain?.Dispose();
        _brain = null;
    }

    /// <summary>
    /// 每帧驱动的主循环——整个 bot 的心跳。按优先级从上到下依次判断当前局面并只走一个分支：
    /// 等卡片选择器异步返回 → 递减各类计时器 → 一次性关闭新手引导/解锁内容/设种子/加血量 →
    /// 处理挂起的 LLM 回复（含 viewer 放行等待）→ 战斗中 Overlay → 执行战斗计划 → 战斗出牌 →
    /// 各类全屏 Overlay（奖励等）→ 地图 → 事件 → 宝箱 → 篝火 → 商店 → 战斗胜利 proceed → 主菜单自动开新局。
    /// 每个分支执行后都会 return 并设置 <c>_cooldown</c>，因此一帧只做一件事。
    /// </summary>
    public override void _Process(double delta)
    {
        _cooldown -= delta;
        _combatCardDelay -= delta;
        _logTimer -= delta;

        // Disable all FTUEs and unlock everything once SaveManager is available
        if (_enableDebugUnlocks && !_ftueDisabled && SaveManager.Instance != null)
        {
            SaveManager.Instance.SetFtuesEnabled(enabled: false);
            SaveManager.Instance.PrefsSave.FastMode = FastModeType.Fast;
            UnlockAll();
            _ftueDisabled = true;
            MainFile.Logger.Info("[AutoSlay] FTUEs disabled, fast mode enabled, all content unlocked.");
        }

        // Keep seed override set (NGame.Instance may not exist at _Ready time)
        if (NGame.Instance != null && !string.IsNullOrEmpty(_seed) && NGame.Instance.DebugSeedOverride != _seed)
        {
            NGame.Instance.DebugSeedOverride = _seed;
            MainFile.Logger.Info($"[AutoSlay] Seed override set to {_seed}");
        }

        // Apply HP multiplier once per run
        if (!_hpBoosted && _hpMultiplier != 1.0f)
        {
            var rs = RunManager.Instance?.DebugOnlyGetState();
            var p = rs != null ? LocalContext.GetMe(rs) : null;
            if (p?.Creature != null)
            {
                int newMax = (int)(p.Creature.MaxHp * _hpMultiplier);
                p.Creature.SetMaxHpInternal(newMax);
                p.Creature.SetCurrentHpInternal(newMax);
                MainFile.Logger.Info($"[AutoSlay] HP multiplied by {_hpMultiplier}: {newMax}");
                _hpBoosted = true;
            }
        }

        // Tier 0-2：大脑跨局记忆接线 —— seed 变化 = 新一局，上报 state_reset（清窗口 + 加载本角色记忆桶）
        var runState = RunManager.Instance?.DebugOnlyGetState();

        if (runState == null) _lastBrainRun = null;
        if (_brain?.IsReady == true && runState != null && !ReferenceEquals(runState, _lastBrainRun))
        {
            _lastBrainRun = runState;
            _brainRunResultSent = false;
            RunSummaryLogger.Reset();
            _brain.SetSession();
            _brain.SendStateReset(CurrentCharacter());
        }

        var mainMenu = GetNodeOrNull<Control>("/root/Game/RootSceneContainer/MainMenu");
        var currentRun = mainMenu?.IsVisibleInTree() == true ? null : runState;
        if (!ReferenceEquals(currentRun, _dialogueRun))
        {
            ClearPendingDecision();
            _dialogueRun = currentRun;
            _askedThisRun = false;
            _autoEnabled = false;
            _lastDecisionReason = null;
            _decisionFailure = null;
            if (currentRun == null) _hpBoosted = false;
        }

        UpdateCardSelector();
        UpdateDialogueHud();
        if (!_autoEnabled) return;
        var activeMap = NMapScreen.Instance;
        var blockingOverlay = NOverlayStack.Instance?.Peek();
        if (activeMap?.IsOpen == true && !activeMap.IsTraveling
            && (CombatManager.Instance?.IsInProgress == true
                || (blockingOverlay is Node && blockingOverlay is not NRewardsScreen)))
        {
            activeMap.Close();
            _cooldown = 0.4;
            return;
        }

        if (_cardSelector?.IsPendingLlm == true) return;

        if (_pendingLlm != null)
        {
            if (!_pendingLlm.IsCompleted) return;
            var response = _pendingLlm.IsCompletedSuccessfully ? _pendingLlm.Result : null;
            if (response?.Failure != null || string.IsNullOrEmpty(response?.Command))
            {
                if (_pendingLlm.IsFaulted)
                    MainFile.Logger.Info($"[AutoSlay] Request failed: {_pendingLlm.Exception?.GetBaseException().Message}");
                PauseForDecisionFailure(response?.Failure);
                return;
            }

            var apply = _applyDshChoice;
            _applyDshChoice = null;
            _pendingLlm = null;
            _pendingCancellation?.Dispose();
            _pendingCancellation = null;
            try
            {
                ShowDecisionReason(response.Reason);
                apply?.Invoke(response.Command);
            }
            catch (Exception ex)
            {
                MainFile.Logger.Info($"[AutoSlay] Error applying decision: {ex.Message}");
                ClearPendingDecision();
                _cooldown = 1.0;
            }
            return;
        }

        // ── Handle overlays that appear mid-combat (e.g. Headbutt card selection) ──
        if (NOverlayStack.Instance?.ScreenCount > 0 && CombatManager.Instance?.IsInProgress == true)
        {
            var overlay = NOverlayStack.Instance.Peek();
            var overlayNode = overlay as Node;
            if (overlayNode != null)
            {
                if (_cooldown <= 0) DriveOverlay(overlayNode);
                return;
            }
        }
        // ── Execute combat plan steps ────────────────────────────────────────
        if (_combatPlan != null)
        {
            var cm2 = CombatManager.Instance;
            if (cm2 == null || !cm2.IsInProgress || cm2.DebugOnlyGetState()?.CurrentSide != CombatSide.Player)
            {
                _combatPlan = null;
                _combatTurnRequested = false;
                _combatPlanSnapshot = null;
                ResetCombatSettle();
                return;
            }
            if (_combatCardDelay > 0 || !CombatActionsSettled(cm2)) return;

            ExecuteNextCombatStep();
            return;
        }

        // ── Combat (highest priority) ────────────────────────────────────────
        var cm = CombatManager.Instance;
        if (cm != null && cm.IsInProgress)
        {
            if (cm.DebugOnlyGetState()?.CurrentSide == CombatSide.Player)
            {
                if (_combatCardDelay > 0 || !CombatActionsSettled(cm)) return;

                // 外部大脑优先：combat 被接管时，发结构化观测 → 拿回 action → 翻译成既有 PLAY/POTION/END_TURN 文本，
                // 回复在游戏线程应用。
                if (_brain != null && _brain.IsReady)
                {
                    if (!_combatTurnRequested)
                    {
                        // 翻到玩家侧后，能量重置与"抽初始手牌"是分帧异步执行的：牌是一张一张飞进手牌的。
                        // 若在第一张落手时就抓观测，会抓到"半手牌"（常只有 1 张），导致大脑能打的牌不全、
                        // 每回合大量能量用不掉。故改为等手牌"发完"——手牌数非空且连续 CombatHandStableSec 秒不再变化
                        // （发牌动画结束），或累计等待超过 CombatHandSettleMax 秒（兜底，可能确实只有少量牌）再抓。
                        int hc = HandCardCount();
                        if (hc != _combatPrevHand)
                        {
                            if (hc > _combatPrevHand && hc > 0) _combatHandSawGrow = true; // 观测到发牌增长（单调守卫）
                            _combatPrevHand = hc;
                            _combatHandStable = 0.0;
                        }
                        else { _combatHandStable += delta; }
                        _combatHandWait += delta;

                        bool settled = hc > 0 && _combatHandSawGrow && _combatHandStable >= CombatHandStableSec;
                        if (!settled && _combatHandWait < CombatHandSettleMax)
                            return; // 还在发牌：本帧不发请求（不置 _combatTurnRequested），下一帧再看

                        var combatState = cm.DebugOnlyGetState();
                        if (!ReferenceEquals(_observedCombat, combatState))
                        {
                            _observedCombat = combatState;
                            _combatId = Guid.NewGuid().ToString("N");
                        }
                        var obs = GameStateSerializer.BuildCombatObservation(cm, CurrentCharacter());
                        if (obs["extras"] is not JsonObject extras) return;
                        var observedStatus = obs.ToJsonString();
                        extras["combat_id"] = _combatId;
                        extras["combat_actions"] = BuildCombatHistory(cm);
                        ResetCombatSettle();
                        var brain = _brain;
                        _pendingCancellation = new CancellationTokenSource();
                        var cancellation = _pendingCancellation.Token;
                        _pendingLlm = Task.Run(async () =>
                        {
                            JsonObject? act = null;
                            try { act = await brain.RequestActionAsync(obs, brain.CombatTimeoutMs, cancellation).ConfigureAwait(false); }
                            catch (Exception ex) { MainFile.Logger.Info($"[AutoSlay/Brain] combat 请求异常: {ex.Message}"); }

                            if (act != null)
                            {
                                if (SafeStr(act["status"]) == "decision_failed")
                                    return new DecisionReply("", null, SafeStr(act["meta"]?["failure"]));
                                var cmd = BrainCombatActionToText(act);
                                var src = SafeStr(act["meta"]?["source"]);
                                MainFile.Logger.Info($"[AutoSlay/Brain] combat → {OneLine(cmd)} (source={src})");
                                return new DecisionReply(cmd, ReadDecisionReason(act));
                            }

                            return null;
                        });

                        _applyDshChoice = response =>
                        {
                            if (ReferenceEquals(combatState, cm.DebugOnlyGetState()) && cm.IsInProgress
                                && CombatActionsSettled(cm)
                                && cm.DebugOnlyGetState()?.CurrentSide == CombatSide.Player
                                && NOverlayStack.Instance?.ScreenCount is not > 0
                                && GameStateSerializer.BuildCombatObservation(cm, CurrentCharacter()).ToJsonString() == observedStatus)
                                ParseAndStartCombatPlan(response);
                            else
                                _combatTurnRequested = false;
                        };
                        _combatTurnRequested = true;
                    }
                    return;
                }

                LogOnce("[AutoSlay] Waiting for DSH connection.");
            }
            else
            {
                CombatHandler.OnNonPlayPhase();
                _combatTurnRequested = false;
                ResetCombatSettle(); // 敌方回合：为下一次玩家回合重新武装手牌等待窗口
            }
            return;
        }
        CombatHandler.OnCombatEnded();
        _observedCombat = null;
        _combatId = null;
        _combatTurnRequested = false;
        ResetCombatSettle();

        if (_cooldown > 0) return;

        // ── Log state each tick ──────────────────────────────────────────────
        LogState();

        // ── Overlay screens ──────────────────────────────────────────────────
        var topOverlay = NOverlayStack.Instance?.Peek();
        var mapScreen = NMapScreen.Instance;

        // Proceed can open the map while the rewards screen stays underneath it.
        if (mapScreen?.IsOpen == true && (topOverlay == null || topOverlay is NRewardsScreen))
        {
            DriveMap(mapScreen);
            return;
        }

        if (topOverlay is Node topOverlayNode)
        {
            DriveOverlay(topOverlayNode);
            return;
        }

        var eventRoom = GetNodeOrNull<Node>("/root/Game/RootSceneContainer/Run/RoomContainer/EventRoom");
        if (eventRoom != null) { DriveEvent(eventRoom); return; }

        var treasureRoom = GetNodeOrNull<NTreasureRoom>("/root/Game/RootSceneContainer/Run/RoomContainer/TreasureRoom");
        if (treasureRoom != null) { DriveTreasure(treasureRoom); return; }
        TreasureRoomHandler.Reset();

        var restRoom = GetNodeOrNull<NRestSiteRoom>("/root/Game/RootSceneContainer/Run/RoomContainer/RestSiteRoom");
        if (restRoom != null) { DriveRest(restRoom); return; }

        var shopRoom = GetNodeOrNull<NMerchantRoom>("/root/Game/RootSceneContainer/Run/RoomContainer/MerchantRoom");
        if (shopRoom != null) { DriveShop(shopRoom); return; }
        _shopInventoryOpened = false;
        _shopLeaving = false;
        _shopPurchase = null;
        // ── Victory proceed ──────────────────────────────────────────────────
        var combatRoom = NCombatRoom.Instance;
        if (combatRoom != null)
        {
            var proceed = combatRoom.ProceedButton;
            if (proceed != null && proceed.IsEnabled)
            {
                LogOnce("Clicking combat room proceed");
                proceed.ForceClick();
                _cooldown = 1.0;
                return;
            }
        }

        // ── Nothing matched ──────────────────────────────────────────────────
        if (_logTimer <= 0)
        {
            var overlayCount = NOverlayStack.Instance?.ScreenCount ?? -1;
            var mapOpen = NMapScreen.Instance?.IsOpen ?? false;
            var cmInProgress = cm?.IsInProgress ?? false;
            MainFile.Logger.Info($"[AutoSlay] Idle: overlays={overlayCount} map={mapOpen} combat={cmInProgress}");
            _logTimer = 5.0;
        }
    }

    private void ClearPendingDecision()
    {
        _pendingCancellation?.Cancel();
        _pendingCancellation?.Dispose();
        _pendingCancellation = null;
        _pendingLlm = null;
        _applyDshChoice = null;
        _combatPlan = null;
        _combatPlanSnapshot = null;
        _combatTurnRequested = false;
        ResetCombatSettle();
    }

    private static string OneLine(string s)
    {
        var t = s.Replace("\r", " ").Replace("\n", " ⏎ ").Trim();
        return t.Length > 160 ? t.Substring(0, 157) + "…" : t;
    }

    private void ParseAndStartCombatPlan(string response)
    {
        var plan = new List<CombatAction>();
        var runState = RunManager.Instance?.DebugOnlyGetState();
        var player = runState != null ? LocalContext.GetMe(runState) : null;
        if (player == null) { _cooldown = 0.5; return; }

        var hand = PileType.Hand.GetPile(player).Cards.ToList();
        _combatPlanSnapshot = new HashSet<CardModel>(hand); // 冻结本回合决策时的手牌引用，供回合内"新抽/加牌"识别
        var potions = player.Potions.Where(p => !p.IsQueued).ToList();
        var combatState = CombatManager.Instance?.DebugOnlyGetState();
        var enemies = combatState?.Enemies.Where(e => e.IsAlive).ToList() ?? new List<Creature>();
        bool hasEndTurn = false;

        foreach (var line in response.Split('\n'))
        {
            var trimmed = line.Trim();
            if (trimmed.StartsWith("END_TURN", StringComparison.OrdinalIgnoreCase))
            {
                hasEndTurn = true;
                break;
            }

            if (trimmed.StartsWith("PLAY ", StringComparison.OrdinalIgnoreCase))
            {
                var parts = trimmed.Substring(5).Split("->", StringSplitOptions.TrimEntries);
                if (!int.TryParse(parts[0].Trim(), out int cardIdx)) continue;
                if (cardIdx < 1 || cardIdx > hand.Count) continue;

                var target = ParseEnemyTarget(parts, enemies);
                plan.Add(new CombatAction(hand[cardIdx - 1], null, target));
            }
            else if (trimmed.StartsWith("POTION ", StringComparison.OrdinalIgnoreCase))
            {
                var parts = trimmed.Substring(7).Split("->", StringSplitOptions.TrimEntries);
                var potionStr = parts[0].Trim().TrimStart('P', 'p');
                if (!int.TryParse(potionStr, out int potionIdx)) continue;
                if (potionIdx < 1 || potionIdx > potions.Count) continue;

                var potion = potions[potionIdx - 1];
                // 只有敌方目标药水才采纳模型给的敌人槽位；自身/友方/无目标药水忽略 "-> 目标"，
                // 交给 ExecuteNextCombatStep 用 PotionHelper.GetTarget 按 TargetType 解析，
                // 避免把敌人误传给增益类药水导致 EnqueueManualUse 收到非法目标而静默不生效。
                var pTarget = potion.TargetType == TargetType.AnyEnemy
                    ? ParseEnemyTarget(parts, enemies)
                    : null;
                plan.Add(new CombatAction(null, potion, pTarget));
            }
        }

        if (plan.Count == 0 && hasEndTurn)
        {
            MainFile.Logger.Info("[AutoSlay/LLM] LLM chose to end turn immediately");
            if (CombatManager.Instance?.DebugOnlyGetState()?.CurrentSide == CombatSide.Player)
            {
                PlayerCmd.EndTurn(player, canBackOut: false);
            }
            _combatCardDelay = 0.5;
            return;
        }

        if (plan.Count == 0)
        {
            MainFile.Logger.Info("[AutoSlay] No valid combat actions. Requesting a fresh observation.");
            _combatTurnRequested = false;
            _combatCardDelay = 0.5;
            return;
        }

        MainFile.Logger.Info($"[AutoSlay/LLM] Combat plan: {plan.Count} actions, endTurn={hasEndTurn}");
        _combatPlan = plan;
        _combatPlanEndTurn = hasEndTurn;
        _combatPlanStep = 0;
    }

    private static Creature? ParseEnemyTarget(string[] parts, List<Creature> enemies)
    {
        if (parts.Length <= 1) return null;
        var targetStr = parts[1].Trim().ToUpperInvariant();
        if (targetStr.Length == 1 && targetStr[0] >= 'A')
        {
            int enemyIdx = targetStr[0] - 'A';
            if (enemyIdx >= 0 && enemyIdx < enemies.Count)
                return enemies[enemyIdx];
        }
        return null;
    }

    /// <summary>
    /// 每次被调用时执行战斗计划的下一步（受 <c>_combatCardDelay</c> 节奏控制）。当前步可能是用道具或出牌，
    /// 执行前会重新校验目标是否仍有效（未被移除/仍可打）。计划走完时：若 LLM 明确要求 END_TURN 就结束回合，
    /// 否则清空请求标志并重新问一次 LLM 以反映抽牌后的新手牌（若有 Overlay 弹出则多等一会）。
    /// </summary>
    private void ExecuteNextCombatStep()
    {
        if (_combatPlan == null) return;

        var runState = RunManager.Instance?.DebugOnlyGetState();
        var player = runState != null ? LocalContext.GetMe(runState) : null;
        if (player == null) { _combatPlan = null; return; }

        if (_combatPlanStep >= _combatPlan.Count)
        {
            _combatPlan = null;

            // The action queue has settled. A changed hand invalidates the remaining plan,
            // even at zero energy, because generated or drawn cards can be free.
            bool wantEndTurn = _combatPlanEndTurn && !HasNewCombatCards(player);
            if (wantEndTurn)
            {
                // LLM explicitly said END_TURN — end the turn
                MainFile.Logger.Info("[AutoSlay/LLM] Combat plan complete, ending turn");

                if (CombatManager.Instance?.DebugOnlyGetState()?.CurrentSide == CombatSide.Player)
                    PlayerCmd.EndTurn(player, canBackOut: false);
                _combatCardDelay = 0.5;
            }
            else
            {
                // No END_TURN（或壳判定暂缓）— 重新观测更新后的手牌（抽牌特效等）
                // 有 Overlay 弹出时多等一会（如药水触发的选牌界面）
                _combatTurnRequested = false;
                ResetCombatSettle(); // 重评也走手牌等待门（抽牌特效可能分帧补牌）
                var overlayOpen = NOverlayStack.Instance?.ScreenCount > 0;
                _combatCardDelay = overlayOpen ? 2.0 : 0.5;
                MainFile.Logger.Info($"[AutoSlay/LLM] Combat plan complete, re-evaluating hand (overlay={overlayOpen})");
            }
            return;
        }

        if (HasNewCombatCards(player))
        {
            ClearPendingDecision();
            return;
        }

        var action = _combatPlan[_combatPlanStep];
        _combatPlanStep++;

        if (action.Potion != null)
        {
            // Use potion
            if (action.Potion.HasBeenRemovedFromState || action.Potion.IsQueued)
            {
                MainFile.Logger.Info($"[AutoSlay/LLM] Skipping potion {action.Potion.Id.Entry} (already used)");
                ClearPendingDecision();
                return;
            }
            // Use LLM-specified target only for enemy-targeting potions; otherwise resolve by TargetType
            // (self/ally → a player creature, no-target → null) so a wrong-typed target can never silently no-op.
            var combatStateForPotion = player?.Creature?.CombatState;
            if (action.Potion.TargetType == TargetType.AnyEnemy && action.Target?.IsAlive != true)
            {
                ClearPendingDecision();
                return;
            }
            var potionTarget = action.Potion.TargetType == TargetType.AnyEnemy
                ? action.Target
                : PotionHelper.GetTarget(action.Potion, combatStateForPotion);
            MainFile.Logger.Info($"[AutoSlay/LLM] Using potion {action.Potion.Id.Entry} (type={action.Potion.TargetType}){(potionTarget != null ? $" -> {potionTarget.Monster?.Id.Entry ?? "ally/self"}" : "")}");
            action.Potion.EnqueueManualUse(potionTarget);
            _combatCardDelay = 1.5; // potions may trigger card selection overlays
            return;
        }

        if (action.Card != null)
        {
            // Play card
            var hand = PileType.Hand.GetPile(player).Cards;
            if (!hand.Contains(action.Card) || !action.Card.CanPlay(out _, out _)
                || (action.Card.TargetType == TargetType.AnyEnemy && action.Target?.IsAlive != true))
            {
                MainFile.Logger.Info($"[AutoSlay/LLM] Skipping {action.Card.Id.Entry} (no longer playable)");
                ClearPendingDecision();
                return;
            }
            // For non-targeted cards (AOE, self-buff), don't pass a target
            var cardTarget = action.Card.TargetType == TargetType.AnyEnemy ? action.Target : null;
            MainFile.Logger.Info($"[AutoSlay/LLM] Playing {action.Card.Id.Entry} (type={action.Card.TargetType}){(cardTarget != null ? $" -> {cardTarget.Monster?.Id.Entry}" : "")}");
            if (!action.Card.TryManualPlay(cardTarget))
            {
                MainFile.Logger.Info($"[AutoSlay/LLM] TryManualPlay FAILED for {action.Card.Id.Entry}");
                ClearPendingDecision();
            }
            _combatCardDelay = 0.4;
        }
    }

    private static bool CombatActionsSettled(CombatManager combat) =>
        !combat.PlayerActionsDisabled && RunManager.Instance?.ActionQueueSet?.IsEmpty == true
        && RunManager.Instance?.ActionExecutor?.IsRunning != true;

    private bool HasNewCombatCards(MegaCrit.Sts2.Core.Entities.Players.Player player) =>
        _combatPlanSnapshot != null && PileType.Hand.GetPile(player).Cards.Any(card => !_combatPlanSnapshot.Contains(card));

    private static JsonArray BuildCombatHistory(CombatManager combat)
    {
        var actions = new JsonArray();
        foreach (var entry in combat.History.Entries)
        {
            var (op, id, target) = entry switch
            {
                CardPlayFinishedEntry played => ("play_card", played.CardPlay.Card.Id.Entry, played.CardPlay.Target),
                PotionUsedEntry used => ("use_potion", used.Potion.Id.Entry, used.Target),
                CardDrawnEntry drawn when !drawn.FromHandDraw => ("draw_card", drawn.Card.Id.Entry, null),
                CardGeneratedEntry generated => ("generate_card", generated.Card.Id.Entry, null),
                CardDiscardedEntry discarded => ("discard_card", discarded.Card.Id.Entry, null),
                _ => ((string?)null, (string?)null, (Creature?)null),
            };
            if (op == null) continue;
            var action = new JsonObject { ["op"] = op, ["id"] = id };
            if (target?.Monster != null) action["target"] = target.Monster.Id.Entry;
            actions.Add(action);
        }
        return actions;
    }
    /// <summary>当前本地玩家手牌堆的张数；拿不到角色/异常时返回 0。用于 combat 大脑分支的"等手牌结算"门。</summary>
    private static int HandCardCount()
    {
        var rs = RunManager.Instance?.DebugOnlyGetState();
        var me = rs != null ? LocalContext.GetMe(rs) : null;
        if (me == null) return 0;
        try { return PileType.Hand.GetPile(me).Cards.Count; }
        catch { return 0; }
    }

    /// <summary>复位 combat 抽牌结算跟踪（等待时长/稳定时长/上一帧手牌数/增长守卫），为下一次玩家回合重新武装等待窗口。</summary>
    private void ResetCombatSettle()
    {
        _combatHandWait = 0;
        _combatHandStable = 0;
        _combatPrevHand = -1;
        _combatHandSawGrow = false;
    }

    /// <summary>把大脑的 combat ACTION 帧翻译成既有的战斗文本（PLAY/POTION/END_TURN 多行），交回
    /// <see cref="ParseAndStartCombatPlan"/> 执行。序号/槽位与观测严格一致：
    /// play_card.card_index→PLAY、use_potion.potion_index→POTION、target_slot→"-&gt; 字母"、end_turn→END_TURN。
    /// 解析不出任何动作时退回到 <c>END_TURN</c>（安全默认，不新写执行路径）。</summary>
    private static string BrainCombatActionToText(JsonObject? action)
    {
        if (action == null) return "";

        var lines = new List<string>();
        if (action["actions"] is JsonArray arr)
        {
            foreach (var node in arr)
            {
                if (node is not JsonObject a) continue;
                var op = SafeStr(a["op"]);

                // 目标槽位：只接受单个 A-Z 字母，其余（含 null 读成的 "?"）视为无目标。
                var slot = SafeStr(a["target_slot"]);
                if (slot.Length != 1 || slot[0] < 'A' || slot[0] > 'Z') slot = "";
                else slot = slot.ToUpperInvariant();

                switch (op)
                {
                    case Contract.OpPlayCard:
                    {
                        int ci = IntOf(a["card_index"]);
                        if (ci > 0) lines.Add(slot.Length > 0 ? $"PLAY {ci} -> {slot}" : $"PLAY {ci}");
                        break;
                    }
                    case Contract.OpUsePotion:
                    {
                        int pi = IntOf(a["potion_index"]);
                        if (pi > 0) lines.Add(slot.Length > 0 ? $"POTION {pi} -> {slot}" : $"POTION {pi}");
                        break;
                    }
                    case Contract.OpEndTurn:
                        lines.Add("END_TURN");
                        break;
                }
            }
        }

        return string.Join("\n", lines);
    }

    /// <summary>安全地把 JsonNode 读成 int，失败/为空返回 0。</summary>
    private static int IntOf(JsonNode? node)
    {
        try { return node?.GetValue<int>() ?? 0; }
        catch { return 0; }
    }

    /// <summary>安全地把 JsonNode 读成字符串，失败/为空返回 "?"。</summary>
    private static string SafeStr(JsonNode? node)
    {
        try { return node?.GetValue<string>() ?? "?"; }
        catch { return "?"; }
    }

    private double DispatchOverlay(Node overlayNode)
    {
        if (overlayNode is NGameOverScreen gameOver)
        {
            RunSummaryLogger.TryLog();

            // Tier 0-1：把局末统计上报大脑 → 激活按卡/遗物的跨局胜率记忆（数据复用 RunSummaryLogger）
            if (_brain != null && _brain.IsReady && !_brainRunResultSent)
            {
                var f = RunSummaryLogger.LastFields;
                if (f != null)
                {
                    _brainRunResultSent = true;
                    var payload = new JsonObject
                    {
                        ["result"] = f.Value.result,
                        ["floor"] = f.Value.floor,
                        ["character"] = CurrentCharacter(),   // 与观测/state_reset 同主键，避免大小写分桶错位
                    };
                    if (!string.IsNullOrEmpty(f.Value.killedBy)) payload["killed_by"] = f.Value.killedBy!;
                    var deck = new JsonArray();
                    foreach (var d in f.Value.deck) deck.Add(d);
                    payload["final_deck_ids"] = deck;
                    var relics = new JsonArray();
                    foreach (var r in f.Value.relics) relics.Add(r);
                    payload["final_relic_ids"] = relics;
                    _brain.SendRunResult(payload);
                    MainFile.Logger.Info($"[AutoSlay/Brain] 上报 run_result (result={f.Value.result}, floor={f.Value.floor}, deck={f.Value.deck.Count}, relics={f.Value.relics.Count})");
                }
            }

            LogOnce("Handling game over screen");
            return GameOverHandler.Handle(gameOver);
        }
        return 0.5;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Logging
    // ─────────────────────────────────────────────────────────────────────────

    private void LogState()
    {
        var stack = NOverlayStack.Instance;
        var overlayCount = stack?.ScreenCount ?? 0;
        var parts = new List<string>();
        parts.Add($"overlays={overlayCount}");
        if (overlayCount > 0 && stack != null)
        {
            var field = typeof(NOverlayStack).GetField("_overlays",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
            if (field?.GetValue(stack) is System.Collections.IList overlays)
            {
                var names = new List<string>();
                foreach (var s in overlays)
                    names.Add(s?.GetType().Name ?? "null");
                parts.Add($"stack=[{string.Join(", ", names)}]");
            }
            else
            {
                var top = stack.Peek();
                parts.Add($"top={top?.GetType().Name ?? "null"}");
            }
        }
        var mapOpen = NMapScreen.Instance?.IsOpen ?? false;
        if (mapOpen) parts.Add("map=open");
        var cmActive = CombatManager.Instance?.IsInProgress ?? false;
        if (cmActive) parts.Add("combat=active");
        MainFile.Logger.Info($"[AutoSlay] Tick: {string.Join(" ", parts)}");
    }

    private void LogOnce(string msg)
    {
        if (msg == _lastLog) return;
        _lastLog = msg;
        MainFile.Logger.Info($"[AutoSlay] {msg}");
    }

    /// <summary>
    /// 一次性初始化：把所有纪元(epoch)解锁为已揭示，并把全部卡牌/遗物/道具/事件标记为“见过”，
    /// 让 bot 能在任意角色/内容下工作，不受进度墙限制。仅在 SaveManager 就绪后执行一次。
    /// </summary>
    private static void UnlockAll()
    {
        var progress = SaveManager.Instance.Progress;

        // Unlock all epochs (characters, content tiers)
        foreach (var epochId in EpochModel.AllEpochIds)
        {
            SaveManager.Instance.ObtainEpochOverride(epochId, EpochState.Revealed);
        }

        // Unlock all cards, relics, potions, events
        foreach (var card in ModelDb.AllCards)
            progress.MarkCardAsSeen(card.Id);
        foreach (var relic in ModelDb.AllRelics)
            progress.MarkRelicAsSeen(relic.Id);
        foreach (var potion in ModelDb.AllPotions)
            progress.MarkPotionAsSeen(potion.Id);
        foreach (var evt in ModelDb.AllEvents)
            progress.MarkEventAsSeen(evt.Id);

        SaveManager.Instance.SaveProgressFile();
    }

    /// <summary>一步战斗动作：出某张牌或使用某个道具（二者其一非空），可选地指定一个目标生物。</summary>
    private record CombatAction(CardModel? Card, PotionModel? Potion, Creature? Target);
}
