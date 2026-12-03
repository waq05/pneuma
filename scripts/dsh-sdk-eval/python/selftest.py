"""Python 客户端的自测：不需要模型 key，用仓库自带的假端点跑两个场景。

- S1：工作区内写文件（权限档 `full-access`）——验握手、投递、收口、patch 抓取；
- S2：工作区外写文件（权限档 `auto-edit`）——验客户端真的会应答 `approval/request`。
  这一条是官方 JS 客户端做不到的（它不注册反向请求处理器，审批必然 fail-closed）。

跑法：`python scripts/dsh-sdk-eval/python/selftest.py`；全过退出码 0，有失败 1，环境不就绪 2。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from numa_client import NumaClient, free_port, numa_args  # noqa: E402
from solve_patch import git, repo_patch  # noqa: E402

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FAKE_LLM = os.path.join(REPO_ROOT, "scripts", "_fake-llm.mjs")
NODE = os.environ.get("NODE_EXE") or shutil.which("node") or "node"

CONFIG = """default:
  provider: fake
  model: fake-chat
providers:
  fake:
    displayName: 自测假端点
    baseURL: http://127.0.0.1:{port}/v1
    apiKeyEnv: DSC_FAKE_KEY
    models:
      - id: fake-chat
        name: Fake Chat
        contextWindow: 128000
        maxTokens: 4096
"""


class FakeEndpoint:
    """一个 OpenAI 兼容的假端点进程：先回工具调用，被调用过工具之后回正文。"""

    def __init__(self, tool: dict[str, Any]) -> None:
        self.port = free_port()
        env = dict(os.environ)
        env["DSC_FAKE_LLM_PORT"] = str(self.port)
        env["DSC_FAKE_LLM_DELAY"] = "0"
        env["DSC_FAKE_LLM_TOOL"] = json.dumps(tool, ensure_ascii=False)
        self._proc = subprocess.Popen(  # noqa: S603
            [NODE, FAKE_LLM],
            cwd=REPO_ROOT,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 20
        import socket

        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.5):
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("假端点没起来")

    def close(self) -> None:
        self._proc.terminate()
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()


def make_repo() -> str:
    """建一个带基线提交的临时仓库。"""
    repo = tempfile.mkdtemp(prefix="numa-selftest-repo-")
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.email", "selftest@example.invalid")
    git(repo, "config", "user.name", "numa-selftest")
    with open(os.path.join(repo, "README.md"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("# demo\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "init", "-q")
    return repo


def make_home(port: int, policy: str) -> tuple[str, str]:
    """建一套隔离的 numa 配置。"""
    root = tempfile.mkdtemp(prefix="numa-selftest-home-")
    dsc = os.path.join(root, ".dsc")
    os.makedirs(dsc, exist_ok=True)
    with open(os.path.join(dsc, "config.yaml"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(CONFIG.format(port=port))
    with open(os.path.join(dsc, "settings.json"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps({"defaultPolicy": policy}) + "\n")
    return root, dsc


def run_case(*, tool: dict[str, Any], policy: str, prompt: str) -> tuple[dict[str, Any], NumaClient, str, str]:
    """跑一个场景，返回（现场统计、客户端、临时 home 根、仓库）。"""
    endpoint = FakeEndpoint(tool)
    home, dsc = make_home(endpoint.port, policy)
    repo = make_repo()
    env = dict(os.environ)
    env["HOME"] = home
    env["USERPROFILE"] = home
    env["DSC_HOME"] = dsc
    env["DSC_FAKE_KEY"] = "sk-selftest"
    approvals: list[dict] = []

    def on_approval(params: dict) -> dict:
        approvals.append(params)
        return {"outcome": "allowed-once"}

    client = NumaClient(
        numa_args(REPO_ROOT, NODE),
        cwd=repo,
        env=env,
        request_timeout=180.0,
        on_approval=on_approval,
    )
    try:
        client.start()
        handshake = client.initialize(cwd=repo, provider="fake", model="fake-chat")
        client.query("selftest-1", prompt)
        client.wait_idle("selftest-1", timeout=180.0)
        stats = {
            "server_name": (handshake.get("serverInfo") or {}).get("name", ""),
            "final_response": client.final_response(),
            "approvals": approvals,
            "notifications": client.notifications(),
            "patch": repo_patch(repo),
            "exit_code": client.close(),
            "stderr": client.stderr_tail,
        }
        return stats, client, home, repo
    finally:
        endpoint.close()


class ClientSelftest(unittest.TestCase):
    def test_workspace_write(self) -> None:
        """S1：工作区内写文件，走完整链路。"""
        repo_holder: dict[str, str] = {}
        stats: dict[str, Any]
        tool = {"name": "write", "arguments": {"path": "greeting.txt", "content": "hello from python client\n"}}
        stats, _client, home, repo = run_case(tool=tool, policy="full-access", prompt="新建 greeting.txt，内容写 hello from python client，写完回一句话。")
        try:
            self.assertEqual(stats["server_name"], "deepseek-harness-sdk-runtime", "握手身份不对")
            methods = [item.method for item in stats["notifications"]]
            self.assertIn("session.status", methods, "没收到状态通知")
            statuses = [item.params.get("status") for item in stats["notifications"] if item.method == "session.status"]
            self.assertIn("running", statuses)
            self.assertIn("idle", statuses)
            kinds = [
                item.params.get("event", {}).get("type")
                for item in stats["notifications"]
                if item.method == "session.event"
            ]
            self.assertIn("agent/inbox/spliced", kinds, "没收到入队回执")
            self.assertIn("assistant/message", kinds, "没收到规范助手消息")
            self.assertTrue(stats["final_response"] != "", "final_response 是空的")
            written = os.path.join(repo, "greeting.txt")
            self.assertTrue(os.path.exists(written), "文件没写出来")
            with open(written, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "hello from python client\n")
            self.assertIn("greeting.txt", stats["patch"], "patch 里没有新文件")
            self.assertEqual(stats["exit_code"], 0, "退出码不是 0")
            repo_holder["repo"] = repo
        finally:
            shutil.rmtree(home, ignore_errors=True)
            shutil.rmtree(repo, ignore_errors=True)

    def test_outside_write_needs_approval(self) -> None:
        """S2：工作区外写文件——客户端必须真的应答审批，工具才动得了。"""
        home, repo = "", ""
        tool = None
        try:
            # 目标路径在 home 下（工作区之外），先用占位再替换成真实路径。
            prefix = tempfile.mkdtemp(prefix="numa-selftest-outside-")
            target = os.path.join(prefix, "outside.txt")
            tool = {"name": "write", "arguments": {"path": target, "content": "approved once\n"}}
            stats, _client, home, repo = run_case(tool=tool, policy="auto-edit", prompt=f"把 approved once 写到 {target}，写完回一句话。")
            self.assertGreaterEqual(len(stats["approvals"]), 1, "没收到 approval/request 或客户端没应答")
            asked = stats["approvals"][0]
            self.assertEqual(asked.get("toolName"), "write", "审批请求里的工具名不对")
            self.assertTrue(os.path.exists(target), "放行之后文件仍然没写出来")
            self.assertEqual(stats["exit_code"], 0, "退出码不是 0")
            shutil.rmtree(prefix, ignore_errors=True)
        finally:
            if home:
                shutil.rmtree(home, ignore_errors=True)
            if repo:
                shutil.rmtree(repo, ignore_errors=True)


if __name__ == "__main__":
    # Windows 控制台默认是 cp936，中文会打成乱码；统一成 UTF-8。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
        except Exception:
            pass
    if not os.path.exists(os.path.join(REPO_ROOT, "bin", "numa-sdk.cjs")):
        print("[selftest] 找不到 bin/numa-sdk.cjs：先跑 `pnpm run build`", file=sys.stderr)
        raise SystemExit(2)
    unittest.main(verbosity=2)
