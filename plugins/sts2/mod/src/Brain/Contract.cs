namespace Sts2Adhesive.Brain;

/// <summary>
/// C# 侧的边界契约常量，与 <c>sts2_decision/contract/PROTOCOL.md</c>（及 protocol.py）一一对应。
/// 协议版本 = 1。任何一侧改协议必须先改 PROTOCOL.md 并升 <see cref="ProtocolVersion"/>，
/// 否则对端在 hello 握手时会因版本不符而降级/拒绝。
/// 这里只放“字符串常量”，编解码在 <see cref="BrainClient"/> 用 System.Text.Json 完成。
/// </summary>
public static class Contract
{
    /// <summary>帧 schema 版本；与 PROTOCOL.md §2 的 v 字段、protocol.py 的 PROTOCOL_VERSION 对齐。</summary>
    public const int ProtocolVersion = 1;

    // ── 消息类型（PROTOCOL.md §3 / protocol.py）───────────────────────────
    public const string MsgHello = "hello";             // 壳→脑 握手
    public const string MsgHelloAck = "hello_ack";      // 脑→壳 握手确认
    public const string MsgHeartbeat = "heartbeat";     // 双向 活性检测
    public const string MsgStateReset = "state_reset";  // 壳→脑 新一局开始
    public const string MsgObservation = "observation"; // 壳→脑 感知快照
    public const string MsgAction = "action";           // 脑→壳 决策结果
    public const string MsgSensor = "sensor";           // 壳→脑 客观事实流
    public const string MsgRunResult = "run_result";    // 壳→脑 局末统计
    public const string MsgConfig = "config";           // 脑→壳 运行期下发
    public const string MsgHold = "hold";               // 脑→壳 背压

    // ── 阶段（observation.phase / action.phase）───────────────────────────
    public const string PhaseCombat = "combat";
    public const string PhaseMap = "map";
    public const string PhaseEvent = "event";
    public const string PhaseRewards = "rewards";
    public const string PhaseCardReward = "card_reward";
    public const string PhaseRelic = "relic";
    public const string PhaseRest = "rest";
    public const string PhaseShop = "shop";
    public const string PhaseGameOver = "game_over";
    public const string PhaseMenu = "menu";
    public const string PhaseCardSelect = "card_select";

    // ── 原子动作 op 白名单（action.actions[].op，PROTOCOL.md §7）───────────
    public const string OpPlayCard = "play_card";
    public const string OpUsePotion = "use_potion";
    public const string OpEndTurn = "end_turn";
    public const string OpChooseOption = "choose_option";
    public const string OpTakeReward = "take_reward";
    public const string OpPickCardReward = "pick_card_reward";
    public const string OpPickRelic = "pick_relic";
    public const string OpBuyItem = "buy_item";
    public const string OpLeaveShop = "leave_shop";
    public const string OpProceed = "proceed";

    // ── 决策来源 meta.source（供 A/B 与近亲繁殖监控）───────────────────────
    public const string SourceLlm = "llm";
    public const string SourceFallback = "fallback";
    public const string SourceReflex = "reflex";
    public const string SourceHuman = "human";

    // ── 传感器事件 kind（sensor.events[].kind）─────────────────────────────
    public const string SensorCardPlayableUnplayed = "card_playable_unplayed";
    public const string SensorCardStuck = "card_stuck";
    public const string SensorCardOffered = "card_offered";
    public const string SensorCardTaken = "card_taken";
    public const string SensorCardSkipped = "card_skipped";
    public const string SensorRelicObtained = "relic_obtained";
    public const string SensorEventChoiceResult = "event_choice_result";
    public const string SensorEncounterResult = "encounter_result";
    public const string SensorShopPurchase = "shop_purchase";
}
