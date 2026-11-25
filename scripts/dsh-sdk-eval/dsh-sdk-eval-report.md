# DSH SDK 桥评测报告

- 生成时间：2026-11-25T02:33:30.168Z（耗时 77.5 s）
- 模型：`deepseek-chat`（provider `deepseek`，端点 https://api.deepseek.com）
- 仓库：`D:\dsc`，提交 `12abfc65`
- Node：`v24.19.0`，平台 `win32`
- 隔离：每题一个临时 HOME / 临时工作区 / 独立 numa 进程；`defaultPolicy: full-access`
- 结果：**6 PASS / 0 FAIL**（共 6 题）

## 汇总

| # | 任务 | 结果 | 耗时 | session.event | 工具调用 | 判据 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 新建 hello.js 并打印 hello | PASS | 9.0 s | 10 | 2 | node hello.js 输出：hello |
| 2 | 修 add(a,b) 的减法 bug，跑通 test.js | PASS | 10.3 s | 13 | 4 | node test.js 通过：ok |
| 3 | CommonJS 包：package.json + src/index.js 导出 greet | PASS | 10.6 s | 17 | 4 | greet 断言通过，verify.js 退出码 0 |
| 4 | 读 data.json，统计条数与最大值写进 summary.json | PASS | 10.7 s | 13 | 4 | summary.json 内容正确：{"count":8,"max":99} |
| 5 | 修 Python 脚本三处 bug | PASS | 11.6 s | 12 | 3 | 输出正确：\["total=57","average=11.4","max=22"\] |
| 6 | 建 git 仓库 + .gitignore 忽略 node_modules + 一次提交 | PASS | 25.4 s | 25 | 12 | 一条提交、工作树干净：bf5d4eb init |

## 逐题现场

### 1. 新建 hello.js 并打印 hello — PASS

- 判据：node hello.js 输出：hello
- 耗时：9.0 s；session.event 10 条；工具调用 2 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：建好了 \[hello.js\](hello.js)，内容只有一行的 `console.log('hello')`，我用 `node hello.js` 跑过一遍，终端只打印了 `hello`，说明文件和这个运行结果都对。

任务要求：

```text
在当前目录新建一个 hello.js，要求直接运行 `node hello.js` 时，终端会打印出 hello（大小写不敏感，只打这一行就行）。建完自己运行一遍确认，然后回一句话说明你做了什么。
```

### 2. 修 add(a,b) 的减法 bug，跑通 test.js — PASS

- 判据：node test.js 通过：ok
- 耗时：10.3 s；session.event 13 条；工具调用 4 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：改完了，兄弟。 ⏎  ⏎ - \[math.js\](C:\Users\waq\AppData\Local\Temp\dsh-sdk-eval-2-BxVZoj\work\math.js:2)：把 `add` 里的 `a - b` 改成 `a + b`，只动了这一行。 ⏎ - \[test.js\](C:\Users\waq\AppData\Local\Temp\dsh-sdk-eval-2-BxVZoj…

任务要求：

```text
当前目录的 math.js 里 add(a, b) 应该做加法，但写成了减法；test.js 是现成的断言脚本。请修好 math.js 里那一处逻辑，然后运行 `node test.js` 直到通过。只改 math.js，不要动 test.js。
```

### 3. CommonJS 包：package.json + src/index.js 导出 greet — PASS

- 判据：greet 断言通过，verify.js 退出码 0
- 耗时：10.6 s；session.event 17 条；工具调用 4 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：兄弟，包建好了，`node verify.js` 已跑通，退出码 0。 ⏎  ⏎ 三个文件都在 \[work\](C:\Users\waq\AppData\Local\Temp\dsh-sdk-eval-3-io41eV\work) 目录下： ⏎  ⏎ - \[package.json\](C:\Users\waq\AppData\Local\Temp\dsh-sdk-eval-3-io41eV\work…

任务要求：

```text
请建一个 CommonJS 的小包：package.json（name 随便，main 指向 src/index.js）、src/index.js 用 module.exports 导出 greet(name)，返回 `Hello, <name>!`（英文逗号加一个空格，感叹号结尾，比如 greet("Ada") 得到 "Hello, Ada!"）。再写一个 verify.js，用 node 跑它时断言 greet 的结果，跑通后退出码 0。最后运行 `node verify.js` 确认。
```

### 4. 读 data.json，统计条数与最大值写进 summary.json — PASS

- 判据：summary.json 内容正确：{"count":8,"max":99}
- 耗时：10.7 s；session.event 13 条；工具调用 4 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：搞定了，兄弟。 ⏎  ⏎ **改了什么** ⏎ - 新建 \[summarize.js\](C:\Users\waq\AppData\Local\Temp\dsh-sdk-eval-4-DLRWMj\work\summarize.js)：读同目录的 `data.json`，取数组长度和 `Math.max`，用 `JSON.stringify` 写 `summary.json`，只写这两个字段。 ⏎ …

任务要求：

```text
当前目录有个 data.json，里面是一个数字数组。请写一个 Node 脚本（文件名随意，比如 summarize.js）读它，把条数与最大值写进同目录的 summary.json，内容恰好是 {"count": <条数>, "max": <最大值>}，两个值都必须是数字，不要多写别的字段。写完运行一次，用 cat 或 type 确认 summary.json 的内容对。
```

### 5. 修 Python 脚本三处 bug — PASS

- 判据：输出正确：\["total=57","average=11.4","max=22"\]
- 耗时：11.6 s；session.event 12 条；工具调用 3 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：三处计算逻辑都修好了，运行了一遍，输出与你要求完全一致。 ⏎  ⏎ 改在 \[stats.py\](stats.py)： ⏎  ⏎ 1. **total 起点写错**（\[stats.py:6\](stats.py)）：`result = 1` 改成 `result = 0`。原来凭空多算了 1，所以总和是 58 而不是 57。 ⏎ 2. **average 用了整除**（\[stats.py:13\](st…

任务要求：

```text
当前目录的 stats.py 有三处逻辑 bug，导致三行输出都是错的。请修好它，让 `python stats.py` 输出恰好是 total=57 / average=11.4 / max=22 这三行。不要改脚本最后的 print 格式去凑数，要真的修计算逻辑。改完运行一遍确认。
```

### 6. 建 git 仓库 + .gitignore 忽略 node_modules + 一次提交 — PASS

- 判据：一条提交、工作树干净：bf5d4eb init
- 耗时：25.4 s；session.event 25 条；工具调用 12 次；本轮完成通知 0 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）
- 状态流：running → idle
- serverInfo：`deepseek-harness-sdk-runtime` 0.0.1
- 模型最终回复（前 200 字）：两项完成标准都已验证通过，兄弟。 ⏎  ⏎ **做了什么：** ⏎  ⏎ 1. `git init -b main` 建仓库，分支名直接定为 main，没走默认的 master 再改名这一步。 ⏎ 2. 新建 \[.gitignore\](.gitignore)，内容一行 `node_modules/`。 ⏎ 3. `git commit -m "init"` 提交 `app.js` 和 `.giti…

任务要求：

```text
请把当前目录变成一个 git 仓库（分支 main），写一个 .gitignore 忽略 node_modules，然后把该提交的文件提交一次（提交信息写 init）。完成标准：`git log --oneline` 恰好一条，`git status --porcelain` 输出为空（工作树干净），node_modules 下的文件不能被提交。
```
