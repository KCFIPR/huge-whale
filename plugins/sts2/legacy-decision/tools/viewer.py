"""决策路径网页观战端（只读）。

大脑（sts2_decision）在每次 观测→决策 时，会把结构化时间线原子写到
    <logs_dir>/decision_history.json
（见 sts2_decision/decisionlog.py）。本工具起一个纯标准库的 HTTP 服务，
轮询读取该文件并以时间线形式渲染：阶段、来源(llm/fallback/reflex)、延迟、
局面摘要、可选项、完整提示词、模型原文、解析后的原子动作。

设计取向：
- **只观测、不干预**。确认门（confirm_before_execute）走游戏内 F5/F6/F7 热键，
  不在网页里下指令（旧进程内观战端曾兼做 proceed 门，此处刻意不做）。
- 观感沿用深色、侧栏时间线 + 主面板的风格，但数据模型
  改为大脑原生的 decision_history.json，去掉 TTS / 弹幕 / 摘要子流程。

用法：
    python tools/viewer.py                 # 默认 127.0.0.1:5560，自动定位日志目录
    python tools/viewer.py --port 8000
    python tools/viewer.py --logs D:\\path\\to\\logs
然后浏览器打开 http://127.0.0.1:5560
"""
from __future__ import annotations

import argparse
import json
from urllib.parse import quote
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

try:  # 复用大脑的配置来定位默认日志目录；导入失败也无妨，退回默认路径
    from sts2_decision.config import Config  # type: ignore
    from sts2_decision.console import ensure_utf8_console  # type: ignore
except Exception:  # noqa: BLE001
    Config = None  # type: ignore

    def ensure_utf8_console() -> None:  # noqa: D401
        try:
            sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


# ------------------------------------------------------------------ 日志读取
class DecisionFeed:
    """线程安全地读取 decision_history.json，缓存最新解析结果。"""

    def __init__(self, logs_dir: Path) -> None:
        self.path = logs_dir / "decision_history.json"
        self._lock = threading.Lock()
        self._raw = ""
        self._data: dict = {"decisions": [], "count": 0, "connected": False}

    def refresh(self) -> dict:
        try:
            raw = self.path.read_text(encoding="utf-8") if self.path.exists() else ""
        except OSError:
            raw = ""
        with self._lock:
            if raw != self._raw:
                self._raw = raw
                if raw:
                    try:
                        parsed = json.loads(raw)
                        parsed["connected"] = True
                        self._data = parsed
                    except json.JSONDecodeError:
                        pass  # 原子写保证一般不会读到半截；真读到则保留上一份
                else:
                    self._data = {
                        "decisions": [],
                        "count": 0,
                        "connected": False,
                        "_note": f"等待大脑写入：{self.path}",
                    }
            result = dict(self._data)
        sessions = dict.fromkeys(d.get("session") for d in result.get("decisions", []))
        reviews = {}
        for session in sessions:
            if not isinstance(session, str):
                continue
            try:
                name = quote(session, safe="!'()~") + ".json"
                reviews[session] = json.loads((self.path.parent / "reviews" / name).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                pass
        result["reviews"] = reviews
        return result


# ------------------------------------------------------------------ HTML
VIEWER_HTML = r"""<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sts2_decision — 决策路径观战</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft YaHei', sans-serif;
         background: #14141f; color: #e0e0e0; display: flex; height: 100vh; overflow: hidden; }

  #sidebar { width: 340px; background: #1b1b2f; display: flex; flex-direction: column; border-right: 1px solid #0f3460; }
  #sidebar h2 { padding: 14px 16px; font-size: 14px; color: #e94560; border-bottom: 1px solid #0f3460; letter-spacing: .5px; }
  #feed-meta { padding: 8px 16px; font-size: 11px; color: #666; border-bottom: 1px solid #0f3460; }
  #feed-meta b { color: #4ecdc4; }
  #timeline { flex: 1; overflow-y: auto; padding: 4px; }
  .run-group { margin: 6px 0; }
  .run-group > summary { padding: 8px; color: #a9b4c0; cursor: pointer; font-size: 12px; }
  .dec { padding: 7px 9px; margin: 2px 0; border-radius: 5px; cursor: pointer; font-size: 12px;
         border-left: 3px solid #333; background: #16213e; }
  .dec:hover { background: #1a1a4e; }
  .dec.active { background: #12305a; border-left-color: #e94560; }
  .dec .top { display: flex; align-items: center; gap: 6px; margin-bottom: 2px; }
  .dec .seq { font-size: 10px; color: #666; font-family: 'Cascadia Code', monospace; }
  .dec .phase { font-weight: 700; font-size: 12px; }
  .dec .lat { margin-left: auto; font-size: 10px; color: #777; font-family: monospace; }
  .dec .brief { color: #a9b4c0; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dec .src { font-size: 9px; padding: 0 5px; border-radius: 8px; line-height: 15px; height: 15px; }
  .src-llm { background: #144d2b; color: #4bd081; }
  .src-fallback { background: #5a3410; color: #f0a24b; }
  .src-reflex { background: #4a2050; color: #d98ae8; }
  .src-human { background: #103a55; color: #62b6e8; }
  .ph-combat { color: #e94560; } .ph-map { color: #4ecdc4; } .ph-event { color: #f7b731; }
  .ph-shop { color: #a55eea; } .ph-rest { color: #26de81; } .ph-card_reward { color: #45aaf2; }
  .ph-relic { color: #fd9644; } .ph-rewards { color: #45aaf2; } .ph-game_over { color: #888; }
  .ph-menu { color: #666; } .ph-card_select { color: #45aaf2; }

  #main { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
  #main-header { padding: 12px 18px; background: #1b1b2f; border-bottom: 1px solid #0f3460; font-size: 13px; display: flex; align-items: center; gap: 12px; }
  #main-header .ph { font-size: 16px; font-weight: 700; }
  #content { flex: 1; overflow-y: auto; padding: 18px; display: flex; flex-direction: column; gap: 16px; }
  .empty { color: #555; font-size: 14px; text-align: center; margin-top: 60px; }

  .block { border-radius: 8px; padding: 14px 16px; background: #1b1b2f; border: 1px solid #0f3460; }
  .block h3 { font-size: 11px; text-transform: uppercase; margin-bottom: 8px; letter-spacing: 1px; color: #8892a0; }
  .block pre { white-space: pre-wrap; word-wrap: break-word; font-size: 12.5px; line-height: 1.6; font-family: 'Cascadia Code', 'Fira Code', monospace; color: #cdd6e0; }
  .block.prompt h3 { color: #4ecdc4; }
  details.block { padding: 10px 14px; }
  details.block summary { cursor: pointer; color: #8892a0; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; outline: none; user-select: none; }
  details.block[open] summary { color: #4ecdc4; margin-bottom: 8px; }
  details.block pre { margin-top: 6px; }
  .msg { margin: 8px 0; border-left: 3px solid #333; padding-left: 10px; }
  .msg .role { font-size: 10px; text-transform: uppercase; letter-spacing: 1px; color: #789; margin-bottom: 2px; }
  .msg pre { white-space: pre-wrap; word-wrap: break-word; font-size: 12px; line-height: 1.5; font-family: 'Cascadia Code', 'Fira Code', monospace; color: #cdd6e0; }
  .msg.role-system { border-left-color: #e94560; }
  .msg.role-system .role { color: #e94560; }
  .msg.role-user { border-left-color: #45aaf2; }
  .msg.role-user .role { color: #45aaf2; }
  .msg.role-assistant { border-left-color: #26de81; }
  .msg.role-assistant .role { color: #26de81; }
  .block.raw { background: #1a1a0e; border-color: #333300; }
  .block.raw h3 { color: #f7b731; }
  .block.raw pre { color: #ccbb88; }
  .block.actions { background: #0e1a1a; border-color: #003333; }
  .block.actions h3 { color: #26de81; }
  .act { font-family: 'Cascadia Code', monospace; font-size: 12.5px; color: #8ed1c0; padding: 3px 0; border-bottom: 1px dashed #002222; }
  .act:last-child { border-bottom: none; }
  .act .op { color: #26de81; font-weight: 600; }
  .act .k { color: #789; }

  table.opts { width: 100%; border-collapse: collapse; font-size: 12px; }
  table.opts th { text-align: left; color: #667; font-weight: 600; padding: 4px 8px; border-bottom: 1px solid #0f3460; }
  table.opts td { padding: 4px 8px; border-bottom: 1px solid #16213e; }
  table.opts tr.picked { background: #12305a; }
  table.opts tr.picked td:first-child::before { content: "▶ "; color: #e94560; }
  .badge { display:inline-block; font-size:11px; padding:1px 8px; border-radius:10px; background:#16213e; color:#aab; margin-right:6px; }

  #footer { padding: 6px 18px; background: #0f3460; font-size: 12px; display: flex; align-items: center; gap: 8px; }
  #footer label { cursor: pointer; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #e94560; display: inline-block; }
  .dot.on { background: #26de81; }
</style>
</head>
<body>
<div id="sidebar">
  <h2>决策路径 · Decision Path</h2>
  <div id="feed-meta">连接中…</div>
  <div id="timeline"></div>
</div>
<div id="main">
  <div id="main-header"><span style="color:#666">选择左侧一条决策查看详情</span></div>
  <div id="content"><div class="empty">等待写入对局决策…</div></div>
  <div id="footer">
    <span class="dot" id="conn-dot"></span>
    <span id="conn-txt">离线</span>
    <label style="margin-left:12px"><input type="checkbox" id="auto-follow" checked> 自动跟随最新</label>
    <span style="flex:1"></span>
    <span id="last-update" style="color:#9ab"></span>
  </div>
</div>
<script>
const POLL = 500;
let data = { decisions: [] };
let sel = -1;
let lastJson = "";
const expandedRuns = new Map();

function esc(s){ return (s==null?"":String(s)).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }
function phClass(p){ return "ph-" + (p||"menu"); }

function fmtAction(a){
  const bits = [];
  for (const k of ["card_index","potion_index","target_slot","option_index","reward_index"])
    if (a[k]!=null) bits.push(`<span class="k">${k}=${esc(a[k])}</span>`);
  return `<div class="act"><span class="op">${esc(a.op||"?")}</span>${bits.length?" "+bits.join(" "):""}</div>`;
}

function renderTimeline(){
  const el = document.getElementById("timeline");
  const ds = data.decisions || [];
  const groups = new Map();
  for (const [i, d] of ds.entries()){
    const run = d.session || "—";
    if (!groups.has(run)) groups.set(run, []);
    groups.get(run).push([d, i]);
  }
  const scroll = el.scrollTop;
  el.innerHTML = [...groups].map(([run, rows], groupIndex) => {
    const selected = rows.some(([, i]) => i === sel);
    const open = expandedRuns.get(run) ?? (selected || groupIndex === groups.size - 1);
    return `<details class="run-group" ${open ? 'open' : ''}><summary>${esc(rows[0][0].character || '')} · ${esc(run)} · ${rows.length} 步</summary>` +
      rows.map(([d, i]) => `
    <div class="dec ${i===sel?'active':''}" onclick="select(${i})">
      <div class="top">
        <span class="seq">#${esc(d.seq)}</span>
        <span class="phase ${phClass(d.phase)}">${esc(d.phase)}</span>
        <span class="src src-${esc(d.source)}">${esc(d.source)}</span>
        <span class="lat">${esc(d.latency_ms)}ms</span>
      </div>
      <div class="brief">${esc(d.brief)}</div>
    </div>`).join("") + '</details>';
  }).join("");
  [...el.querySelectorAll('.run-group')].forEach((group, i) => {
    const run = [...groups.keys()][i];
    group.querySelector('summary').addEventListener('click', () => {
      expandedRuns.set(run, !group.open);
      document.getElementById("auto-follow").checked = false;
    });
  });
  el.scrollTop = scroll;
}

function renderMain(){
  const hdr = document.getElementById("main-header");
  const el = document.getElementById("content");
  const d = (data.decisions||[])[sel];
  if (!d){ hdr.innerHTML = '<span style="color:#666">选择左侧一条决策查看详情</span>'; return; }
  const t = d.ts ? new Date(d.ts).toLocaleTimeString() : "";
  const route = [d.provider, d.model].filter(Boolean).join(" / ");
  hdr.innerHTML = `
    <span class="phase ${phClass(d.phase)}" style="font-size:16px;font-weight:700">${esc(d.phase)}</span>
    <span class="src src-${esc(d.source)}" style="padding:1px 8px;border-radius:10px">${esc(d.source)}</span>
    <span class="badge">seq #${esc(d.seq)}</span>
    <span class="badge">${esc(d.latency_ms)} ms</span>
    ${d.character?`<span class="badge">${esc(d.character)}</span>`:""}
    ${route?`<span class="badge">${esc(route)}</span>`:""}
    <span style="color:#666;font-size:12px">${esc(t)}</span>`;

  let html = "";
  if (Object.hasOwn(data.reviews ?? {}, d.session)) {
    const review = data.reviews[d.session];
    html += `<details class="block"><summary>赛后复盘</summary><pre>${esc(review.summary)}</pre>` +
      (review.turningPoints || []).map(p => `<pre>#${esc(p.seq)} ${esc(p.observation)}\n下次可尝试：${esc(p.alternative)}</pre>`).join("") +
      (review.lessons || []).map(p => `<pre>#${esc(p.seq)} · ${esc(p.verdict)} · ${esc(p.advice)}</pre>`).join("") + "</details>";
  }
  html += `<div class="block"><h3>局面摘要</h3><pre>${esc(d.brief)||"—"}</pre></div>`;

  if (d.options && d.options.length){
    const picked = d.choose_index;
    html += `<div class="block"><h3>可选项 (${d.options.length})</h3><table class="opts"><tr><th>#</th><th>类型</th><th>名称</th><th>价格</th></tr>` +
      d.options.map(o=>`<tr class="${o.index===picked?'picked':''}"><td>${esc(o.index)}</td><td>${esc(o.kind)}</td><td>${esc(o.name||o.id)}</td><td>${o.price==null?"-":esc(o.price)}</td></tr>`).join("") +
      `</table></div>`;
  }

  const acts = (d.actions||[]).map(fmtAction).join("");
  const extra = [];
  if (d.choose_index!=null) extra.push(`<div class="act"><span class="op">choose_index</span> <span class="k">${esc(d.choose_index)}</span></div>`);
  if (d.buy_indices && d.buy_indices.length) extra.push(`<div class="act"><span class="op">buy_indices</span> <span class="k">${esc(d.buy_indices.join(","))}</span></div>`);
  html += `<div class="block actions"><h3>解析后的动作</h3>${acts||extra||'<span style="color:#555">（无）</span>'}</div>`;

  const request = Array.isArray(d.request) ? d.request : [];
  // DSH stores runHistory inside the user message. The Python engine sent history as separate messages.
  const userMessage = request.findLast(m => m.role === "user");
  const combatMessage = request.find(m => m.name === "user-combat");
  let history;
  try {
    history = combatMessage
      ? combatMessage.content.split("\n").slice(2).map(line => JSON.parse(line))
      : JSON.parse(userMessage?.content ?? "").runHistory;
  } catch {}
  if (Array.isArray(history)) {
    const rows = history.map(turn => {
      const position = [turn.seq == null ? "" : `#${turn.seq}`, turn.floor == null ? "" : `第 ${turn.floor} 层`,
        (turn.turn ?? turn.round) == null ? "" : `第 ${turn.turn ?? turn.round} 回合`, turn.state, turn.source].filter(Boolean).join(" · ");
      const action = turn.action ?? [turn.op, turn.id, turn.target].filter(Boolean).join(" · ");
      return `<div class="msg"><div class="role">${esc(position)}</div><pre>${esc(action)}${turn.reason ? "\n" + esc(turn.reason) : ""}</pre></div>`;
    }).join("");
    html += `<div class="block"><h3>局内窗口 · ${history.length} 条</h3>${rows || "<pre>本局首次请求，暂无历史。</pre>"}</div>`;
  } else if (request.length) {
    const previous = request.slice(0, -1).filter(m => m.role !== "system");
    html += `<div class="block"><h3>局内窗口 · ${previous.length} 条消息</h3>${
      previous.map(m => `<div class="msg"><div class="role">${esc(m.role)}</div><pre>${esc(m.content)}</pre></div>`).join("") || "<pre>暂无历史消息。</pre>"
    }</div>`;
  } else {
    html += '<div class="block"><h3>局内窗口</h3><pre>这条记录没有保存模型请求。</pre></div>';
  }

  const reason = d.reason ?? (!request.length ? d.raw : undefined);
  if (reason || d.failure) html += `<div class="block"><h3>决策理由</h3><pre>${esc(reason)}${d.failure ? "\n兜底原因：" + esc(d.failure) : ""}</pre></div>`;
  const raw = request.length ? d.raw : undefined;
  html += `<div class="block raw"><h3>模型原文${d.raw_truncated ? " · 已截断" : ""}</h3><pre>${esc(raw) ||
    (d.source === "reflex" ? "这条决策由本地规则生成。" : request.length ? "未收到模型正文。" : "这条记录没有保存模型原文。")}</pre></div>`;

  if (request.length){
    const msgs = request.map(m => `
      <div class="msg role-${esc(m.role||'?')}">
        <div class="role">${esc(m.name || m.role || '?')}</div>
        <pre>${esc(m.content)}</pre>
      </div>`).join("");
    html += `<div class="block prompt"><h3>完整提示词 · 送进模型服务（${request.length} 条）</h3>${msgs}</div>`;
    html += `<details class="block"><summary>▸ 上述 messages 的原始 JSON</summary><pre>${esc(JSON.stringify(request, null, 2))}</pre></details>`;
  } else {
    html += `<div class="block prompt"><h3>完整提示词</h3><pre>${d.source === "reflex" ? "这条决策由本地规则生成。" : "这条记录没有保存模型请求。"}</pre></div>`;
  }

  // 完整入参 ②：壳→大脑的原始观测 JSON
  if (d.obs && Object.keys(d.obs).length){
    html += `<details class="block"><summary>▸ 原始观测 JSON（壳 → 大脑，决策的结构化入参）</summary><pre>${esc(JSON.stringify(d.obs, null, 2))}</pre></details>`;
  }

  // 观测渲染文本（= 上面 messages 里最后一条 user，单列便于对照）
  if (d.prompt){ html += `<details class="block"><summary>▸ 局面观测渲染文本（render，即最后一条 user）</summary><pre>${esc(d.prompt)}</pre></details>`; }
  el.innerHTML = html;
}

function select(i){
  sel = i;
  document.getElementById("auto-follow").checked = false;
  expandedRuns.set(data.decisions[i].session || "—", true);
  renderTimeline(); renderMain();
}

function followLatest(){
  sel = (data.decisions || []).length - 1;
  if (sel >= 0) expandedRuns.set(data.decisions[sel].session || "—", true);
  renderTimeline(); renderMain();
  const timeline = document.getElementById("timeline");
  timeline.scrollTop = timeline.scrollHeight;
}

async function poll(){
  try {
    const resp = await fetch("/api/state?" + Date.now());
    const text = await resp.text();
    if (text !== lastJson){
      lastJson = text;
      const previous = (data.decisions || [])[sel];
      const oldLatest = (data.decisions || []).at(-1);
      data = JSON.parse(text);
      const ds = data.decisions || [];
      const latest = ds.at(-1);
      const sameDecision = (a, b) => a && b && a.session === b.session && a.seq === b.seq;
      if (document.getElementById("auto-follow").checked && !sameDecision(oldLatest, latest)){
        followLatest();
      } else {
        sel = ds.findIndex(d => sameDecision(d, previous));
        if (sel < 0) sel = ds.length - 1;
        renderTimeline(); renderMain();
      }
    }
    const on = !!data.connected;
    document.getElementById("conn-dot").className = "dot" + (on?" on":"");
    document.getElementById("conn-txt").textContent = on ? "在线" : "等待写入";
    document.getElementById("feed-meta").innerHTML =
      `会话 <b>${esc((data.session||"—").slice(0,18))}</b> · 角色 <b>${esc(data.character||"?")}</b> · 共 <b>${data.count||0}</b> 步`;
    document.getElementById("last-update").textContent = "更新于 " + new Date().toLocaleTimeString();
  } catch(e){
    document.getElementById("conn-txt").textContent = "错误: " + e.message;
  }
}
const timeline = document.getElementById("timeline");
const follow = document.getElementById("auto-follow");
timeline.addEventListener("scroll", () => {
  if (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight > 24) follow.checked = false;
}, { passive: true });
document.getElementById("content").addEventListener("wheel", () => { follow.checked = false; }, { passive: true });
follow.addEventListener("change", () => { if (follow.checked) followLatest(); });
setInterval(poll, POLL);
poll();
</script>
</body>
</html>"""


# ------------------------------------------------------------------ HTTP
def make_handler(feed: "DecisionFeed"):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a):  # 静音默认访问日志
            pass

        def do_GET(self):
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self._send(200, "text/html; charset=utf-8", VIEWER_HTML.encode("utf-8"))
            elif path == "/api/state":
                data = json.dumps(feed.refresh(), ensure_ascii=False)
                self._send(200, "application/json; charset=utf-8", data.encode("utf-8"), no_cache=True)
            else:
                self.send_error(404)

        def _send(self, code, ctype, body, no_cache=False):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            if no_cache:
                self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def default_logs_dir() -> Path:
    if Config is not None:
        try:
            return Path(Config.load().logs_dir)
        except Exception:  # noqa: BLE001
            pass
    return ROOT / "logs"


def main(argv=None):
    ensure_utf8_console()
    ap = argparse.ArgumentParser(description="sts2_decision 决策路径观战端（只读）")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=5560)
    ap.add_argument("--logs", default=None, help="日志目录（默认取大脑 Config.logs_dir）")
    args = ap.parse_args(argv)

    logs_dir = Path(args.logs) if args.logs else default_logs_dir()
    feed = DecisionFeed(logs_dir)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(feed))
    print(f"[viewer] 决策日志目录: {logs_dir}")
    print(f"[viewer] 打开浏览器访问  http://{args.host}:{args.port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[viewer] 已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
