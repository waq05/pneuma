# workflow（工作流）

一句话：`/workflow <目标>` 让模型把任务拆成 1–12 步计划，宿主在同一会话里逐步自动投递每一步 prompt，直到全部完成或用户停止。

## Model Experience（模型体验）

- 用户打 `/workflow <目标>`：命令不直接跑模型，而是提交一句 kickoff，要求模型先调 `workflow(action=start, title, goal, steps)` 提交计划（index.ts 的 `workflowKickoff`）。
- 注册工具 `workflow`（risk `read`）：`action=start` 校验并登记 1–12 步 `{ title, prompt }`（空步骤、缺 prompt、超长或总字数超限都抛错）；`status` / `stop` / `resume` 查看、中止与恢复（index.ts 的 `normalizeWorkflowPlan`、`workflowTool`）。工具只能在回合内调用，`action=resume` 不查 `isRunning` 也不抛「回合还在跑」，而是标记「本回合结束后恢复当前步」，由 turn-end 引擎真正投递；本回合正是当前步时只回一句「无需恢复」。
- 宿主把计划写进会话状态条目 `workflow`；本轮正常结束后，`dsc/turn-end` 引擎把第 1 步 prompt 以 `origin='notice'` 投进同一会话，每步正常结束再投下一步，最后一步完成后标 `completed`。引擎按会话记录「本进程投递的步骤下标」，turn-end 推进前校验这一回合确由 dispatch 发起，来源对不上（例如宿主重启后遗留的 `running`）只暂停、不跳步。
- 步骤 prompt 明写「这是宿主自动投递的步骤，不是用户新说的」，并要求只完成当前步、正常结束本轮；工具调用照常过审批、模式与沙箱守卫。
- 回合被打断转 `paused`（`/workflow resume` 重投当前步）；回合出错转 `failed`（同样可 resume）；`/workflow stop` 转 `cancelled`。
- 系统提示追加一段固定说明（order 45）：何时用 workflow 工具、不要一条回复模拟多步、不要假装已启动。

## Known Limitations（已知限制）

- 不执行脚本：不是 ZCode 的动态工作流（没有 TypeScript 脚本、独立子代理、产物目录或保存库）；步骤都在当前会话的同一上下文里串行执行，不能并行。
- 宿主重启不会自动续跑正在跑的工作流：启动恢复的当前会话与切到会话时的 `dsc/session-open` 都会对账，把没有 agent 在跑的 `running` 状态改为 `paused`（原因「宿主重启，当前步未完成」）；turn-end 推进前也会校验回合确由 dispatch 发起。用 `/workflow resume` 或工具 `workflow(action=resume)`（本回合结束后投递）重新投递当前步。
- 工作流运行中用户直接插话会进入同一会话的收件箱，可能和下一步的投递交错；要暂停请先打断或 `/workflow stop`。
- 同一会话同时只有一份工作流状态：再调 `action=start` 会覆盖前一份（不会自动停掉正在投递的旧步）。
- `/workflow` 标了 `duringTask: 'deny'`，回合跑动中不能执行控制命令（先打断或等结束）。

## 行与开关

- 行 id `workflow`，包名 `@pneuma/workflow`，order 276。
- resolution 是 overridable：profile 里同名的新版本可以覆盖它。
- 默认开：`cordis.patch.yml` 没有 `disabled`；`toggleable: true`。
- inject 六个服务：`session`、`commands`、`tools`、`agent`、`transcript`、`prompt`；provide `workflow`（`current` / `start` / `stop` / `resume`）。
- 命令 `/workflow` 标了 `shell: true`（进桌面 `/` 菜单与界面通道 `runUiCommand` 白名单）与 `label: '工作流'`。
