using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.CardSelection;
using MegaCrit.Sts2.Core.Entities.CardRewardAlternatives;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Localization;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.TestSupport;
using Sts2Adhesive.Brain;
using Sts2Adhesive.Llm;

namespace Sts2Adhesive;

public sealed class AutoSlayCardSelector(Func<BrainClient?> getBrain, Func<string> character,
    Action<string?> showReason, Action<string?> pause) : MegaCrit.Sts2.Core.TestSupport.ICardSelector
{
    public bool IsPendingLlm { get; private set; }
    public bool IsAwaitingManualSelection { get; private set; }
    private CancellationTokenSource? _pendingSelection;

    public void CancelPending() => _pendingSelection?.Cancel();

    public async Task<IEnumerable<CardModel>> GetSelectedCards(IEnumerable<CardModel> options, int minSelect, int maxSelect)
    {
        var cards = options.ToList();
        if (cards.Count == 0 || maxSelect == 0) return Array.Empty<CardModel>();
        int minimum = Math.Min(minSelect, cards.Count);
        int maximum = Math.Min(maxSelect, cards.Count);
        var run = RunManager.Instance?.DebugOnlyGetState();
        using var cancellation = new CancellationTokenSource();
        _pendingSelection = cancellation;
        IsPendingLlm = true;
        try
        {
            var observation = Observe(cards, "card_select", minimum, maximum);
            var brain = getBrain();
            var action = brain == null ? null : await brain.RequestActionAsync(observation, brain.DecisionTimeoutMs, cancellation.Token);
            var indices = action?["choose_indices"] is JsonArray selected
                ? selected.Select(Index).ToArray()
                : Index(action?["choose_index"]) is int single && single > 0 ? new[] { single } : Array.Empty<int>();
            if (action != null && action["status"]?.ToString() != "decision_failed"
                && indices.Length >= minimum && indices.Length <= maximum &&
                indices.Distinct().Count() == indices.Length &&
                indices.All(i => i > 0 && i <= cards.Count))
            {
                showReason(AutoSlayNode.ReadDecisionReason(action));
                return indices.Select(i => cards[i - 1]).ToArray();
            }
            if (run == null || !ReferenceEquals(run, RunManager.Instance?.DebugOnlyGetState())
                || NOverlayStack.Instance is not { } overlays)
                return Array.Empty<CardModel>();
            IsAwaitingManualSelection = true;
            if (!cancellation.IsCancellationRequested) pause(action?["meta"]?["failure"]?.ToString());
            var prefs = new CardSelectorPrefs(new LocString("gameplay_ui", "CHOOSE_CARD_HEADER"), minimum, maximum)
            {
                RequireManualConfirmation = true,
                Cancelable = minimum == 0,
            };
            var screen = NSimpleCardSelectScreen.Create(cards, prefs);
            overlays.Push(screen);
            return await screen.CardsSelected();
        }
        finally
        {
            _pendingSelection = null;
            IsPendingLlm = false;
            IsAwaitingManualSelection = false;
        }
    }

    // The game requires an immediate return here. DSH handles this request with its local
    // rule, within a bounded wait. Normal visible card rewards use the async model route.
    public CardRewardSelection GetSelectedCardReward(
        IReadOnlyList<CardCreationResult> options, IReadOnlyList<CardRewardAlternative> alternatives)
    {
        if (options.Count == 0) return default;
        var obs = Observe(options.Select(option => option.Card), "card_reward", 0, 1);
        obs["extras"]!["synchronous"] = true;
        if (obs["options"] is JsonArray choices)
        {
            for (int i = 0; i < alternatives.Count; i++)
                choices.Add(new JsonObject
                {
                    ["index"] = options.Count + i + 1, ["kind"] = "alternative",
                    ["name"] = alternatives[i].GetType().Name,
                });
        }
        var brain = getBrain();
        int index = brain == null ? 0 : Index(brain.RequestActionAsync(obs, 250).GetAwaiter().GetResult()?["choose_index"]);
        if (index > 0 && index <= options.Count)
            return new CardRewardSelection { card = options[index - 1].Card };
        if (index > options.Count && index <= options.Count + alternatives.Count)
            return new CardRewardSelection { alternative = alternatives[index - options.Count - 1] };
        return default;
    }

    private JsonObject Observe(IEnumerable<CardModel> cards, string phase, int minimum, int maximum)
    {
        var options = new JsonArray();
        foreach (var card in cards) options.Add(GameStateSerializer.ChoiceCardObject(card, options.Count + 1));
        var observation = new JsonObject
        {
            ["phase"] = phase, ["character"] = character(), ["options"] = options,
            ["extras"] = new JsonObject { ["min_select"] = minimum, ["max_select"] = maximum },
        };
        if (RunManager.Instance?.DebugOnlyGetState() is { } state && LocalContext.GetMe(state) is { } player)
        {
            observation["player"] = GameStateSerializer.BuildPlayerStatus(player);
            if (phase == "card_select" && MegaCrit.Sts2.Core.Combat.CombatManager.Instance is { IsInProgress: true } combat)
                observation["extras"]!["selection_combat_status"] = GameStateSerializer.BuildCombatObservation(combat, character());
        }
        return observation;
    }

    private static int Index(JsonNode? value) =>
        value is JsonValue number && number.TryGetValue<int>(out int index) ? index : 0;
}
