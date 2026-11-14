using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Runs;

namespace Sts2Adhesive.Llm;

/// <summary>
/// 局末统计落盘器：一局结束(胜/败)时抓取角色、楼层、HP、金币、最终卡组/遗物/药水、
/// 通关用时、致死来源等，写成结构化 JSON（与 LLM log 同名的 .json，多局则追加成数组），
/// 同时拼一份人类可读摘要放进 <see cref="LastRunStats"/>，供 GameOver 时的“复盘反思”提示词引用。
/// </summary>
public static class RunSummaryLogger
{
    private static bool _logged;               // 本局是否已记录，避免重复
    private static string? _lastRunStats;      // 最近一局的人类可读统计（注入反思提示词）

    /// <summary>High-level stats from the last completed run, for injection into reflection prompt.</summary>
    public static string? LastRunStats => _lastRunStats;

    /// <summary>最近一局的结构化字段，供大脑 run_result 上报使用（TryLog 内填充，可为空元组）。</summary>
    public static (string result, int floor, string? killedBy, string character,
                   List<string> deck, List<string> relics)? LastFields { get; private set; }

    /// <summary>新一局开始前复位“已记录”标记；故意保留 _lastRunStats 直到反思完成。</summary>
    public static void Reset()
    {
        _logged = false;
        LastFields = null;
    }

    /// <summary>
    /// 局末调用：从游戏内 RunManager/LocalContext 采集数据生成 <see cref="RunSummary"/>，
    /// 落盘 JSON 并刷新 <see cref="LastFields"/>。全程 try/catch，失败只记日志不影响流程。
    /// </summary>
    public static void TryLog()
    {
        if (_logged) return;
        _logged = true;

        try
        {
            var runState = RunManager.Instance?.DebugOnlyGetState();
            if (runState == null) return;

            var history = RunManager.Instance?.History;
            var player = LocalContext.GetMe(runState);

            bool win = runState.CurrentRoom?.IsVictoryRoom ?? false;
            if (history != null) win = history.Win;

            var summary = new RunSummary
            {
                Timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"),
                Model = "brain",
                Result = win ? "victory" : "defeat",
                Seed = runState.Rng?.StringSeed ?? "",
                AscensionLevel = runState.AscensionLevel,
                Floor = runState.TotalFloor,
                Character = player?.Character?.Id.Entry ?? "Unknown",
                Hp = player != null ? $"{player.Creature.CurrentHp}/{player.Creature.MaxHp}" : "?",
                Gold = player?.Gold ?? 0,
                Deck = player?.Deck?.Cards?.Select(c => c.Id.Entry).ToList() ?? new List<string>(),
                Relics = player?.Relics?.Select(r => r.Id.Entry).ToList() ?? new List<string>(),
                Potions = player?.Potions?.Where(p => !p.IsQueued).Select(p => p.Id.Entry).ToList() ?? new List<string>(),
            };

            if (history != null)
            {
                summary.RunTimeSeconds = history.RunTime;
                if (history.KilledByEncounter != MegaCrit.Sts2.Core.Models.ModelId.none)
                    summary.KilledBy = history.KilledByEncounter.Entry;
                else if (history.KilledByEvent != MegaCrit.Sts2.Core.Models.ModelId.none)
                    summary.KilledBy = history.KilledByEvent.Entry;
            }

            // 大脑模式下无进程内 LLM 日志可借用会话路径，直接落在程序集目录并按时间戳命名。
            LastFields = (summary.Result, summary.Floor, summary.KilledBy, summary.Character, summary.Deck, summary.Relics);
            var asmDir = Path.GetDirectoryName(
                System.Reflection.Assembly.GetExecutingAssembly().Location) ?? ".";
            string path = Path.Combine(asmDir, $"run_summary_{DateTime.Now:yyyyMMdd_HHmmss}.json");

            // Append to existing file if multiple runs in one session
            var runs = new List<RunSummary>();
            if (File.Exists(path))
            {
                try
                {
                    var existing = File.ReadAllText(path);
                    var parsed = JsonSerializer.Deserialize<List<RunSummary>>(existing);
                    if (parsed != null) runs = parsed;
                }
                catch { /* start fresh if corrupt */ }
            }
            runs.Add(summary);

            var json = JsonSerializer.Serialize(runs, new JsonSerializerOptions
            {
                WriteIndented = true,
                DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
            });
            File.WriteAllText(path, json);
            MainFile.Logger.Info($"[AutoSlay] Run summary saved to {path}");

            // Build human-readable stats for the reflection prompt
            var sb = new System.Text.StringBuilder();
            sb.AppendLine($"Result: {summary.Result} | Floor: {summary.Floor} | HP: {summary.Hp} | Gold: {summary.Gold}");
            sb.AppendLine($"Character: {summary.Character} | Ascension: {summary.AscensionLevel}");
            if (!string.IsNullOrEmpty(summary.KilledBy))
                sb.AppendLine($"Killed by: {summary.KilledBy}");
            sb.AppendLine($"Run time: {TimeSpan.FromSeconds(summary.RunTimeSeconds):mm\\:ss}");
            sb.AppendLine($"Final deck ({summary.Deck.Count}): {string.Join(", ", summary.Deck)}");
            sb.AppendLine($"Relics: {string.Join(", ", summary.Relics)}");
            if (summary.Potions.Count > 0)
                sb.AppendLine($"Unused potions: {string.Join(", ", summary.Potions)}");
            _lastRunStats = sb.ToString();

        }
        catch (Exception ex)
        {
            MainFile.Logger.Info($"[AutoSlay] Failed to save run summary: {ex.Message}");
        }
    }

    /// <summary>单局结构化统计的数据模型（JSON 序列化用，字段名以 snake_case 落盘）。</summary>
    private class RunSummary
    {
        [JsonPropertyName("timestamp")]
        public string Timestamp { get; set; } = "";

        [JsonPropertyName("model")]
        public string Model { get; set; } = "";

        [JsonPropertyName("result")]
        public string Result { get; set; } = "";

        [JsonPropertyName("seed")]
        public string Seed { get; set; } = "";

        [JsonPropertyName("character")]
        public string Character { get; set; } = "";

        [JsonPropertyName("ascension_level")]
        public int AscensionLevel { get; set; }

        [JsonPropertyName("floor")]
        public int Floor { get; set; }

        [JsonPropertyName("hp")]
        public string Hp { get; set; } = "";

        [JsonPropertyName("gold")]
        public int Gold { get; set; }

        [JsonPropertyName("run_time_seconds")]
        public float RunTimeSeconds { get; set; }

        [JsonPropertyName("killed_by")]
        public string? KilledBy { get; set; }

        [JsonPropertyName("deck")]
        public List<string> Deck { get; set; } = new();

        [JsonPropertyName("relics")]
        public List<string> Relics { get; set; } = new();

        [JsonPropertyName("potions")]
        public List<string> Potions { get; set; } = new();
    }
}
