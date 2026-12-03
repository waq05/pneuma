"""把 SWE-bench Verified 从 hf-mirror 抓下来，转成一份 JSONL 供 `harness.py` 用。

为什么绕这一道：`huggingface.co` 与 `datasets-server.huggingface.co` 在这台机器上连不上，
`hf-mirror.com` 通。数据集原文件是 parquet，读它要 pyarrow，而仓库自带的 Python 没有
pyarrow——所以只在**这一步**用 pyarrow，转成 JSONL 之后 `harness.py` 全程标准库。

用法：

    python fetch_dataset.py                    # 默认写 data/verified.jsonl
    python fetch_dataset.py --force            # 重新下载
    python fetch_dataset.py --dataset SWE-bench/SWE-bench   # 换数据集

装 pyarrow：`python -m pip install pyarrow`（一次性）。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
# 数据落在仓库外面。为什么不放 `swe/data/`：排版闸门会按目录树扫全仓（不认 .gitignore），
# 一道题的仓库副本就有六七千个文件，三十道题直接把闸门刷成几十万条问题。
# 位置可换：`--out` 指哪儿写哪儿，`harness.py` 用 `--data` 指同一个根。
DEFAULT_DATA = os.path.join(
    os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'numa-swe-eval'
)
DEFAULT_OUT = os.path.join(DEFAULT_DATA, 'verified.jsonl')
MIRROR = "https://hf-mirror.com"
PARQUET_CANDIDATES = ("data/test-00000-of-00001.parquet", "default/test-00000-of-00001.parquet")


def download(url: str, dest: str) -> None:
    """下文件。先试 curl，再试 urllib。

    先 curl 不是因为偏好：这台机器的 Python 自带 CA 不认 codeload/hf 的部分证书链
    （`unable to get issuer certificate`），curl 走 Windows 证书库就没这个问题。
    """
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    curl = subprocess.run(
        ["curl.exe", "-sSL", "--fail", "--retry", "3", "-o", dest, url],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800, check=False,
    )
    if curl.returncode == 0 and os.path.getsize(dest) > 1000:
        return
    with urllib.request.urlopen(url, timeout=1800) as response, open(dest, "wb") as handle:
        handle.write(response.read())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="下载 SWE-bench 数据集并转成 JSONL")
    parser.add_argument("--dataset", default="SWE-bench/SWE-bench_Verified")
    parser.add_argument("--out", default=DEFAULT_OUT)
    parser.add_argument("--force", action="store_true", help="已存在也重新下载")
    args = parser.parse_args(argv)

    try:
        import pyarrow.parquet as pq
    except ImportError:
        print("缺少 pyarrow：python -m pip install pyarrow", file=sys.stderr)
        return 2

    if os.path.exists(args.out) and not args.force and os.path.getsize(args.out) > 1000:
        count = sum(1 for _ in open(args.out, encoding="utf-8"))
        print(f"{args.out} 已存在（{count} 道题），要重新下载加 --force")
        return 0

    parquet = os.path.join(os.path.dirname(args.out), f"{args.dataset.replace(chr(47), chr(95)*2)}.parquet")
    if args.force or not os.path.exists(parquet):
        last: Exception | None = None
        for name in PARQUET_CANDIDATES:
            url = f"{MIRROR}/datasets/{args.dataset}/resolve/main/{name}"
            try:
                print(f"下载 {url}")
                download(url, parquet)
                break
            except Exception as error:  # noqa: BLE001 - 换下一个候选路径
                last = error
                print(f"  失败：{error}", file=sys.stderr)
        else:
            raise SystemExit(f"两个候选路径都下不到：{last}")

    table = pq.read_table(parquet)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    rows = table.to_pylist()
    with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
        for row in rows:
            # parquet 里 FAIL_TO_PASS / PASS_TO_PASS 是 list，个别版本是 JSON 字符串，
            # 统一成 list 再落盘，下游就不用再猜了。
            for key in ("FAIL_TO_PASS", "PASS_TO_PASS"):
                value = row.get(key)
                if isinstance(value, str):
                    row[key] = json.loads(value)
            handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    by_repo: dict[str, int] = {}
    for row in rows:
        by_repo[row["repo"]] = by_repo.get(row["repo"], 0) + 1
    print(f"写出 {len(rows)} 道题到 {args.out}")
    for repo, count in sorted(by_repo.items(), key=lambda item: -item[1]):
        print(f"  {count:4d}  {repo}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
