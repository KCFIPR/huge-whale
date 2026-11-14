using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Godot;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Helpers;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.Events.Custom.CrystalSphere;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Nodes.RestSite;
using MegaCrit.Sts2.Core.Nodes.Rewards;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Screens;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.GameOverScreen;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Nodes.Screens.TreasureRoomRelic;
using MegaCrit.Sts2.Core.Runs;
using Sts2Adhesive.Handlers;
using Sts2Adhesive.Llm;

namespace Sts2Adhesive;

public partial class AutoSlayNode
{
    private sealed record UiChoice(JsonObject Data, Func<bool> Available, Action Apply);
    private Action<string>? _applyDshChoice;
    private Task? _shopPurchase;
    private Node? _lastCardOffer;
    private RunState? _poolRun;
    private readonly Dictionary<bool, JsonArray> _rewardPools = new();

    private static bool Clickable(NClickableControl? button) =>
        button != null && GodotObject.IsInstanceValid(button) && button.IsVisibleInTree() && button.IsEnabled;

    private static UiChoice Button(NClickableControl button, string kind, string name) =>
        new(new JsonObject { ["kind"] = kind, ["id"] = button.Name.ToString(), ["name"] = name },
            () => Clickable(button), () => button.ForceClick());

    private static string NodeLabel(Node node, string fallback)
    {
        var labels = AutoSlayHelpers.FindAll<Label>(node)
            .Where(label => label.IsVisibleInTree() && !string.IsNullOrWhiteSpace(label.Text))
            .Select(label => label.Text);
        var text = string.Join(" / ", labels);
        return string.IsNullOrWhiteSpace(text) ? fallback : text;
    }

    private void RequestUiChoice(string phase, Node scope, IEnumerable<UiChoice> candidates, bool overlay = false,
        JsonObject? map = null)
    {
        var options = candidates.Where(option => option.Available()).ToList();
        _cooldown = 0.4;
        if (_brain?.IsReady != true || options.Count == 0) return;
        var state = RunManager.Instance?.DebugOnlyGetState();
        var player = state == null ? null : LocalContext.GetMe(state);
        var data = new JsonArray();
        for (int i = 0; i < options.Count; i++)
        {
            options[i].Data["index"] = i + 1;
            data.Add(options[i].Data);
        }
        var obs = new JsonObject
        {
            ["phase"] = phase, ["character"] = player?.Character.Id.Entry ?? _character,
            ["options"] = data,
            ["extras"] = new JsonObject { ["allow_skip"] = false, ["screen"] = scope.GetType().Name },
        };
        if (player != null)
            obs["player"] = GameStateSerializer.BuildPlayerStatus(player);
        if (state != null && player != null && phase is "card_reward" or "shop")
        {
            if (!ReferenceEquals(_poolRun, state))
            {
                _poolRun = state;
                _rewardPools.Clear();
            }
            bool includeColorless = phase == "shop";
            if (!_rewardPools.TryGetValue(includeColorless, out var pool))
            {
                pool = GameStateSerializer.BuildRewardPool(player, state, includeColorless);
                _rewardPools.Add(includeColorless, pool);
            }
            obs["card_pool"] = pool.DeepClone();
        }
        if (map != null) obs["extras"]!["map"] = map;
        if (state != null)
        {
            obs["extras"]!["floor"] = state.TotalFloor;
            obs["extras"]!["ascension"] = state.AscensionLevel;
        }
        if (phase == "card_select" && MegaCrit.Sts2.Core.Combat.CombatManager.Instance is { IsInProgress: true } combat)
            obs["extras"]!["selection_combat_status"] = GameStateSerializer.BuildCombatObservation(combat, CurrentCharacter());
        var brain = _brain;
        _pendingCancellation = new CancellationTokenSource();
        _pendingLlm = RequestChoiceAsync(brain, obs, _pendingCancellation.Token);
        _applyDshChoice = response =>
        {
            if (!GodotObject.IsInstanceValid(scope) || !scope.IsInsideTree()
                || !ReferenceEquals(state, RunManager.Instance?.DebugOnlyGetState())
                || (overlay && !ReferenceEquals(scope, NOverlayStack.Instance?.Peek()))
                || (scope is NMapScreen map && !map.IsOpen)) return;
            if (!int.TryParse(response, out int index) || index < 1 || index > options.Count) return;
            var choice = options[index - 1];
            if (!choice.Available()) return;
            choice.Apply();
            _cooldown = 0.8;
            if (phase == "card_reward")
            {
                bool picked = SafeStr(choice.Data["kind"]) == "card";
                var events = new JsonArray();
                foreach (var option in options.Where(option => SafeStr(option.Data["kind"]) == "card"))
                    events.Add(new JsonObject
                    {
                        ["kind"] = picked && option == choice ? "card_taken" : "card_skipped",
                        ["id"] = SafeStr(option.Data["id"]),
                    });
                if (events.Count > 0) brain.SendSensor(events);
            }
        };
    }

    private static async Task<DecisionReply?> RequestChoiceAsync(Brain.BrainClient brain, JsonObject obs, CancellationToken cancellation)
    {
        var action = await brain.RequestActionAsync(obs, brain.DecisionTimeoutMs, cancellation);
        if (SafeStr(action?["status"]) == "decision_failed")
            return new DecisionReply("", null, SafeStr(action?["meta"]?["failure"]));
        if (action?["choose_index"] is not JsonValue value || !value.TryGetValue<int>(out int index)
            || obs["options"] is not JsonArray options || index < 1 || index > options.Count) return null;
        return new DecisionReply(index.ToString(), ReadDecisionReason(action));
    }

    private void DriveMap(NMapScreen screen)
    {
        var points = AutoSlayHelpers.FindAll<NMapPoint>(screen).Where(Clickable).ToList();
        if (points.Count == 0) { _cooldown = 0.4; return; }
        var state = RunManager.Instance?.DebugOnlyGetState();
        RequestUiChoice("map", screen, points.Select(point =>
            new UiChoice(new JsonObject
            {
                ["kind"] = "room", ["name"] = point.Point.PointType.ToString(), ["id"] = MapId(point.Point.coord),
                ["row"] = point.Point.coord.row, ["column"] = point.Point.coord.col,
            }, () => Clickable(point), () => screen.OnMapPointSelectedLocally(point))),
            map: state == null ? null : BuildMap(state));
    }

    private static string MapId(MegaCrit.Sts2.Core.Map.MapCoord coord) => $"{coord.row},{coord.col}";

    private static JsonObject BuildMap(RunState state)
    {
        var map = state.Map;
        var allPoints = map.GetAllMapPoints().Append(map.StartingMapPoint).Append(map.BossMapPoint);
        if (map.SecondBossMapPoint is { } secondBoss) allPoints = allPoints.Append(secondBoss);
        var nodes = new JsonArray();
        foreach (var point in allPoints.DistinctBy(point => point.coord).OrderBy(point => point.coord.row).ThenBy(point => point.coord.col))
        {
            var next = new JsonArray();
            foreach (var child in point.Children.OrderBy(child => child.coord.row).ThenBy(child => child.coord.col))
                next.Add(MapId(child.coord));
            nodes.Add(new JsonObject
            {
                ["id"] = MapId(point.coord), ["kind"] = point.PointType.ToString(), ["next"] = next,
            });
        }
        return new JsonObject
        {
            ["act"] = state.CurrentActIndex + 1,
            ["current"] = state.CurrentMapCoord is { } coord ? MapId(coord) : MapId(map.StartingMapPoint.coord),
            ["nodes"] = nodes,
        };
    }

    private void DriveEvent(Node room)
    {
        var proceed = AutoSlayHelpers.FindFirst<NProceedButton>(room);
        if (Clickable(proceed)) { proceed!.ForceClick(); _cooldown = 0.8; return; }
        var options = AutoSlayHelpers.FindAll<NEventOptionButton>(room)
            .Where(button => Clickable(button) && !button.Option.IsLocked)
            .Select(button =>
            {
                var choice = Button(button, "event_option", button.Option.Title.GetFormattedText());
                choice.Data["description"] = button.Option.Description.GetFormattedText();
                return choice;
            }).ToList();
        if (options.Count > 0) RequestUiChoice("event", room, options);
        else
        {
            var dialogue = room.GetNodeOrNull<NButton>("%DialogueHitbox");
            if (Clickable(dialogue)) dialogue!.EmitSignal(NClickableControl.SignalName.Released, dialogue);
            _cooldown = 0.5;
        }
    }

    private void DriveRest(NRestSiteRoom room)
    {
        if (Clickable(room.ProceedButton)) { room.ProceedButton.ForceClick(); _cooldown = 0.8; return; }
        var options = AutoSlayHelpers.FindAll<NRestSiteButton>(room)
            .Where(button => Clickable(button) && button.Option.IsEnabled)
            .Select(button => Button(button, "rest_option", NodeLabel(button, button.Option.GetType().Name))).ToList();
        if (options.Count > 0) RequestUiChoice("rest", room, options);
    }

    private void DriveShop(NMerchantRoom room)
    {
        if (_shopPurchase is { IsCompleted: false }) return;
        if (_shopLeaving)
        {
            if (Clickable(room.ProceedButton)) room.ProceedButton.ForceClick();
            else AutoSlayHelpers.FindFirst<NBackButton>(room)?.ForceClick();
            _cooldown = 0.5;
            return;
        }
        if (!_shopInventoryOpened)
        {
            room.OpenInventory();
            _shopInventoryOpened = true;
            _cooldown = 0.5;
            return;
        }
        var inventory = room.Inventory?.Inventory;
        if (inventory == null) return;
        var items = room.Inventory!.GetAllSlots().Select(slot =>
        {
            var entry = slot.Entry;
            var data = new JsonObject
            {
                ["kind"] = "purchase", ["id"] = slot.Name.ToString(),
                ["name"] = NodeLabel(slot, entry.GetType().Name), ["price"] = entry.Cost,
            };
            var holder = AutoSlayHelpers.FindFirst<NCardHolder>(slot);
            if (holder?.CardModel != null) data["card"] = GameStateSerializer.ChoiceCardObject(holder.CardModel, 1);
            return new UiChoice(data, () => GodotObject.IsInstanceValid(slot) && entry.IsStocked && entry.EnoughGold,
                () => { _shopPurchase = entry.OnTryPurchaseWrapper(inventory); TaskHelper.RunSafely(_shopPurchase); });
        }).ToList();
        items.Add(new UiChoice(new JsonObject { ["kind"] = "proceed", ["name"] = "Leave shop" },
            () => true, () => _shopLeaving = true));
        RequestUiChoice("shop", room, items);
    }

    private static UiChoice CardChoice(NCardHolder holder, Action apply)
    {
        var card = holder.CardModel!;
        return new UiChoice(GameStateSerializer.ChoiceCardObject(card, 1),
            () => GodotObject.IsInstanceValid(holder) && holder.IsVisibleInTree() && holder.CardModel == card, apply);
    }

    private void DriveOverlay(Node screen)
    {
        _cooldown = 0.4;
        if (screen is NGameOverScreen) { _cooldown = DispatchOverlay(screen); return; }
        if (screen is NRewardsScreen)
        {
            var choices = AutoSlayHelpers.FindAll<NRewardButton>(screen).Where(Clickable)
                .Select(button => Button(button, "reward", NodeLabel(button, button.Reward?.GetType().Name ?? "Reward"))).ToList();
            var proceed = AutoSlayHelpers.FindFirst<NProceedButton>(screen);
            if (Clickable(proceed)) choices.Add(Button(proceed!, "proceed", "Leave rewards"));
            RequestUiChoice("rewards", screen, choices, overlay: true);
            return;
        }
        if (screen is NCardRewardSelectionScreen or NChooseACardSelectionScreen)
        {
            var choices = AutoSlayHelpers.FindAll<NCardHolder>(screen).Where(holder => holder.CardModel != null)
                .Select(holder => CardChoice(holder, () => holder.EmitSignal(NCardHolder.SignalName.Pressed, holder))).ToList();
            choices.AddRange(AutoSlayHelpers.FindAll<NCardRewardAlternativeButton>(screen).Where(Clickable)
                .Select(button => Button(button, "alternative", NodeLabel(button, button.Name.ToString()))));
            if (screen is NCardRewardSelectionScreen && _brain?.IsReady == true && _lastCardOffer != screen)
            {
                var offers = new JsonArray();
                foreach (var choice in choices.Where(choice => choice.Available() && SafeStr(choice.Data["kind"]) == "card"))
                    offers.Add(new JsonObject { ["kind"] = "card_offered", ["id"] = SafeStr(choice.Data["id"]) });
                if (offers.Count > 0)
                {
                    _lastCardOffer = screen;
                    _brain.SendSensor(offers);
                }
            }
            RequestUiChoice(screen is NCardRewardSelectionScreen ? "card_reward" : "card_select", screen, choices, overlay: true);
            return;
        }
        if (screen is NDeckUpgradeSelectScreen or NDeckTransformSelectScreen or NDeckEnchantSelectScreen
            or NDeckCardSelectScreen or NSimpleCardSelectScreen)
        {
            var preview = CardGridHandler.FindVisiblePreview(screen);
            if (preview != null)
            {
                var confirm = AutoSlayHelpers.FindFirst<NConfirmButton>(preview);
                if (Clickable(confirm)) confirm!.ForceClick();
                return;
            }
            var grid = AutoSlayHelpers.FindFirst<NCardGrid>(screen);
            if (grid == null) return;
            var choices = AutoSlayHelpers.FindAll<NGridCardHolder>(screen).Where(holder => holder.CardModel != null)
                .Select(holder => CardChoice(holder, () => grid.EmitSignal(NCardGrid.SignalName.HolderPressed, holder))).ToList();
            var done = screen.GetNodeOrNull<NConfirmButton>("%Confirm") ?? screen.GetNodeOrNull<NConfirmButton>("Confirm");
            if (Clickable(done)) choices.Add(Button(done!, "proceed", "Confirm current selection"));
            RequestUiChoice("card_select", screen, choices, overlay: true);
            return;
        }
        if (screen is NChooseABundleSelectionScreen)
        {
            var confirm = AutoSlayHelpers.FindFirst<NConfirmButton>(screen);
            if (Clickable(confirm)) { confirm!.ForceClick(); return; }
            RequestUiChoice("card_select", screen, AutoSlayHelpers.FindAll<NCardBundle>(screen)
                .Where(bundle => Clickable(bundle.Hitbox)).Select(bundle =>
                {
                    var choice = Button(bundle.Hitbox!, "bundle", NodeLabel(bundle, "Card bundle"));
                    var cards = new JsonArray();
                    foreach (var holder in AutoSlayHelpers.FindAll<NCardHolder>(bundle))
                        if (holder.CardModel != null) cards.Add(GameStateSerializer.ChoiceCardObject(holder.CardModel, cards.Count + 1));
                    choice.Data["cards"] = cards;
                    return choice;
                }), overlay: true);
            return;
        }
        if (screen is NChooseARelicSelection)
        {
            RequestUiChoice("relic", screen, AutoSlayHelpers.FindAll<NClickableControl>(screen)
                .Where(Clickable).Select(button => Button(button, "relic", NodeLabel(button, button.Name.ToString()))), overlay: true);
            return;
        }
        if (screen is NCrystalSphereScreen)
        {
            var proceed = screen.GetNodeOrNull<NProceedButton>("%ProceedButton");
            if (Clickable(proceed)) { proceed!.ForceClick(); return; }
            var cells = screen.GetNodeOrNull<Control>("%Cells");
            if (cells == null) return;
            RequestUiChoice("event", screen, AutoSlayHelpers.FindAll<NCrystalSphereCell>(cells).Select(cell =>
                new UiChoice(new JsonObject { ["kind"] = "hidden_cell", ["name"] = cell.Name.ToString() },
                    () => GodotObject.IsInstanceValid(cell) && cell.IsVisibleInTree() && cell.Entity.IsHidden,
                    () => cell.EmitSignal(NClickableControl.SignalName.Released, cell))), overlay: true);
            return;
        }
        LogOnce($"[AutoSlay] Unmapped overlay: {screen.GetType().Name}. Use manual controls.");
    }

    private void DriveTreasure(NTreasureRoom room)
    {
        var choices = AutoSlayHelpers.FindAll<NTreasureRoomRelicHolder>(room).Where(Clickable)
            .Select(button => Button(button, "relic", NodeLabel(button, button.Name.ToString()))).ToList();
        if (choices.Count > 0) RequestUiChoice("relic", room, choices);
        else
        {
            _cooldown = TreasureRoomHandler.Handle(room);
        }
    }
}
