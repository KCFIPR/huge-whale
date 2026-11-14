using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Sts2Adhesive.Llm;

public sealed class LlmConfig
{
    public string Lang { get; set; } = "zh";
    public string Seed { get; set; } = "";
    public string Character { get; set; } = "IRONCLAD";
    [JsonPropertyName("hp_multiplier")]
    public float HpMultiplier { get; set; } = 1.0f;
    [JsonPropertyName("brain_host")]
    public string BrainHost { get; set; } = "127.0.0.1";
    [JsonPropertyName("brain_port")]
    public int BrainPort { get; set; } = 8753;
    [JsonPropertyName("enable_debug_unlocks")]
    public bool EnableDebugUnlocks { get; set; }

    public static LlmConfig? Load()
    {
        var directory = Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
        if (directory == null) return null;
        var path = Path.Combine(directory, "llm_config.json");
        if (!File.Exists(path)) return null;

        try
        {
            var config = JsonSerializer.Deserialize<LlmConfig>(File.ReadAllText(path),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
            if (config != null)
                PromptStrings.Language = config.Lang?.ToLowerInvariant() == "en" ? PromptLang.En : PromptLang.Zh;
            return config;
        }
        catch (System.Exception ex)
        {
            MainFile.Logger.Info($"[AutoSlay] Failed to load mod config: {ex.Message}");
            return null;
        }
    }
}
