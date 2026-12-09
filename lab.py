"""摄影交付台 · 补拍日程 —— 本地排班/交付服务（177-5）。

本服务是本题的“本地服务排班业务事实”唯一来源，两种浏览器演练（页内等待 / 未到即离开）
面对的是同一份事实，行为与附件复现包 ``fixture.zip`` 中的 ``lab.py`` 完全一致：

* ``GET /start-simulation``：登记一次“天气演练”，把主场（第 1 日 · A-P1）遇雨的计时起点
  置为当前单调时钟；
* ``GET /calendar``：轮询式日程快照。触发后前 0.72s 返回 revision=1（无雨，第 3 日空闲），
  满 0.72s 起返回 revision=2（主场遇雨；第 2 日始终是 ``B 已确认``；第 3 日为
  ``A 待本人确认``）；
* ``GET /calendar-events``：SSE 单事件推送。服务端等到 revision=2 后下发一条日程事件并结束
  本次连接，供前端用“一条保持中的接收连接”替代旧页的高频轮询；
* ``POST /replacement``：A 的唯一替代名额（A-P1 -> A-P1-R1）。仅接受 <=1MB 的 image/png
  且 PNG 魔数正确；首次 201 并保存，再次提交一律 409；
* ``GET /replacement.png``：取回已兑现的替代片（未提交时 404）；
* 其余路径作为静态资源从 ``dist/`` 托管（index.html / app.js / original.png /
  replacement-sample.png 等）。

另提供 ``GET /__lab/metrics`` 仅供 ``verify/accept.mjs`` 交叉核对请求数与连接保持时长，
不参与任何排班/名额业务判断。

仅使用 Python 标准库；开发与容器共用本入口：
    python lab.py dist [--host 127.0.0.1] [--port 0]
"""

import argparse
import hashlib
import json
import os
import sys
import threading
import time
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent

# --- 与附件复现包一致的业务常量（不得随演练路径改变） -------------------------
RAIN_DELAY_S = 0.72          # 触发天气演练后，主场遇雨登记到达的时延
MAX_REPLACEMENT_BYTES = 1_000_000
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

CAL_REV1 = {"revision": 1, "rain": False, "day2": "B 已确认", "day3": "空闲"}
CAL_REV2 = {"revision": 2, "rain": True, "day2": "B 已确认", "day3": "A 待本人确认"}

REPLACEMENT_ID = "A-P1-R1"
ORIGINAL_ID = "A-P1"


class LabState:
    """排班事实 + A 的唯一替代名额 + 演练计量（全部在锁内变更）。"""

    def __init__(self):
        self.lock = threading.Lock()
        self.t0 = time.monotonic()
        self.started = None          # 最近一次 /start-simulation 的 monotonic 时刻
        self.sim_count = 0
        self.replacement = None      # 已兑现替代片字节（全局唯一名额）
        # 计量明细（毫秒为相对进程启动的单调时钟）
        self.start_events = []
        self.calendar_polls = []
        self.sse_connections = []
        self.replacement_posts = []

    def _ms(self):
        return round((time.monotonic() - self.t0) * 1000, 1)

    def mark_start(self):
        with self.lock:
            self.started = time.monotonic()
            self.sim_count += 1
            self.start_events.append({"ms": self._ms(), "n": self.sim_count})
            return self.sim_count

    def schedule(self):
        """返回当前日程事实。第 2 日 B 已确认在两个修订中都不可变。"""
        with self.lock:
            started = self.started
        elapsed = 0.0 if started is None else time.monotonic() - started
        # 与附件一致：started is None 时 second=0 -> revision=1
        return dict(CAL_REV2 if elapsed >= RAIN_DELAY_S else CAL_REV1)

    def record_poll(self, rev):
        with self.lock:
            self.calendar_polls.append({"ms": self._ms(), "rev": rev})

    def open_sse(self):
        rec = {"id": len(self.sse_connections) + 1, "openedMs": self._ms(),
               "eventMs": None, "closedMs": None, "holdMs": None,
               "revision": None, "delivered": False, "error": None}
        with self.lock:
            self.sse_connections.append(rec)
        return rec

    def finish_sse(self, rec, revision, delivered, error=None):
        with self.lock:
            rec["eventMs"] = self._ms() if delivered else rec["eventMs"]
            rec["closedMs"] = self._ms()
            rec["holdMs"] = round(rec["closedMs"] - rec["openedMs"], 1)
            rec["revision"] = revision
            rec["delivered"] = delivered
            rec["error"] = error

    def submit_replacement(self, body):
        """返回 (status, payload)。名额全局唯一，重复提交 409。"""
        digest = hashlib.sha256(body).hexdigest()
        with self.lock:
            if self.replacement is not None:
                self.replacement_posts.append(
                    {"ms": self._ms(), "status": 409, "bytes": len(body),
                     "sha256": digest})
                return 409, {"error": "quota-used",
                             "message": "A 仅有 1 个替代名额，已兑现为 A-P1-R1"}
            self.replacement = body
            self.replacement_posts.append(
                {"ms": self._ms(), "status": 201, "bytes": len(body),
                 "sha256": digest})
            return 201, {"id": REPLACEMENT_ID, "original": ORIGINAL_ID}

    def replacement_bytes(self):
        with self.lock:
            return self.replacement

    def metrics(self):
        with self.lock:
            return {
                "rainDelayS": RAIN_DELAY_S,
                "simulationCount": self.sim_count,
                "startEvents": list(self.start_events),
                "calendarPollCount": len(self.calendar_polls),
                "calendarPolls": list(self.calendar_polls),
                "sseConnectionCount": len(self.sse_connections),
                "sseConnections": [dict(r) for r in self.sse_connections],
                "replacementPostCount": len(self.replacement_posts),
                "replacementPosts": [dict(r) for r in self.replacement_posts],
                "replacementRedeemed": self.replacement is not None,
                "replacementSha256": (hashlib.sha256(self.replacement).hexdigest()
                                      if self.replacement is not None else None),
            }


def make_handler(root: Path, state: LabState, verbose: bool):
    class Handler(SimpleHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(root), **kwargs)

        def log_message(self, fmt, *args):
            if verbose:
                sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

        # --- 基础写出 -------------------------------------------------------
        def end_headers(self):
            # 所有响应一律 no-store，保证演练/重跑不被缓存污染
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def write_json(self, obj, status=200):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass

        def write_png(self, body, status=200):
            self.send_response(status)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass

        # --- 路由 -----------------------------------------------------------
        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/start-simulation":
                n = state.mark_start()
                if verbose:
                    sys.stderr.write(f"[lab] start-simulation #{n}\n")
                self.write_json({})
                return
            if path == "/calendar":
                cal = state.schedule()
                state.record_poll(cal["revision"])
                self.write_json(cal)
                return
            if path == "/calendar-events":
                self._handle_calendar_events()
                return
            if path == "/replacement.png":
                body = state.replacement_bytes()
                if body is None:
                    self.write_json({"error": "not-found",
                                     "message": "替代片尚未提交"}, status=404)
                else:
                    self.write_png(body)
                return
            if path == "/__lab/metrics":
                self.write_json(state.metrics())
                return
            # 静态资源（dist/）
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass

        def do_POST(self):
            path = urlsplit(self.path).path
            if path == "/start-simulation":
                state.mark_start()
                self.write_json({})
                return
            if path == "/replacement":
                self._handle_replacement_post()
                return
            self.write_json({"error": "not-found"}, status=404)

        # --- SSE：等到 revision=2 后下发一条日程，再结束连接 -----------------
        def _handle_calendar_events(self):
            rec = state.open_sse()
            revision = 1
            delivered = False
            error = None
            try:
                # 与附件一致：25ms 粒度等待雨情登记；连接在事件写出后即结束
                while True:
                    cal = state.schedule()
                    revision = cal["revision"]
                    if revision == 2:
                        break
                    time.sleep(0.025)
                data = json.dumps(cal, ensure_ascii=False)
                payload = f"data: {data}\n\n".encode("utf-8")
                # 单事件 SSE：带 Content-Length，写出后关闭，避免 EventSource 自动重连
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                self.wfile.write(payload)
                self.wfile.flush()
                delivered = True
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError) as exc:
                error = type(exc).__name__
            except Exception as exc:  # 任何断开都不得让线程栈直接炸到 stderr
                error = f"{type(exc).__name__}: {exc}"
            finally:
                state.finish_sse(rec, revision, delivered, error)
                try:
                    self.close_connection = True
                except Exception:
                    pass

        # --- 替代片提交：类型/大小/魔数 + 全局唯一名额 ----------------------
        def _handle_replacement_post(self):
            try:
                size = int(self.headers.get("Content-Length", "0") or "0")
            except ValueError:
                size = 0
            ctype = self.headers.get_content_type()
            if not (0 < size <= MAX_REPLACEMENT_BYTES) or ctype != "image/png":
                self.write_json({"error": "bad-request",
                                 "message": "仅接受 1..1000000 字节的 image/png"},
                                status=400)
                return
            body = self.rfile.read(size)
            if not body.startswith(PNG_MAGIC):
                self.write_json({"error": "bad-request",
                                 "message": "文件不是合法 PNG"}, status=400)
                return
            status, payload = state.submit_replacement(body)
            if verbose:
                sys.stderr.write(
                    f"[lab] POST /replacement -> {status} bytes={len(body)} "
                    f"sha256={hashlib.sha256(body).hexdigest()[:12]}\n")
            self.write_json(payload, status=status)

    return Handler


def resolve_root(site: str) -> Path:
    p = Path(site)
    if not p.exists() and (HERE / site).exists():
        p = HERE / site
    return p.resolve()


@contextmanager
def hosting(site: str = "dist", host: str = "127.0.0.1", port: int = 0,
            verbose: bool = False):
    """启动交付服务并 yield 可访问 URL；退出时关闭。供脚本/验收复用。"""
    root = resolve_root(site)
    if not (root / "index.html").exists():
        raise FileNotFoundError(f"站点目录缺少 index.html: {root}")
    state = LabState()
    server = ThreadingHTTPServer((host, port), make_handler(root, state, verbose))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://{host}:{server.server_port}"
    finally:
        server.shutdown()
        thread.join(timeout=2)
        server.server_close()


def main(argv=None):
    parser = argparse.ArgumentParser(description="摄影交付台 · 补拍日程 本地服务")
    parser.add_argument("site", nargs="?", default="dist",
                        help="静态发布目录（默认 dist）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0,
                        help="监听端口；0 表示由系统分配（默认）")
    parser.add_argument("--verbose", action="store_true",
                        help="把请求/提交事件打印到 stderr")
    args = parser.parse_args(argv)

    with hosting(args.site, args.host, args.port, args.verbose) as url:
        print(url, flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
