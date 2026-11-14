using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Sts2Adhesive.Brain;

/// <summary>
/// 进程外 Python 大脑（sts2_decision）的 TCP 客户端。
/// 传输：localhost TCP + JSON Lines（一行一个 UTF-8 JSON 帧，'\n' 分隔），大脑为 server、本类为 client。
/// 语义见 <c>sts2_decision/contract/PROTOCOL.md</c>；常量见 <see cref="Contract"/>。
///
/// 设计要点（与契约 §4 对齐）：
///   • 非阻塞启动：<see cref="Start"/> 立刻返回，连接/重连/心跳在后台线程维护。
///   • 自动重连：断线后指数退避重连；重连成功重发 hello，收到 hello_ack 才置 <see cref="IsReady"/>。
///   • 单请求在途：<see cref="RequestActionAsync"/> 同一时刻只挂起一个观测，天然背压。
///   • 永不抛给调用方：任何网络/解析异常内部消化，返回 null，让上层走本地兜底。
///   • 只读回匹配 reply_to 的 action，丢弃陈旧/错配回复。
///
/// 本类目前是“连接层”，尚未接入 AutoSlayNode 的决策循环（那是后续 use_external_brain 开关的接线工作），
/// 因此对现有游戏行为零影响。
/// </summary>
public sealed class BrainClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly object _gate = new();
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly SemaphoreSlim _requestLock = new(1, 1);

    private string _host = "127.0.0.1";
    private int _port = 8753;

    private TcpClient? _client;
    private NetworkStream? _stream;
    private CancellationTokenSource? _cts;
    private Thread? _runner;
    private Thread? _reader;

    private long _seqCounter;               // Interlocked 递增
    private string _session = "";           // 一局一个标识；上层可经 SetSession 覆盖
    private string _character = "";

    // 在途请求：仅一个。收到 reply_to==_pendingSeq 的 action 时完成对应 TCS。
    private long _pendingSeq = -1;
    private TaskCompletionSource<JsonObject?>? _pendingTcs;
    private volatile int _decisionRetry;

    // 大脑经 config 帧周期下发的记忆快照，供反射（card_select）路径离线兜底读取。
    private volatile JsonObject? _lastConfig;
    private volatile bool _ready;           // 收到 hello_ack
    private volatile bool _connected;       // socket 已连

    public bool IsConnected => _connected;
    public bool IsReady => _ready;
    public int DecisionRetry => _decisionRetry;
    public string Session => _session;
    public int DecisionTimeoutMs { get; private set; } = 27000;
    public int CombatTimeoutMs { get; private set; } = 35000;

    /// <summary>最近一次 config 帧里的 memory_snapshot（若无则 null）。反射路径用。</summary>
    public JsonObject? MemorySnapshot
    {
        get
        {
            var cfg = _lastConfig;
            if (cfg != null && cfg.TryGetPropertyValue("memory_snapshot", out var node) && node is JsonObject mo)
                return mo;
            return null;
        }
    }

    /// <summary>
    /// 启动后台连接维护（连接 + 握手 + 心跳 + 重连）。幂等：重复调用只生效一次。
    /// 立即返回，不阻塞调用线程。
    /// </summary>
    public void Start(string host, int port, string character = "")
    {
        lock (_gate)
        {
            if (_runner != null) return; // 已在运行
            _host = string.IsNullOrWhiteSpace(host) ? "127.0.0.1" : host;
            _port = port > 0 ? port : 8753;
            _character = character ?? "";
            _session = MakeSession();
            _cts = new CancellationTokenSource();
            _runner = new Thread(() => RunnerLoop(_cts.Token))
            {
                IsBackground = true,
                Name = "Sts2Adhesive.Brain.Runner",
            };
            _runner.Start();
        }
        Log($"[Brain] client starting → {_host}:{_port}");
    }

    /// <summary>新一局开始时可刷新 session 标识（与 state_reset 一起用）。返回新 session。</summary>
    public string SetSession(string? session = null)
    {
        _session = string.IsNullOrWhiteSpace(session) ? MakeSession() : session!;
        return _session;
    }

    /// <summary>壳→脑：state_reset（新一局）。fire-and-forget。</summary>
    public void SendStateReset(string? character = null, int? runIndex = null)
    {
        var frame = NewEnvelope(Contract.MsgStateReset);
        if (!string.IsNullOrWhiteSpace(character)) frame["character"] = character;
        if (runIndex.HasValue) frame["run_index"] = runIndex.Value;
        _ = TryWriteAsync(frame.ToJsonString(JsonOpts));
    }

    /// <summary>壳→脑：sensor 客观事实流。payload 形如 { events: [ {kind, id, ...}, ... ] }。</summary>
    public void SendSensor(JsonArray events)
    {
        var frame = NewEnvelope(Contract.MsgSensor);
        frame["events"] = events;
        _ = TryWriteAsync(frame.ToJsonString(JsonOpts));
    }

    /// <summary>壳→脑：run_result 局末统计。</summary>
    public void SendRunResult(JsonObject payload)
    {
        var frame = NewEnvelope(Contract.MsgRunResult);
        foreach (var kv in payload) frame[kv.Key] = kv.Value?.DeepClone();
        _ = TryWriteAsync(frame.ToJsonString(JsonOpts));
    }

    /// <summary>
    /// 壳→脑：发送一个 observation，等待大脑回 action（reply_to == 本次 seq）。
    /// 单请求在途；超时/未就绪/断线 → 返回 null（上层据此走本地兜底）。
    /// </summary>
    /// <param name="observation">观测体（至少含 phase；本方法会注入 v/type/session/seq）。</param>
    /// <param name="timeoutMs">等待上限，包含排队时间。</param>
    /// <param name="cancellationToken">自动决策停用时取消等待。</param>
    public async Task<JsonObject?> RequestActionAsync(JsonObject observation, int timeoutMs, CancellationToken cancellationToken = default)
    {
        if (!_ready || !_connected) return null;

        long started = Environment.TickCount64;
        bool acquired = false;
        long seq = -1;
        string? requestSession = null;
        JsonObject? reply = null;
        try
        {
            acquired = await _requestLock.WaitAsync(timeoutMs, cancellationToken).ConfigureAwait(false);
            if (!acquired) return null;
            if (!_ready || !_connected) return null; // 双重检查：拿锁后连接可能已断

            var frame = NewEnvelope(Contract.MsgObservation);
            foreach (var kv in observation) frame[kv.Key] = kv.Value?.DeepClone();
            seq = frame["seq"]!.GetValue<int>();
            requestSession = frame["session"]!.GetValue<string>();

            var tcs = new TaskCompletionSource<JsonObject?>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (_gate)
            {
                _pendingSeq = seq;
                _pendingTcs = tcs;
            }

            if (!await TryWriteAsync(frame.ToJsonString(JsonOpts), cancellationToken).ConfigureAwait(false)) return null;

            int remaining = (int)Math.Max(0, timeoutMs - (Environment.TickCount64 - started));
            reply = await tcs.Task.WaitAsync(TimeSpan.FromMilliseconds(remaining), cancellationToken).ConfigureAwait(false);
            return reply;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (seq >= 0)
            {
                ClearPending(seq);
                if (reply == null && _connected)
                {
                    var cancel = NewEnvelope("cancel_decision", withSeq: false);
                    cancel["session"] = requestSession;
                    cancel["reply_to"] = seq;
                    _ = TryWriteAsync(cancel.ToJsonString(JsonOpts));
                }
            }
            if (acquired) _requestLock.Release();
        }
    }

    // ── 内部：连接维护循环 ────────────────────────────────────────────────
    private void RunnerLoop(CancellationToken token)
    {
        int backoffMs = 500;
        while (!token.IsCancellationRequested)
        {
            try
            {
                ConnectAndHandshake(token);
                backoffMs = 500; // 连接成功后重置退避

                // 连接保持期：心跳 ~1s。真正的读取在 _reader 线程；本循环负责心跳与探活。
                while (_connected && !token.IsCancellationRequested)
                {
                    Thread.Sleep(1000);
                    if (!_connected) break;
                    var hb = NewEnvelope(Contract.MsgHeartbeat, withSeq: false);
                    _ = TryWriteAsync(hb.ToJsonString(JsonOpts));
                }
            }
            catch
            {
                // 连接失败/异常：下方统一退避重连
            }
            finally
            {
                TeardownSocket();
                _ready = false;
                _connected = false;
                FailPending();
            }

            if (token.IsCancellationRequested) break;
            Thread.Sleep(backoffMs);
            backoffMs = Math.Min(backoffMs * 2, 5000); // 指数退避封顶 5s
        }
    }

    private void ConnectAndHandshake(CancellationToken token)
    {
        var client = new TcpClient { NoDelay = true };
        var connectTask = client.ConnectAsync(_host, _port);
        if (!connectTask.Wait(1500) || !client.Connected)
        {
            client.Dispose();
            throw new SocketException(); // 触发退避重连
        }

        _client = client;
        _stream = client.GetStream();
        _connected = true;

        // 启动读线程
        _reader = new Thread(() => ReaderLoop(token))
        {
            IsBackground = true,
            Name = "Sts2Adhesive.Brain.Reader",
        };
        _reader.Start();

        // hello 握手
        var hello = NewEnvelope(Contract.MsgHello, withSeq: false);
        hello["protocol_version"] = Contract.ProtocolVersion;
        if (!string.IsNullOrWhiteSpace(_character)) hello["character"] = _character;
        var caps = new JsonObject { ["platform"] = "windows", ["mod"] = "Sts2Adhesive" };
        hello["capabilities"] = caps;
        _ = TryWriteAsync(hello.ToJsonString(JsonOpts));
        // 就绪标志由 ReaderLoop 收到 hello_ack 后置位；此处短暂等待。
        for (int i = 0; i < 40 && !_ready && _connected; i++) Thread.Sleep(50);
    }

    private void ReaderLoop(CancellationToken token)
    {
        var stream = _stream;
        if (stream == null) return;
        var buf = new byte[4096];
        var line = new StringBuilder();
        try
        {
            while (!token.IsCancellationRequested && _connected)
            {
                int n;
                try { n = stream.Read(buf, 0, buf.Length); }
                catch { break; } // 读异常视为断线
                if (n <= 0) break;

                for (int i = 0; i < n; i++)
                {
                    char c = (char)buf[i];
                    if (c == '\n')
                    {
                        HandleLine(line.ToString());
                        line.Clear();
                    }
                    else if (c != '\r')
                    {
                        line.Append(c);
                    }
                }
            }
        }
        catch
        {
            // 防御：任何解析越界都不该让读线程崩溃逃逸出去
        }
        finally
        {
            _connected = false;
            FailPending();
        }
    }

    private void HandleLine(string raw)
    {
        raw = raw.Trim();
        if (raw.Length == 0) return;
        JsonObject? msg;
        try { msg = JsonNode.Parse(raw)?.AsObject(); }
        catch { return; } // 忽略坏帧（未识别字段/坏行一律丢弃，向前兼容）
        if (msg == null) return;

        var type = msg["type"]?.GetValue<string>() ?? "";
        switch (type)
        {
            case Contract.MsgHelloAck:
                var capabilities = msg["capabilities"] as JsonObject;
                DecisionTimeoutMs = ShellTimeout(capabilities?["decision_wait_ms"], capabilities?["decision_timeout_ms"], 27000);
                CombatTimeoutMs = ShellTimeout(capabilities?["combat_wait_ms"], capabilities?["combat_timeout_ms"], 35000);
                _ready = true;
                Log("[Brain] hello_ack — 大脑就绪");
                break;

            case Contract.MsgAction:
                MatchAction(msg);
                break;

            case Contract.MsgConfig:
                _lastConfig = msg.DeepClone().AsObject();
                break;

            case Contract.MsgHold:
                if (msg["status"]?.ToString() == "retry_wait"
                    && msg["reply_to"] is JsonValue reply && reply.TryGetValue<long>(out long seq)
                    && msg["retry"] is JsonValue retry && retry.TryGetValue<int>(out int attempt))
                {
                    lock (_gate)
                    {
                        if (_pendingSeq == seq) _decisionRetry = attempt;
                    }
                }
                break;

            default:
                // 未知类型：忽略（契约要求未识别字段/帧向前兼容）
                break;
        }
    }

    private void MatchAction(JsonObject action)
    {
        long replyTo;
        try { replyTo = action["reply_to"]?.GetValue<long>() ?? -1; }
        catch { return; }

        TaskCompletionSource<JsonObject?>? tcs;
        long seq;
        lock (_gate)
        {
            seq = _pendingSeq;
            tcs = _pendingTcs;
        }
        if (tcs != null && replyTo == seq)
        {
            tcs.TrySetResult(action.DeepClone().AsObject());
        }
        // reply_to 不匹配 → 陈旧回复，丢弃
    }

    // ── 内部：写与信封 ────────────────────────────────────────────────────
    private JsonObject NewEnvelope(string type, bool withSeq = true)
    {
        var frame = new JsonObject
        {
            ["v"] = Contract.ProtocolVersion,
            ["type"] = type,
            ["session"] = _session,
        };
        if (withSeq) frame["seq"] = (int)Interlocked.Increment(ref _seqCounter);
        return frame;
    }

    private static int ShellTimeout(JsonNode? wait, JsonNode? attempt, int fallback)
    {
        if (wait is JsonValue total && total.TryGetValue<int>(out int budget) && budget is >= 200 and <= 1380000)
            return budget + 15000;
        return attempt is JsonValue number && number.TryGetValue<int>(out int timeout) && timeout is >= 200 and <= 300000
            ? timeout + 15000 : fallback;
    }

    private async Task<bool> TryWriteAsync(string json, CancellationToken cancellationToken = default)
    {
        try
        {
            await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (_stream == null || !_connected) return false;
                return await WriteLineAsync(json).ConfigureAwait(false);
            }
            finally { _writeLock.Release(); }
        }
        catch
        {
            return false;
        }
    }

    // 假定调用方已持有 _writeLock；写一行 JSON + '\n'。
    private async Task<bool> WriteLineAsync(string json)
    {
        var stream = _stream;
        if (stream == null || !_connected) return false;
        var bytes = Encoding.UTF8.GetBytes(json + "\n");
        await stream.WriteAsync(bytes, 0, bytes.Length).ConfigureAwait(false);
        await stream.FlushAsync().ConfigureAwait(false);
        return true;
    }

    private void ClearPending(long seq)
    {
        lock (_gate)
        {
            if (_pendingSeq == seq)
            {
                _pendingSeq = -1;
                _pendingTcs = null;
                _decisionRetry = 0;
            }
        }
    }

    private void FailPending()
    {
        TaskCompletionSource<JsonObject?>? tcs;
        lock (_gate)
        {
            tcs = _pendingTcs;
            _pendingSeq = -1;
            _pendingTcs = null;
            _decisionRetry = 0;
        }
        tcs?.TrySetResult(null);
    }

    private void TeardownSocket()
    {
        try { _stream?.Dispose(); } catch { }
        try { _client?.Dispose(); } catch { }
        _stream = null;
        _client = null;
    }

    private static string MakeSession()
    {
        var stamp = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ");
        var hex = Guid.NewGuid().ToString("N").Substring(0, 4);
        return $"{stamp}#{hex}";
    }

    /// <summary>
    /// 可注入的日志汇。mod 侧在初始化时把它指向游戏 Logger：
    /// <c>BrainClient.LogSink = m =&gt; MainFile.Logger.Info(m);</c>
    /// 独立工具/单测里不设置即退化为 <see cref="Console.WriteLine"/>，
    /// 从而让本类无需引用 Godot / 游戏 DLL 也能单独编译运行（跨语言握手测试用）。
    /// </summary>
    public static Action<string>? LogSink { get; set; }

    private static void Log(string msg)
    {
        try { (LogSink ?? Console.WriteLine)(msg); } catch { /* 日志绝不致命 */ }
    }

    public void Dispose()
    {
        try { _cts?.Cancel(); } catch { }
        TeardownSocket();
        _ready = false;
        _connected = false;
        FailPending();
    }
}
