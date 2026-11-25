"""驱动 Pneuma（numa）的 Python 客户端：换行分隔 JSON-RPC 2.0 over stdio。

为什么要自己写这一份：DeepSeek 官方只发布了 JavaScript 版客户端
（npm 上的 `@deepseek-ai/dsh-sdk-client`），Python 版 runtime SDK 没有发到 PyPI
（PyPI 上那个 `deepseek-harness` 是对 `openai.OpenAI` 的模型封装，不驱动 runtime）。
要接到 Python 写的评测框架上，就需要这一层。

numa 是「被驱动」的那一头：本模块启动 `bin/numa-sdk.cjs`，握手、投递、收事件、
应答反向请求、干净退出。评测平台拿它当遥控器用。

设计上的两条硬要求（写错不会报错，只会「偶尔卡死」）：

1. **必须始终有线程在读 stdout**。管道缓冲区一满，子进程写不进去就阻塞，双方互等。
   所以读是独立线程，请求只等自己那一格信号。
2. **服务端会反向发请求**（审批 `approval/request`、提问 `user-question/ask`），
   客户端要能应答。官方 JS 客户端恰恰没做这件事，所以用它时审批必然 fail-closed。

只依赖标准库。示例见同目录 `solve_patch.py`，自测见 `selftest.py`。
"""

from __future__ import annotations

import collections
import json
import os
import subprocess
import threading
import time
from typing import Any, Callable, Iterator


class NumaError(RuntimeError):
    """服务端回的 JSON-RPC 错误。`code` 保留线上原值（-32601 / -32602 / -32002 ...）。"""

    def __init__(self, code: int | None, message: str, data: Any = None) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.data = data


class NumaTransportError(RuntimeError):
    """进程没了、stdout 关了、写不进去——都属于这一类。"""


class NumaTimeout(RuntimeError):
    """等这一条请求超时。协议没有取消方法，超时只能关进程。"""


class Notification(dict):
    """一条服务端通知：`method` + `params`。"""

    @property
    def method(self) -> str:
        return str(self.get("method", ""))

    @property
    def params(self) -> dict:
        value = self.get("params")
        return value if isinstance(value, dict) else {}


ApprovalHandler = Callable[[dict], dict]
QuestionHandler = Callable[[dict], dict]

ALLOW_ONCE = {"outcome": "allowed-once"}
REJECT = {"outcome": "rejected"}


class NumaClient:
    """一个 numa SDK 进程的客户端。

    Args:
        args: 完整命令行，例如 `[node, "/path/to/bin/numa-sdk.cjs"]`。
        cwd: 子进程工作目录；numa 的新会话默认落在这里，所以通常设成题目工作区。
        env: 子进程环境（**整份替换**）。要隔离就传一份干净的，含 `HOME` / `USERPROFILE`
            / `DSC_HOME` / 模型 key 的环境变量名。
        request_timeout: 单条请求的默认超时秒数。一轮对话可能很久，调用方可以按请求覆盖。
        on_approval: 收到 `approval/request` 时调用，返回 `{"outcome": ...}`。缺省放行一次。
        on_question: 收到 `user-question/ask` 时调用，返回 `{"answers": [...]}` 或
            `{"cancelled": True}`。缺省回「取消」。
    """

    def __init__(
        self,
        args: list[str],
        *,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        request_timeout: float = 300.0,
        on_approval: ApprovalHandler | None = None,
        on_question: QuestionHandler | None = None,
    ) -> None:
        self._args = list(args)
        self._cwd = cwd
        self._env = dict(env) if env is not None else None
        self._request_timeout = request_timeout
        self._on_approval = on_approval or (lambda _params: ALLOW_ONCE)
        self._on_question = on_question or (lambda _params: {"cancelled": True})

        self._proc: subprocess.Popen[bytes] | None = None
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._pending: dict[int, dict[str, Any]] = {}
        self._next_id = 0
        self._failure: Exception | None = None
        self._closed = False
        self._stderr_tail: collections.deque[str] = collections.deque(maxlen=80)
        self._history: list[Notification] = []
        self._history_lock = threading.Lock()
        self._reader: threading.Thread | None = None
        self._stderr_reader: threading.Thread | None = None

    # ── 生命周期 ────────────────────────────────────────────────────────────

    def start(self) -> None:
        """拉起子进程并开始读。重复调用是幂等的。"""
        if self._proc is not None:
            return
        if self._closed:
            raise NumaTransportError("这个客户端已经关闭，不能再用")
        self._proc = subprocess.Popen(  # noqa: S603 - 命令行由调用方给全
            self._args,
            cwd=self._cwd,
            env=self._env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        self._reader = threading.Thread(target=self._read_loop, name="numa-stdout", daemon=True)
        self._reader.start()
        self._stderr_reader = threading.Thread(target=self._stderr_loop, name="numa-stderr", daemon=True)
        self._stderr_reader.start()

    def close(self) -> int | None:
        """请求 shutdown、关 stdin、必要时 TERM/KILL，返回退出码。

        幂等。协议没有 cancel 方法，所以「放弃一轮」的唯一办法就是走到这里。
        """
        if self._closed:
            return None if self._proc is None else self._proc.returncode
        self._closed = True
        proc = self._proc
        if proc is None:
            return None
        try:
            self.request("shutdown", {}, timeout=5.0)
        except Exception:
            pass
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except Exception:
            pass
        code = self._reap(proc)
        self._close_pipes(proc)
        return code

    @staticmethod
    def _close_pipes(proc: subprocess.Popen[bytes]) -> None:
        """关掉三条管道。不关的话 CPython 会在回收时报 ResourceWarning（Windows 上还占句柄）。"""
        for stream in (proc.stdout, proc.stderr):
            try:
                if stream is not None:
                    stream.close()
            except Exception:
                pass

    def _reap(self, proc: subprocess.Popen[bytes]) -> int | None:
        for action, grace in (("eof", 6.0), ("term", 3.0), ("kill", 3.0)):
            if proc.poll() is not None:
                break
            if action == "term":
                proc.terminate()
            elif action == "kill":
                proc.kill()
            try:
                proc.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                continue
        return proc.poll()

    @property
    def stderr_tail(self) -> str:
        """子进程 stderr 的最后若干行（排障用，不含凭据）。"""
        return "\n".join(self._stderr_tail)

    @property
    def exit_code(self) -> int | None:
        return None if self._proc is None else self._proc.returncode

    # ── 请求 ────────────────────────────────────────────────────────────────

    def request(self, method: str, params: dict | None = None, *, timeout: float | None = None) -> Any:
        """发一条请求并等应答。错误帧抛 :class:`NumaError`，超时抛 :class:`NumaTimeout`。"""
        self.start()
        if self._failure is not None:
            raise self._failure
        with self._state_lock:
            self._next_id += 1
            rid = self._next_id
            slot: dict[str, Any] = {"event": threading.Event(), "result": None, "error": None}
            self._pending[rid] = slot
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params if params is not None else {}})
        limit = self._request_timeout if timeout is None else timeout
        if not slot["event"].wait(limit):
            with self._state_lock:
                self._pending.pop(rid, None)
            raise NumaTimeout(f"{method} 等了 {limit:g} 秒没有应答")
        if slot["error"] is not None:
            raise slot["error"]
        return slot["result"]

    def initialize(
        self,
        *,
        cwd: str,
        provider: str,
        model: str,
        approval_requests: bool = True,
        user_questions: bool = True,
        reasoning_effort: str | None = None,
        max_tokens: int | None = None,
    ) -> dict:
        """握手。`cwd` / `provider` / `model` 三项都是必填，名字要在 numa 的配置里存在。"""
        params: dict[str, Any] = {
            "cwd": cwd,
            "provider": provider,
            "model": model,
            "approvalRequests": approval_requests,
            "capabilities": {"userQuestions": user_questions},
        }
        if reasoning_effort is not None:
            params["reasoningEffort"] = reasoning_effort
        if max_tokens is not None:
            params["maxTokens"] = max_tokens
        return self.request("initialize", params)

    def query(self, session_id: str, text: str, *, timeout: float | None = None) -> dict:
        """投一句普通输入。返回 `{"kind": "prompt", "messageId": ...}` 或命令结果。"""
        result = self.request(
            "session/query",
            {"sessionId": session_id, "contentBlocks": [{"type": "text", "text": text}]},
            timeout=timeout,
        )
        return result if isinstance(result, dict) else {}

    def prompt(self, session_id: str, text: str, *, timeout: float | None = None) -> dict:
        """低层入口：不认斜杠命令，原样入队。"""
        result = self.request(
            "session/prompt",
            {"sessionId": session_id, "contentBlocks": [{"type": "text", "text": text}]},
            timeout=timeout,
        )
        return result if isinstance(result, dict) else {}

    def wait_idle(self, session_id: str, *, timeout: float = 300.0) -> dict:
        """等这条会话跑完（root 回到空闲）。"""
        result = self.request("session/wait", {"sessionId": session_id}, timeout=timeout)
        return result if isinstance(result, dict) else {}

    # ── 通知 ────────────────────────────────────────────────────────────────

    def notifications(self) -> list[Notification]:
        """到此刻为止收到的全部通知（按到达顺序）。"""
        with self._history_lock:
            return list(self._history)

    def drain(self) -> list[Notification]:
        """取走尚未消费的通知；已取走的不再返回。"""
        with self._history_lock:
            taken = self._history
            self._history = []
            return list(taken)

    def events(self) -> Iterator[Notification]:
        """只挑 `session.event`。"""
        return (item for item in self.notifications() if item.method == "session.event")

    def final_response(self) -> str:
        """最后一条 `assistant/message` 里的文本（与官方客户端的 `finalResponse()` 同口径）。"""
        text = ""
        for item in self.notifications():
            if item.method != "session.event":
                continue
            event = item.params.get("event")
            if not isinstance(event, dict) or event.get("type") != "assistant/message":
                continue
            data = event.get("data")
            message = data.get("message") if isinstance(data, dict) else None
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, list):
                continue
            text = "".join(
                str(block.get("text", ""))
                for block in content
                if isinstance(block, dict) and block.get("type") == "text"
            )
        return text

    # ── 内部：读、写、分发 ──────────────────────────────────────────────────

    def _read_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        stdout = proc.stdout
        while True:
            raw = stdout.readline()
            if not raw:
                break
            line = raw.strip()
            if not line:
                continue
            try:
                frame = json.loads(line)
            except ValueError:
                continue
            if not isinstance(frame, dict):
                continue
            has_id = "id" in frame
            has_method = isinstance(frame.get("method"), str)
            if has_id and has_method:
                self._handle_request(frame)
            elif has_id:
                self._handle_response(frame)
            elif has_method:
                self._handle_notification(frame)
        self._fail(NumaTransportError("运行时的 stdout 关了"))

    def _stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        for raw in proc.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                self._stderr_tail.append(line)

    def _handle_response(self, frame: dict) -> None:
        rid = frame.get("id")
        with self._state_lock:
            slot = self._pending.pop(rid, None) if isinstance(rid, int) else None
        if slot is None:
            return
        error = frame.get("error")
        if isinstance(error, dict):
            slot["error"] = NumaError(
                error.get("code") if isinstance(error.get("code"), int) else None,
                str(error.get("message", "JSON-RPC error")),
                error.get("data"),
            )
        else:
            slot["result"] = frame.get("result")
        slot["event"].set()

    def _handle_notification(self, frame: dict) -> None:
        item = Notification(frame)
        with self._history_lock:
            self._history.append(item)
            if len(self._history) > 20000:
                del self._history[:10000]

    def _handle_request(self, frame: dict) -> None:
        # 服务端反向请求：应答要尽快，但别挡住读线程，所以交给短命线程。
        threading.Thread(target=self._answer, args=(frame,), daemon=True).start()

    def _answer(self, frame: dict) -> None:
        rid = frame.get("id")
        method = str(frame.get("method", ""))
        params = frame.get("params") if isinstance(frame.get("params"), dict) else {}
        try:
            if method == "approval/request":
                result = self._on_approval(params)
            elif method == "user-question/ask":
                result = self._on_question(params)
            else:
                self._write({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"没准备的请求：{method}"}})
                return
        except Exception as error:  # noqa: BLE001 - 代理侧异常要变成错误帧，别让服务端挂着
            self._write({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": str(error)}})
            return
        self._write({"jsonrpc": "2.0", "id": rid, "result": result})

    def _write(self, frame: dict) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise NumaTransportError("进程还没起来，或者 stdin 已经关了")
        payload = (json.dumps(frame, ensure_ascii=False) + "\n").encode("utf-8")
        with self._write_lock:
            try:
                proc.stdin.write(payload)
                proc.stdin.flush()
            except (BrokenPipeError, ValueError) as error:
                raise NumaTransportError(f"写不进去了：{error}") from error

    def _fail(self, error: Exception) -> None:
        if self._failure is None:
            self._failure = error
        with self._state_lock:
            slots = list(self._pending.values())
            self._pending.clear()
        for slot in slots:
            slot["error"] = self._failure
            slot["event"].set()


def free_port() -> int:
    """要一个当前空闲的本地端口（自测与假端点用）。"""
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def wait_until(predicate: Callable[[], bool], *, timeout: float = 30.0, interval: float = 0.05) -> bool:
    """轮询等一个条件成立；超时返回 False。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return False


def numa_args(repo_root: str, node: str | None = None) -> list[str]:
    """拼出启动 numa SDK 形态的命令行。"""
    exe = node or os.environ.get("NODE_EXE") or "node"
    return [exe, os.path.join(repo_root, "bin", "numa-sdk.cjs")]
