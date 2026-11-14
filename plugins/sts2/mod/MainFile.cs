using Godot;
using HarmonyLib;
using MegaCrit.Sts2.Core.Modding;

namespace Sts2Adhesive;

// [ModInitializer] tells the STS2 mod loader to call Initialize() when loading this mod.
// The class must inherit from Godot's Node and be declared partial (Godot SDK requirement).
[ModInitializer(nameof(Initialize))]
public partial class MainFile : Node
{
    public const string ModId = "Sts2Adhesive";

    // The game's built-in logger — output appears in the game's log file and debug console.
    public static MegaCrit.Sts2.Core.Logging.Logger Logger { get; } =
        new(ModId, MegaCrit.Sts2.Core.Logging.LogType.Generic);

    public static void Initialize()
    {
        new Harmony(ModId).PatchAll();
        Logger.Info("Sts2Adhesive loaded.");

        // In game v0.107.1 NGame drives its entire lifecycle through _EnterTree /
        // GameStartup / _Notification, and NGame._Ready is no longer invoked through
        // the managed path Harmony patches. The old AttachAutoSlayNodePatch postfix on
        // NGame._Ready therefore never fires. Attach the bot directly here instead —
        // Initialize() is guaranteed to run during mod load. We defer the add_child onto
        // the persistent SceneTree root so the node is added once the tree is stable.
        // AutoSlayNode._Ready still self-gates on --autoslay, so this is a no-op when the
        // game is launched normally.
        AttachBot();
    }

    private static void AttachBot()
    {
        if (Engine.GetMainLoop() is not SceneTree tree || tree.Root == null)
        {
            Logger.Info("[AutoSlay] SceneTree not available at mod init — skipping attach.");
            return;
        }

        var node = new AutoSlayNode { Name = "AutoSlayNode" };
        tree.Root.CallDeferred(Node.MethodName.AddChild, node);
        Logger.Info("[AutoSlay] Queued AutoSlayNode attach on SceneTree root.");
    }
}
