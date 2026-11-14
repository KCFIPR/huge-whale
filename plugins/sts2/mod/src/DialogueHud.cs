using Godot;
using System.Text.Json.Nodes;

namespace Sts2Adhesive;

public partial class AutoSlayNode
{
    private CanvasLayer? _dialogueLayer;
    private HBoxContainer? _dialogueWindow;
    private RichTextLabel? _dialogueText;
    private Label? _connectionText;
    private Button? _takeoverButton;
    private Button? _manualButton;
    private string? _lastDecisionReason;
    private string? _decisionFailure;

    private static readonly Color Ink = new("#202734b8");
    private static readonly Color Gold = new("#b89556");
    private static readonly Color Paper = new("#f2dfb6");

    internal static string? ReadDecisionReason(JsonObject? action)
    {
        if (action?["meta"] is not JsonObject meta
            || (meta["source"] is JsonValue source && source.TryGetValue<string>(out var origin) && origin != "llm")
            || meta["reason"] is not JsonValue value
            || !value.TryGetValue<string>(out var reason) || string.IsNullOrWhiteSpace(reason)) return null;
        return reason.Trim();
    }

    private void ShowDecisionReason(string? reason)
    {
        if (_autoEnabled)
            _lastDecisionReason = reason;
    }

    private void SetTakeover(bool enabled)
    {
        if (_dialogueRun is not { IsGameOver: false }) return;
        _askedThisRun = true;
        _decisionFailure = null;
        _autoEnabled = enabled;
        if (!enabled) ClearPendingDecision();
        UpdateCardSelector();
        _cooldown = 0;
        UpdateDialogueHud();
    }

    private void PauseForDecisionFailure(string? failure)
    {
        SetTakeover(false);
        _decisionFailure = (failure == "timeout" ? "模型请求超时，已重试 3 次。" : "没有收到有效决策。")
            + (_cardSelector?.IsAwaitingManualSelection == true
                ? "请在选牌界面手动选择。"
                : "可手动操作，或点「继续接管」重新请求。");
        UpdateDialogueHud();
    }

    private void UpdateDialogueHud()
    {
        if (_dialogueRun is not { IsGameOver: false })
        {
            if (_dialogueLayer != null) _dialogueLayer.Hide();
            return;
        }

        EnsureDialogueHud();
        if (!_dialogueLayer!.Visible)
        {
            _dialogueLayer.Show();
            _dialogueWindow!.Modulate = new Color(1, 1, 1, 0);
            CreateTween().TweenProperty(_dialogueWindow, "modulate:a", 1.0f, 0.22);
        }

        bool connected = _brain?.IsReady == true;
        int retry = _brain?.DecisionRetry ?? 0;
        _connectionText!.Text = !connected ? "等待连接 dsh" : _autoEnabled
            ? retry > 0 ? $"超时重试 {retry}/3" : "接管中"
            : _askedThisRun ? "玩家操作" : "";
        var text = !_askedThisRun ? "是否让大肥鱼接管游戏" : _autoEnabled
            ? _lastDecisionReason ?? "思考中"
            : _decisionFailure ?? (_cardSelector?.IsAwaitingManualSelection == true
                ? "请在选牌界面手动选择。" : "当前由你操作。");
        if (_dialogueText!.Text != text)
        {
            _dialogueText.Text = text;
            _dialogueText.ScrollToLine(0);
            _dialogueText.TooltipText = _autoEnabled ? _lastDecisionReason ?? "" : "";
        }
        _takeoverButton!.Text = _autoEnabled ? "暂停接管" : _askedThisRun ? "继续接管" : "接管";
        _takeoverButton.Disabled = _cardSelector?.IsAwaitingManualSelection == true;
        _manualButton!.Visible = !_askedThisRun;
    }

    private void EnsureDialogueHud()
    {
        if (_dialogueLayer != null) return;
        _dialogueLayer = new CanvasLayer { Layer = 128, Visible = false };
        AddChild(_dialogueLayer);
        var root = new Control { MouseFilter = Control.MouseFilterEnum.Ignore };
        _dialogueLayer.AddChild(root);
        root.SetAnchorsAndOffsetsPreset(Control.LayoutPreset.FullRect);

        _dialogueWindow = new HBoxContainer { MouseFilter = Control.MouseFilterEnum.Ignore };
        _dialogueWindow.AddThemeConstantOverride("separation", 0);
        root.AddChild(_dialogueWindow);
        _dialogueWindow.SetAnchorsAndOffsetsPreset(Control.LayoutPreset.TopLeft);
        _dialogueWindow.OffsetLeft = 24;
        _dialogueWindow.OffsetTop = 176;
        _dialogueWindow.OffsetBottom = 176;

        var portrait = new TextureRect
        {
            Texture = LoadMascot(), ExpandMode = TextureRect.ExpandModeEnum.IgnoreSize,
            StretchMode = TextureRect.StretchModeEnum.KeepAspectCentered,
            CustomMinimumSize = new Vector2(154, 216), MouseFilter = Control.MouseFilterEnum.Stop,
            SizeFlagsVertical = Control.SizeFlags.ShrinkEnd,
            MouseDefaultCursorShape = Control.CursorShape.Move,
            TooltipText = "拖动大肥鱼移动对话框",
        };
        _dialogueWindow.AddChild(portrait);
        EnableDialogueDrag(root, _dialogueWindow, portrait);

        var tail = new Control { CustomMinimumSize = new Vector2(13, 32), MouseFilter = Control.MouseFilterEnum.Ignore,
            SizeFlagsVertical = Control.SizeFlags.ShrinkCenter };
        var tip = new Vector2(1, 16);
        var upper = new Vector2(13, 5);
        var lower = new Vector2(13, 27);
        tail.AddChild(new Polygon2D { Color = Ink,
            Polygon = new[] { tip, upper, lower } });
        tail.AddChild(new Line2D { DefaultColor = Gold, Width = 2, Antialiased = true,
            Points = new[] { upper, tip, lower } });
        _dialogueWindow.AddChild(tail);

        var bubble = new PanelContainer { CustomMinimumSize = new Vector2(420, 0),
            SizeFlagsVertical = Control.SizeFlags.ShrinkCenter, MouseFilter = Control.MouseFilterEnum.Ignore };
        var frame = Frame(Ink, Gold, 10, 2);
        frame.ShadowColor = new Color(0, 0, 0, 0.45f);
        frame.ShadowSize = 6;
        bubble.AddThemeStyleboxOverride("panel", frame);
        _dialogueWindow.AddChild(bubble);

        var column = new VBoxContainer { MouseFilter = Control.MouseFilterEnum.Ignore };
        column.AddThemeConstantOverride("separation", 7);
        bubble.AddChild(column);
        var heading = new HBoxContainer { MouseFilter = Control.MouseFilterEnum.Ignore };
        column.AddChild(heading);
        var name = TextLabel("大肥鱼", Paper, 22);
        name.SizeFlagsHorizontal = Control.SizeFlags.ExpandFill;
        heading.AddChild(name);
        _connectionText = TextLabel("", new Color("#a9bed1"), 17);
        heading.AddChild(_connectionText);

        // A wrapped Label can report zero minimum height inside a VBox. Reserve a
        // viewport for the text and let the body scroll independently of the buttons.
        _dialogueText = new RichTextLabel
        {
            CustomMinimumSize = new Vector2(0, 96),
            AutowrapMode = TextServer.AutowrapMode.WordSmart,
            FitContent = false,
            ScrollActive = true,
            SelectionEnabled = false,
            BbcodeEnabled = false,
            MouseFilter = Control.MouseFilterEnum.Pass,
        };
        _dialogueText.AddThemeColorOverride("default_color", new Color("#faf1de"));
        _dialogueText.AddThemeColorOverride("font_outline_color", new Color("#121722"));
        _dialogueText.AddThemeConstantOverride("outline_size", 3);
        _dialogueText.AddThemeFontSizeOverride("normal_font_size", 22);
        column.AddChild(_dialogueText);

        var buttons = new HBoxContainer { MouseFilter = Control.MouseFilterEnum.Ignore, Alignment = BoxContainer.AlignmentMode.End };
        buttons.AddThemeConstantOverride("separation", 8);
        column.AddChild(buttons);
        _manualButton = DialogueButton("我自己玩", new Color("#303747"), () => SetTakeover(false));
        buttons.AddChild(_manualButton);
        _takeoverButton = DialogueButton("接管", new Color("#504226"), () => SetTakeover(!_autoEnabled));
        buttons.AddChild(_takeoverButton);
    }

    private static void EnableDialogueDrag(Control root, Control window, Control portrait)
    {
        Vector2? grabOffset = null;
        void Place(Vector2 position)
        {
            var limit = (root.Size - window.Size).Max(Vector2.Zero);
            window.Position = position.Clamp(Vector2.Zero, limit);
        }

        portrait.GuiInput += input =>
        {
            switch (input)
            {
                case InputEventMouseButton { ButtonIndex: MouseButton.Left } button:
                    grabOffset = button.Pressed ? root.GetLocalMousePosition() - window.Position : null;
                    portrait.AcceptEvent();
                    break;
                case InputEventMouseMotion motion when grabOffset is { } offset:
                    if ((motion.ButtonMask & MouseButtonMask.Left) != 0)
                    {
                        Place(root.GetLocalMousePosition() - offset);
                        portrait.AcceptEvent();
                    }
                    else
                    {
                        grabOffset = null;
                    }
                    break;
            }
        };
        portrait.VisibilityChanged += () => { if (!portrait.IsVisibleInTree()) grabOffset = null; };
        root.Resized += () => Place(window.Position);
        window.Resized += () => Place(window.Position);
    }

    private static Texture2D? LoadMascot()
    {
        using var stream = typeof(AutoSlayNode).Assembly.GetManifestResourceStream("Sts2Adhesive.Dafeiyu");
        if (stream == null) return null;
        using var bytes = new MemoryStream();
        stream.CopyTo(bytes);
        using var image = new Image();
        return image.LoadPngFromBuffer(bytes.ToArray()) == Error.Ok ? ImageTexture.CreateFromImage(image) : null;
    }

    private static Label TextLabel(string text, Color color, int size)
    {
        var label = new Label { Text = text, MouseFilter = Control.MouseFilterEnum.Ignore };
        label.AddThemeColorOverride("font_color", color);
        label.AddThemeFontSizeOverride("font_size", size);
        return label;
    }

    private static Button DialogueButton(string text, Color fill, Action pressed)
    {
        var button = new Button { Text = text, CustomMinimumSize = new Vector2(110, 40) };
        button.AddThemeColorOverride("font_color", Paper);
        button.AddThemeFontSizeOverride("font_size", 18);
        button.AddThemeStyleboxOverride("normal", Frame(fill, Gold, 5, 1));
        button.AddThemeStyleboxOverride("hover", Frame(fill.Lightened(0.18f), Paper, 5, 1));
        button.AddThemeStyleboxOverride("pressed", Frame(fill.Darkened(0.18f), Gold, 5, 1));
        button.Pressed += pressed;
        return button;
    }

    private static StyleBoxFlat Frame(Color fill, Color border, int radius, int width) => new()
    {
        BgColor = fill, BorderColor = border,
        BorderWidthTop = width, BorderWidthBottom = width, BorderWidthLeft = width, BorderWidthRight = width,
        CornerRadiusTopLeft = radius, CornerRadiusTopRight = radius,
        CornerRadiusBottomLeft = radius, CornerRadiusBottomRight = radius,
        ContentMarginLeft = 13, ContentMarginRight = 13, ContentMarginTop = 9, ContentMarginBottom = 9,
    };
}
