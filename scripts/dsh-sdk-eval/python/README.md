# Python 客户端（给 Python 写的评测框架用）

DeepSeek 官方只发布了 JS 客户端（npm 上的 `@deepseek-ai/dsh-sdk-client`），Python 版
runtime SDK 没发到 PyPI。这一份是照着协议自己写的，只依赖标准库。

| 文件 | 干什么 |
|---|---|
| `numa_client.py` | 客户端本体：起进程、握手、投递、收事件、应答审批与提问、干净退出 |
| `solve_patch.py` | 一道题跑一遍并产出 patch（命令行可直接用） |
| `selftest.py` | 无 key 自测，用仓库自带的假端点验两条链路 |

## 跑

```bash
# 自测（不需要 key）
python scripts/dsh-sdk-eval/python/selftest.py

# 解一道题，产出 patch
python scripts/dsh-sdk-eval/python/solve_patch.py \
  --repo /path/to/checkout --issue-file issue.txt \
  --provider deepseek --model deepseek-chat \
  --base-url https://api.deepseek.com --api-key-env DEEPSEEK_API_KEY \
  --out /tmp/pred.patch
```

需要先 `pnpm run build`（要 `lib/dsh-sdk.js` 与 `bin/numa-sdk.cjs`）。

接入的完整说明（JS 平台怎么接、Python 平台怎么接、共同限制）见
[docs/dsh-sdk-eval-integration.md](../../../docs/dsh-sdk-eval-integration.md)。

## 两条硬要求

1. **必须始终有线程在读 stdout**。管道缓冲区一满、子进程写不进去就阻塞，双方互等，
   症状是「偶尔卡死、没有任何报错」。所以读是独立线程，请求只等自己那一格信号。
2. **服务端会反向发请求**（`approval/request`、`user-question/ask`），客户端要应答。
   官方 JS 客户端恰恰没做这件事，所以用它时审批必然被拒、只能用 `full-access` 权限档。
   这一份能应答，所以「审批 → 放行 → 工具执行」整条链路可用。
