/**
 * 记忆做梦器（memory-dream）的集成探针（M1～M4，2026-11-23）。
 *
 * **为什么要有它**：`src/packages/memory-dream/tests/dream.test.mjs` 只钉纯逻辑
 * （节拍器闸门、提示词文本），起不了真会话、发不了真请求、写不了 `~/.dsc`。而这个功能的
 * 主要产出恰好都在那些「真」的部分：一轮做梦会建会话、落账本、记用量、按用户活动被
 * 打断。只靠包级测试的话，「插件的接线断了」（事件没订阅、白名单接错、预算没记账）不会红。
 *
 * 与包级测试的分工：这里**不重测** `DreamScheduler` 的闸门分支与提示词字符串，只钉
 * 「拨动真插件之后，磁盘与模型侧到底发生了什么」。设计依据是
 * `docs/memory-design-detail.md` §2（时序、闸门、白名单）、§5.4（`.dreams.json` 形状）、
 * §8（要断言的 10 条），以及 M1 复审后三个修复提交（`bbc764be` / `ccb0d60d` / `36a81978`）
 * 的回归面。
 *
 * 断言清单（1～10 对应设计文档 §8，11～15 是修复回归与边界补充，16～20 钉 M2 的
 * 主回合降频与待沉淀队列语义，21～31 钉 M3 的核对候选、判定与出处台账，32～37 钉
 * M4 的指针降级——候选、落地、拒收矩阵、不覆盖/幂等、回归、近失指针）：
 *   1. `dsc/turn-end` 之后推进假时钟到 `idleMs`，真跑一轮；`.dreams.json` 的 `count` 变 1；
 *   2. dream 会话文件落在 `$DSC_HOME/memory/dreams/`，首行 `meta.cwd` 等于工作区路径；
 *   3. 模型侧收到的系统提示含做梦指令（四步做法）与候选条目原文；
 *   4. 发给模型的工具名集合恰好等于白名单（`runner.ts:216` 的常量：memory /
 *      session_search / read / grep，共 4 个；M1 还没有 wiki）；
 *   5. 白名单外的工具调用被拒、理由写进工具结果（部分断言：正常接线下令牌表已经先过滤，
 *      实测走「未知工具」分支；另用 `gateAs` 桥接把真名递到守卫，钉住 `deny` 理由）；
 *   6. 有 `usage` 时 `$DSC_HOME/usage/usage.jsonl` 多一行，且 `sid` 是 dream 会话 id；
 *   7. `dsc/turn-start` 到达后 dream agent 被取消，账本记 `aborted`、不占当日轮次、推进收尾时刻；
 *   8. `$DSC_HOME/memory/dreams/` 超过 30 个文件时最旧的被删，正在写的这条还在；
 *   9. `dsc/agent-status` 报 working 时到点不触发；
 *  10. 当天 `count` 到 `dreamMaxPerDay` 后不再触发；
 *  11. M6-B2 审批真实语义：`writeApproval` 开着时做梦轮「只出报告、不落盘」——工具回话含
 *      「写审批开着」/「只出报告」；`MEMORY.md` 字节与条目、待沉淀队列条数都不变；
 *      `approval.calls` 仍为 0（旧语义是「做梦轮静默跳过审批落盘」，M6 起不再静默写）。
 *      对照：同一配置下主回合 `feedback` 直写仍弹 1 次审批并成功落盘；做梦会话自己的
 *      `dsc/agent-status{state:'awaiting-approval'}` 不进忙集合（`memory-dream/index.ts:274-278`），
 *      下一轮还能起；
 *  12. 失败路径也一定调 `endDream`（`runner.ts:265-291` 的三条结算路径），且进程内
 *      `running` 锁已释放、下一轮 `/dream now` 不被拒；
 *  13. 日志截断时 `.lock` 锚点随 `.jsonl` 一起回收，老版本留下的孤儿锁被清（`runner.ts:126-163`）；
 *  14. 做梦会话连续写失败不污染普通会话的连续失败计数（`memory/index.ts:381`、`:653`、`:744-748`）；
 *      这条与降频策略无关，显式关掉 `feedbackOnly` 以免写入被排队；
 *  15. 做梦边界（`memory/index.ts:459-504` 的 `dreamBoundaryOf`）：M2 起做梦轮禁「队列外」
 *      `add`（队列内的 `add` 见第 19 条），`replace`/`remove` 只准动开工快照
 *      （`beginDream` 时的 `cells[].text`）里唯一命中的条目；快照外条目拒改、快照内条目
 *      可改、被拒的 `add` 没有进队列。这条验的是边界本身，所以 `writeApproval` 显式关掉
 *      （M6 语义下开着就只出报告，走不到「快照内放行并落盘」的后半段，见第 11 条）；
 *  16. 主回合 `add` 一条 `fact` 进待沉淀队列：回话含「待沉淀队列」、正文进 `.pending.json`、
 *      记忆条目数不变（没落盘）；连撞 3 条之后第 4 条照样入队，且回话不出现失败熔断话术
 *      （策略入队不碰 `failedWrites`，`memory/index.ts:602-629`）；
 *  17. 三条直写通道还在：`feedback`、`remove`、用户明确说「记住」的 `explicit` 轮次都直接
 *      落盘、队列不增（`memory/index.ts:610-629`；`explicit` 靠假 ctx 的
 *      `agent.sessionById` 交回会话消息）；
 *  18. 队列三条硬约束经真插件暴露：上限 200 且淘汰最老的、同正文去重留最新、超过 30 天剔除
 *      （`memory-pending.ts:89-103` 的 `normalizePending`）；
 *  19. 做梦端到端消化队列：`beginDream` 把队列发给模型，`add` 命中后真落盘并从队列删掉，
 *      没命中的留着；系统提示含【待沉淀队列】段与两条正文，不含内部 id
 *      （`memory-dream/prompt.ts:55-60`、`memory/index.ts:665-667`）；
 *  20. 自动复盘默认关（`memory.ts:110-111` 的 `reviewEnabled: false`）：配置读出 false，
 *      用户发言满 `reviewEveryTurns` 轮也不起复盘；显式开 true 后节拍器能触发
 *      （`memory/index.ts:1272-1281`）。
 *  21. M3 核对候选（`memory-verify.ts:235-307` 的 `verifyCandidates`，`index.ts:1130-1140`
 *      调它）：真 `beginDream` 返回的 `candidates` 把「陈旧 / 死重 / 新鲜」三条各归一类，
 *      条目多时最多给 5 条；系统提示出现【核对候选】段与候选正文，且**不含**候选内部 key
 *      （`memory-dream/prompt.ts:64-72`、`:103-105` 的渲染口径）；
 *  22. 合法 quote 的 `corrected` 走到底：条目正文在磁盘上换成新正文、`.verify.json` 的
 *      entries/history 都有记录、`.origin.json` 把改后的新条目记成 `dream` 写的，
 *      这一轮 `endDream` 的计数进 `.dreams.json` 的 `verdicts`，`/dream list` 能看到
 *      （`index.ts:733-819`、`:1142-1155`；`runner.ts:325-342`）；
 *  23. `corrected` 的 `quote` 不在新正文里 → 回执拒绝，记忆文件 / `.usage.json` /
 *      `.origin.json` 一个字节都不动，`.verify.json` 不创建、账本不留 `verdicts`；
 *  24. 越界与归档：对「开工快照里有、但不是这一轮候选」的条目 `replace` / `remove` 都被
 *      拒并列出候选正文（`index.ts:611-621`）；对候选条目 `remove` 放行，原条目进这一格的
 *      `.archive.md`（`index.ts:1053-1058`）；
 *  25. `confirmed` 不改盘、账本计数 +1；同一 `key` 在 7 天冷却期内不再进下一轮
 *      `beginDream` 的候选，假钟推过 8 天又进（`memory-verify.ts:286-288` 的冷却口径）；
 *  26. 核对判定的作用域与互斥：非做梦会话调 `verdicts` 被拒；做梦会话同时给
 *      `operations` / `verdicts`（或 `action` / `verdicts`）被拒，单给 `verdicts` 才走到
 *      候选校验（`index.ts:918-921`、`:695-700`）。
 *  27. 复审 R1 回归：真实 `.usage.json` 形状（未引用条目是 `{count:0,last:0,injected:N}`）
 *      下，`injected>=3` 的条目算 dead-weight（不是 stale）、`injected:0` 且无出处的算
 *      stale、`injected:1` + 1 小时内出处的算 fresh；三类各 1 条
 *      （`memory-verify.ts` 的分类顺序改成 dead-weight → stale → fresh，`lastRef` 不再
 *      拿 `usage.last` 冒充「最后动过」）；
 *  28. 复审 R2 回归：同一格里「A 是 B 的子串」时，`verdicts` 用短条**整条正文**全等能
 *      判定成功（不再「命中多条」）；用两条共有的片段则被拒，回执提示「请用整条候选正文
 *      （全等）再写一次」（`index.ts` 的 `runVerdicts` 先全等再子串）；
 *  29. 复审 R2 回归：global 与 workspace 各一条**完全同正文**时，`verdicts` 不带 `target`
 *      被拒并列出涉及的格子；带 `target: 'workspace'` 只判 workspace 那条，global 那条
 *      仍在、`.verify.json` 只记 workspace 的 key。
 *  30. 复审建议：corrected 的 `newKey` 回归——`content` 自带类型前缀（落盘后是双前缀）时，
 *      `.verify.json` 的 entries 记的是**落盘后正文**的指纹，而不是把 `content` 再剥一层
 *      前缀算出来的错位 key（`index.ts` 的 `newKeyOf` 从落盘结果里按正文全等取）。
 *  31. 复审建议：`verdicts` 的 `target` 别名——`project` 映射到 `global` 能判定成功；
 *      非法值（如 `wiki`）被拒且回执写明可选值（`aliasOf`，`index.ts` 的 `runVerdicts`）。
 *  32. M4 降级候选：一格用到 ≥90% 且里面有一条 ≥200 字长条目时，下一轮真 `beginDream`
 *      的 `candidates` 出现 `reason=demote` 并排在最前；做梦系统提示带「可降级成指针」
 *      与降级做法（指针格式、`quote` 同摘要、正文搬进 notes/），且不泄漏候选内部 key
 *      （`memory-verify.ts:270-296`、`memory-dream/prompt.ts:35-40`、`:119-121`）；
 *  33. M4 降级落地：对 demote 候选走 `verdicts` 的 `corrected`，`content` 写成
 *      `详见 notes/<slug>.md —— 摘要`、`quote` 同摘要 → 成功；记忆格子里原来的长正文
 *      只剩一行带类型前缀的指针、`~/.dsc/memory/notes/<slug>.md` 逐字等于旧正文、
 *      假模型在同一轮里用 `read` 能取回原文；`.verify.json` 的 corrected 记在指针正文的
 *      指纹上（`memory.ts:427-461`、`:521-528`、`index.ts:822-888`）；
 *  34. M4 拒收矩阵：摘要不是原文子串 / 旧正文 <200 字 / 未到降级线 / `详见 wiki/x.md` 各拒一条，
 *      回执说出原因，且记忆文件与 notes 目录一个字节都没变；M5 起 `详见 wiki/<slug>.md` 的语义
 *      分两路（brief §11 W7）：页**不存在** → 仍拒且回执写「还不存在」；页**存在**（测试里用
 *      `memory-wiki` 存储层在临时 HOME 建一页）→ 放行：记忆条目换成指针行、wiki 页字节不变、
 *      旧正文逐字备份进 `notes/<slug>.md`；
 *  35. M4 不覆盖与幂等：同 slug 已有**不同**内容 → 拒收（绝不覆盖），memory 与 notes 都
 *      不变；同 slug 同内容 → 幂等成功（notes 不被改写，格子换成指针行）；
 *  36. 回归：M4 改动后既有 1～31 条断言仍全绿（含 M1/M2/M3 的候选边界、verdicts、台账）。
 *  37. M4 近失指针拒收与正向不误伤（复审 R1）：对 demote 候选经 `verdicts` 的 `corrected`
 *      写近失指针（单破折号 `—`、大写 `Notes/`）都回「格式没对上」+ 正确格式提示，
 *      记忆文件字节不变、notes/ 下不建文件；反向对照：普通条目正文以「详见 docs/xxx.md」
 *      开头（不是 notes/wiki）照常改写成功，证明近失守卫没有过宽（`memory.ts:464-475`）。
 *
 * 三条实现上的硬要求：
 *   - **临时 DSC_HOME**：`core/path-policy.ts:20` 在模块加载时读一次 `DSC_HOME`，
 *     所以必须在**任何 lib 产物被 import 之前**设好；全程不碰真实 `~/.dsc`；
 *   - **假时钟 + 假定时器**：插件的节拍器直接调全局 `setTimeout` 与 `Date.now()`，
 *     没有从配置注入定时器的缝。这里在挂载插件前替换 `globalThis.setTimeout` /
 *     `clearTimeout` / `Date.now`，用 `advance(ms)` 手动推进，不真等 10 分钟；
 *     探针自己的等待一律用替换前保存的真定时器；
 *   - **一条断言挂了不拖死后面**：每条断言各自 try/catch，按退出码收口。
 *
 * 前置：`pnpm run build`（本探针 import 的是 `lib/` 下的编译产物）。
 * 单独跑：`node scripts/memory-dream-test.mjs`
 *
 * @module dsc/scripts/memory-dream-test
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { mountPlugin } from './_testkit.mjs'

/* ────────────────────────────────────────────────────────────────────────────
 * 一、临时现场与假时间
 * ──────────────────────────────────────────────────────────────────────────── */

// 临时的家必须比第一个 lib import 更早设好：`DSC_HOME` 在 path-policy 模块加载时被读进常量。
const tmpRoot = mkdtempSync(join(tmpdir(), 'dsc-memory-dream-'))
process.env.DSC_HOME = join(tmpRoot, '.dsc')
const dscHome = process.env.DSC_HOME
/** 这一轮「工作区」：探针自己的临时目录，不指向真实仓库，免得梦里白跑 git。 */
const workspace = join(tmpRoot, 'ws')
mkdirSync(workspace, { recursive: true })

/** 临时 DSC_HOME 下的路径。 */
const homePath = (...parts) => join(dscHome, ...parts)

// 被测记忆包的真实产物：探针要按**同一把尺子**算条目指纹（`.usage.json` 的键）、拿三格
// 与归档文件的路径。必须是「设完临时 DSC_HOME 之后」的动态 import——`core/path-policy.ts:20`
// 在模块加载时把主目录读进常量，静态 import（会被提升到文件最前面）会把路径指到真实 `~/.dsc`。
const memoryLib = await import('../lib/packages/memory/memory.js')
const originLib = await import('../lib/packages/memory/memory-origin.js')
// M4 的指针口径（notes 目录、指针拼装）也直接从被测产物取，不在探针里另抄一份。
const demoteLib = await import('../lib/packages/memory/memory-demote.js')
// M5 起 `详见 wiki/<slug>.md` 只在页真的存在时放行：第 34 条要用存储层在临时 HOME 里建页，
// 页面路径也按被测包的 `wikiFileOf` 算（不在探针里另抄工作区键的折名规则）。
const wikiLib = await import('../lib/packages/memory/memory-wiki.js')

// 假时钟：从 2026-11-23 上午 10 点起，跨场景手动推进。它只影响「做梦器看到的现在」，
// 探针自己的超时判定一律用替换前保存的 `realNow()`。
const clock = { now: new Date(2026, 10, 23, 10, 0, 0).getTime() }
const fakeTimers = new Map()
let fakeTimerSeq = 0
/** 定时器回调抛出的错（真插件不该抛；抛了说明接线有问题，断言要红）。 */
const timerErrors = []
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realNow = Date.now.bind(Date)
const realDelay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))

// 全局替换：插件的节拍器与单轮墙钟都会走到这里（`scheduler.ts` 的 defaultSetTimer）。
globalThis.setTimeout = (callback, ms, ...args) => {
  fakeTimerSeq += 1
  fakeTimers.set(fakeTimerSeq, { at: clock.now + Math.max(0, Number(ms) || 0), callback, args })
  // 定时器句柄要带 `unref()`：插件与 runner 都会调它，这正是「后台计时不拖住进程」的写法。
  return { __fakeTimer: true, id: fakeTimerSeq, unref() {}, ref() {} }
}
globalThis.clearTimeout = (handle) => {
  if (handle !== null && typeof handle === 'object' && handle.__fakeTimer === true) fakeTimers.delete(handle.id)
}
Date.now = () => clock.now

/** 空跑几轮微任务：定时器回调里起的异步链（startDream → runDream）要往前走一段。 */
async function drainMicrotasks() {
  for (let round = 0; round < 30; round += 1) await Promise.resolve()
}

/** 把假时钟推进 `ms`，按到点顺序触发所有假定时器（回调里新挂的也一并处理）。 */
async function advance(ms) {
  const target = clock.now + ms
  for (let step = 0; step < 1000; step += 1) {
    let next = null
    for (const [id, timer] of fakeTimers) {
      if (timer.at <= target && (next === null || timer.at < next.timer.at)) next = { id, timer }
    }
    if (next === null) break
    fakeTimers.delete(next.id)
    clock.now = Math.max(clock.now, next.timer.at)
    try {
      next.timer.callback(...next.timer.args)
    } catch (error) {
      timerErrors.push(error)
    }
    await drainMicrotasks()
  }
  clock.now = Math.max(clock.now, target)
  await drainMicrotasks()
}

/** 本机时区的 `YYYY-MM-DD`（与 `scheduler.ts` 的 `localDayKey` 同口径，探针不 import 它）。 */
function localDayKey(ms) {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/* ────────────────────────────────────────────────────────────────────────────
 * 二、磁盘与 await 小工具
 * ──────────────────────────────────────────────────────────────────────────── */

/** 清掉上一场留在临时家里的记忆与用量（每场一条独立账）。文件被占时重试几次。 */
function resetHome() {
  for (const rel of ['memory', 'usage']) {
    try {
      rmSync(homePath(rel), { recursive: true, force: true, maxRetries: 6, retryDelay: 25 })
    } catch {
      // 删不掉就留着：本场的断言只认自己的账本记录，不依赖目录为空
    }
  }
}

/** 读账本；不存在/坏掉返回 null（探针据此判断「还没记过账」）。 */
function readLedger() {
  try {
    return JSON.parse(readFileSync(homePath('memory', '.dreams.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 直接写一份账本（第 10 条要预置「今天已跑满」的预算）。 */
function writeLedger(ledger) {
  mkdirSync(homePath('memory'), { recursive: true })
  writeFileSync(homePath('memory', '.dreams.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

/** 把 jsonl 文本拆成记录；坏行折成 `{ type: 'broken' }` 而不是抛出。 */
function parseJsonl(text) {
  return text
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { type: 'broken', line }
      }
    })
}

/** `$DSC_HOME/memory/dreams/` 下的 dream 会话文件（只看 `.jsonl`，`.lock` 不算）。 */
function listDreamFiles() {
  try {
    return readdirSync(homePath('memory', 'dreams')).filter((name) => name.endsWith('.jsonl')).sort()
  } catch {
    return []
  }
}

/** `$DSC_HOME/memory/dreams/` 下的锁锚点（`<日志名>.lock`；`core/os-lock.ts` 刻意不删它）。 */
function listLockFiles() {
  try {
    return readdirSync(homePath('memory', 'dreams')).filter((name) => name.endsWith('.lock')).sort()
  } catch {
    return []
  }
}

/** 用量日志的行（文件可能还不存在）。 */
function readUsageRows() {
  try {
    return parseJsonl(readFileSync(homePath('usage', 'usage.jsonl'), 'utf8'))
  } catch {
    return []
  }
}

/**
 * `$DSC_HOME/memory/workspaces/` 下唯一的工作区目录。
 *
 * 队列文件落在「按 cwd 折出来的键」目录里（`memory-pending.ts:43-45`），探针不重复实现
 * `workspaceKey` 的折名规则（那等于把被测代码抄一份），改从真实产物反查：每场都先
 * `resetHome()`，所以这里最多只有一个目录；有写入之后它一定存在。
 */
function workspaceMemoryDir() {
  const base = homePath('memory', 'workspaces')
  if (!existsSync(base)) return null
  const dirs = readdirSync(base).filter((name) => existsSync(join(base, name)))
  assert.ok(dirs.length <= 1, `workspaces 下应只有一个工作区目录，实际 ${dirs.join(', ')}`)
  return dirs.length === 0 ? null : join(base, dirs[0])
}

/** 队列条目（`.pending.json` 的 `items`）；文件不存在/坏掉/还没建目录都返回 null。 */
function readPendingItems() {
  const dir = workspaceMemoryDir()
  if (dir === null) return null
  try {
    const raw = JSON.parse(readFileSync(join(dir, '.pending.json'), 'utf8'))
    return Array.isArray(raw?.items) ? raw.items : null
  } catch {
    return null
  }
}

/** 队列条目数：没文件等于 0 条（与 `memory-pending.ts` 的「读不到当空队列」同口径）。 */
function pendingCount() {
  return readPendingItems()?.length ?? 0
}

/** 直接覆盖写整份队列，造第 18 条要预置的 205 条 / 同正文 / 31 天前条目。 */
function writePendingItems(items) {
  const dir = workspaceMemoryDir()
  assert.ok(dir !== null, '工作区目录还没建出来，没法预置队列（先用真插件入队一条或写一条记忆）')
  writeFileSync(join(dir, '.pending.json'), `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8')
}

/** 手造一条队列项：形状对齐 `memory-pending.ts:48-63` 的 `isPendingItem` 校验口径。 */
function pendingItemOf(id, content, at, target = 'workspace', type = 'fact') {
  return { id, at, target, type, content, sessionId: 'probe-user-session', reason: 'write-policy' }
}

/* ── M3 台账与三格文件的直读小工具（第 21～26 条用） ───────────────────────── */

/** 读一个文件原文；不存在 / 读不到返回 null（用于「字节一个都没变」的比对）。 */
function readFileOrNull(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** 读一份 JSON 台账；不存在 / 坏掉返回 null。 */
function readJsonOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** `.verify.json` 的读数（M3 核对台账；不存在时 null）。 */
function readVerifyLedger() {
  return readJsonOrNull(homePath('memory', '.verify.json'))
}

/** `.origin.json` 的读数（M3 出处台账；不存在时空表）。 */
function readOrigins() {
  return originLib.readOrigins()
}

/** 三格某一格的磁盘原文（用被测包的路径口径；不存在时 null）。 */
function memoryFileText(target) {
  return readFileOrNull(memoryLib.memoryFileOf(target, workspace))
}

/** 某一格的 `.archive.md` 原文（不存在时 null）。 */
function archiveTextOf(target) {
  return readFileOrNull(memoryLib.archiveFileOf(target, workspace))
}

/** 写 `.usage.json`（第 21 条造「死重」、第 24 条造「已引用过」的条目）。 */
function writeUsage(usage) {
  mkdirSync(homePath('memory'), { recursive: true })
  writeFileSync(homePath('memory', '.usage.json'), JSON.stringify(usage), 'utf8')
}

/**
 * 磁盘上某条正文的条目指纹：直接调被测包的 `entryUsageKey`，不在这里重抄 sha1 口径，
 * 免得实现改了而探针还在用旧算法「自证」。
 */
function keyOf(target, text) {
  const entries = memoryLib.splitEntries(memoryFileText(target) ?? '')
  const entry = entries.find((item) => memoryLib.entryText(item) === text)
  assert.ok(entry !== undefined, `磁盘 ${target} 格里找不到正文「${text}」的条目`)
  return memoryLib.entryUsageKey(target, entry)
}

/**
 * 用 node:crypto **独立**算条目指纹（`entryUsageKey` 的口径：`sha1('<target>\u0000<正文>')`
 * 前 16 位）。第 22/30 条的 newKey 回归专用：要钉的是「实现记下来的指纹是不是这把尺子」，
 * 借被测函数来算等于自己证明自己。
 *
 * 注意传进来的必须是**落盘后条目的正文**（`entryText` 剥掉一层类型前缀之后的那份）。
 */
function sha1Key(target, text) {
  return createHash('sha1').update(`${target}\u0000${text}`).digest('hex').slice(0, 16)
}

/* ── M4 指针降级：notes 目录直读与降级现场（第 32～35 条用） ───────────────── */

/** `~/.dsc/memory/notes/` 的现状：文件名 → 原文；目录不存在时返回 null。 */
function notesSnapshot() {
  const dir = demoteLib.notesDir()
  if (!existsSync(dir)) return null
  const out = {}
  for (const name of readdirSync(dir).sort()) out[name] = readFileOrNull(join(dir, name))
  return out
}

/** 第 32～35 条共用的降级 slug（中文 + 短横线，合法形状本身也顺带用上了）。 */
const DEMOTE_SLUG = 'm4-pnpm-构建口径'

/**
 * 第 32～35 条共用的降级现场参数：一条 ≥200 字的长条目（feedback）+ 一条短的垫额度条目，
 * 两条加起来正好把 workspace 这一格顶到降级线之上。
 *
 * 上限不是写死的：按两条落盘后的 `usedChars` 反算，保证 `used / limit` 落在 [90%, 100%)；
 * 这样改探针文案时不会因为字数变化而莫名其妙掉到线下（掉到线下时 {@link mountDemoteScene}
 * 会直接抛，不会让断言「静默通过」）。
 */
function demotePlan() {
  const summary = '本仓库构建必须先跑 build 再跑 check'
  let longBody = `${summary}（长条目细节）：`
  while (longBody.length < 240) {
    longBody +=
      '本仓库必须先跑 pnpm run build 再跑 pnpm run check，桌面端补 pnpm --dir desktop typecheck，发布前跑 node scripts/check-core.mjs，任何一条门禁红了都不许提交。'
  }
  const filler = '垫额度短条目：提交前先跑门禁'
  const longType = 'feedback'
  const stored = [memoryLib.formatEntry(longType, longBody), memoryLib.formatEntry('fact', filler)]
  const used = memoryLib.usedChars(stored)
  return {
    summary,
    longBody,
    filler,
    longType,
    stored,
    used,
    limit: Math.floor(used / 0.92),
    slug: DEMOTE_SLUG,
    pointer: demoteLib.pointerText(DEMOTE_SLUG, summary),
  }
}

/**
 * 按 {@link demotePlan} 的现场挂真 memory 插件，并把长条目与垫额度条目写进去。
 *
 * 返回 `{ mem, plan, cell, percent }`：`percent` 是写完之后的额度占用百分比，直接进断言
 * 的结论行，好让报告自己就能说明「现场确实在线上」。
 */
async function mountDemoteScene(options = {}) {
  const plan = demotePlan()
  const memoryConfig = { feedbackOnly: false, workspaceLimit: plan.limit, ...(options.memoryConfig ?? {}) }
  const mem = await mountMemory({ config: memoryConfig })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const seeded = mem.service.write(
    [
      { target: 'workspace', action: 'add', type: plan.longType, content: plan.longBody },
      { target: 'workspace', action: 'add', type: 'fact', content: plan.filler },
    ],
    workspace,
  )
  assert.equal(seeded.ok, true, `探针：降级现场的两条种子应写入成功，实际 ${JSON.stringify(seeded)}`)
  const cells = mem.service.cells(workspace)
  const cell = cells.find((row) => row.target === 'workspace')
  assert.equal(cell?.limit, plan.limit, `探针：workspaceLimit=${String(plan.limit)} 应生效，实际 ${String(cell?.limit)}`)
  const percent = ((cell?.used ?? 0) / (cell?.limit ?? 1)) * 100
  assert.ok(
    percent >= 90 && percent < 100,
    `探针：降级现场应落在 [90%, 100%)，实际 ${percent.toFixed(1)}%（used=${String(cell?.used)} / limit=${String(cell?.limit)}）`,
  )
  // 同一份参数也要与长条目字数对齐，否则「长条目够不够 200 字」这条前提就假了。
  assert.ok(
    plan.longBody.length >= demoteLib.DEMOTE_MIN_CHARS,
    `探针：长条目应 ≥ ${String(demoteLib.DEMOTE_MIN_CHARS)} 字，实际 ${String(plan.longBody.length)} 字`,
  )
  assert.ok(plan.longBody.includes(plan.summary), '探针：指针摘要必须是长条目的子串')
  return { mem, plan, cell, percent }
}

/** dream 会话文件写完了没有：能读到、末行完整、每行都是合法 JSON。 */
function dreamFileReady(file) {
  if (typeof file !== 'string' || file === '' || !existsSync(file)) return false
  try {
    const text = readFileSync(file, 'utf8')
    if (!text.endsWith('\n')) return false
    const rows = parseJsonl(text)
    return rows.length > 0 && rows.every((row) => row.type !== 'broken')
  } catch {
    return false
  }
}

/** 轮询到条件成立；超时抛出一条能贴进报告的错。 */
async function waitFor(label, predicate, timeoutMs = 15_000, intervalMs = 25) {
  const deadline = realNow() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      const value = predicate()
      if (value !== false && value !== undefined && value !== null) return value
    } catch (error) {
      lastError = error
    }
    if (realNow() >= deadline) {
      const detail = lastError === null ? '' : `：${lastError instanceof Error ? lastError.message : String(lastError)}`
      throw new Error(`等不到${label}（${String(timeoutMs)}ms 超时）${detail}`)
    }
    await realDelay(intervalMs)
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * 三、假宿主：事件总线、模型、记忆服务、工具表
 * ──────────────────────────────────────────────────────────────────────────── */

/** 假 ctx 的事件面：`_testkit` 的 fake ctx 没有 cordis 的 on/emit，这里补上并按名分发。 */
function createEventBus() {
  const listeners = new Map()
  const notices = []
  return {
    notices,
    on(name, handler) {
      const set = listeners.get(name) ?? new Set()
      set.add(handler)
      listeners.set(name, set)
      return () => set.delete(handler)
    },
    emit(name, payload) {
      if (name === 'dsc/notice') notices.push(String(payload))
      for (const handler of [...(listeners.get(name) ?? [])]) handler(payload)
    },
  }
}

/** 假路由：真实字段齐了才不会被 loop 判成「端点没配」。 */
const ROUTE = { api: 'probe-api', baseUrl: 'http://127.0.0.1:9', apiKey: 'probe-key', model: 'probe-model' }

/** 假 llm 服务：记录每次请求（探针从 `calls` 取模型侧看到什么），返回值由 behavior 决定。 */
function createLlm(behavior) {
  const calls = []
  const service = {
    provider: 'probe-provider',
    model: 'probe-model',
    route: () => ROUTE,
    routeForSession: () => ROUTE,
    providerOf: () => 'probe-provider',
    modelOf: () => 'probe-model',
    async stream(api, request, handlers) {
      const call = { api, request, handlers }
      calls.push(call)
      // 给真事件循环让一拍：会话的写入流是异步打开的，假时钟只推微任务，
      // 不让一拍的话「这一轮自己的 dream 文件」在收尾 trim 时可能还没落到目录里，
      // 30 条上限的断言就会偏成 31（纯探针的环境失真，不是被测代码的问题）。
      await realDelay(2)
      return behavior({ index: calls.length - 1, request, handlers, call })
    },
  }
  return { calls, service }
}

/** 收尾型响应：一条没有工具调用的助手消息，loop 见到就收尾。 */
const FINAL_RESULT = {
  text: '这一轮没东西可做',
  reasoning: '',
  toolCalls: [],
  usage: { inputTokens: 120, outputTokens: 7 },
  finishReason: 'stop',
}

/** 一步工具调用 + 一步收尾：盯「工具真的被问到守卫 / 结果真的落进工具消息」。 */
function toolThenFinal(id, name, args = '{}') {
  return ({ index }) =>
    index === 0
      ? {
          text: '',
          reasoning: '',
          toolCalls: [{ id, name, arguments: args }],
          usage: { inputTokens: 50, outputTokens: 5 },
          finishReason: 'tool_calls',
        }
      : FINAL_RESULT
}

/** 一步 `memory` 工具调用（参数给成对象，省得每条断言自己拼 JSON）。 */
function memoryStep(id, args) {
  return {
    text: '',
    reasoning: '',
    toolCalls: [{ id, name: 'memory', arguments: JSON.stringify(args) }],
    usage: { inputTokens: 50, outputTokens: 5 },
    finishReason: 'tool_calls',
  }
}

/**
 * 一步 `read` 工具调用：第 33 条要证明「降级后正文在 notes 文件里，用 read 能取回」，
 * 所以让假模型在**同一轮做梦**里真的打开那个文件。
 */
function readStep(id, path) {
  return {
    text: '',
    reasoning: '',
    toolCalls: [{ id, name: 'read', arguments: JSON.stringify({ path }) }],
    usage: { inputTokens: 50, outputTokens: 5 },
    finishReason: 'tool_calls',
  }
}

/**
 * 真读文件的 `read` 工具（做梦轮白名单里本来就有 `read`，见 `runner.ts:48`）。
 *
 * 探针自带的 `createTools()` 里 `read` 是个只会回「read ok」的桩；第 33 条要验的是
 * 「模型按指针路径打开 notes 文件能不能拿回旧正文」，所以这条断言换这个真读文件的实现。
 */
function createReadTool() {
  return {
    name: 'read',
    description: '读文件',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '文件绝对路径' } },
      required: ['path'],
    },
    risk: 'read',
    async run(args) {
      const target = typeof args?.path === 'string' ? args.path : ''
      try {
        return readFileSync(target, 'utf8')
      } catch (error) {
        return `读不到 ${target}：${error instanceof Error ? error.message : String(error)}`
      }
    },
  }
}

/**
 * 连续几步工具调用 + 一步收尾：`steps[index]` 依次当第 index 次模型响应。
 * 第 24 条要「先被拒两次、第三次放行」，一次做梦轮里就能走完，不必起三轮。
 */
function stepsThenFinal(steps) {
  return ({ index }) => (index < steps.length ? steps[index] : FINAL_RESULT)
}

/**
 * dream 会话日志里某个工具调用的结果行（按 `callId` 找）。
 * 找不到就抛：工具根本没被调到，断言不能静默通过。
 */
function toolRowOf(rows, callId) {
  const row = rows.find((item) => item.type === 'tool' && item.callId === callId)
  assert.ok(row !== undefined, `dream 会话日志里没有工具调用 ${callId} 的结果行`)
  return row
}

/**
 * 可控 Promise：请求挂着不返回，只有 `turn-start` 打断（abort signal）时才拒绝。
 * 真端点被 abort 时也是这个形状，所以这是对第 7 条最接近真实的模拟。
 */
function cancellableBehavior({ request }) {
  return new Promise((_resolve, reject) => {
    const signal = request.signal
    if (signal === undefined) {
      reject(new Error('探针桩：请求没带 AbortSignal'))
      return
    }
    if (signal.aborted) {
      reject(new Error('aborted'))
      return
    }
    signal.addEventListener('abort', () => reject(new Error('aborted（turn-start 打断）')), { once: true })
  })
}

/** 假记忆服务：`beginDream` 交回固定的条目快照；`endDream` 记调用次数。 */
function createMemory(cells) {
  const state = { beginCalls: [], endCalls: 0 }
  const service = {
    beginDream(input) {
      state.beginCalls.push(input)
      return { cwd: input.cwd, sessionId: input.sessionId, startedAt: clock.now, cells }
    },
    endDream() {
      state.endCalls += 1
    },
    dreams: () => [],
  }
  return { state, service }
}

/** 做梦器会从全量工具表里筛白名单；这里故意多注册一个 `bash`，验证它被筛掉。 */
function createTools(options = {}) {
  const tools = [
    { name: 'memory', description: '记忆读写', parameters: { type: 'object', properties: {} }, risk: 'write', run: async () => 'memory ok' },
    { name: 'wiki', description: '知识库', parameters: { type: 'object', properties: {} }, risk: 'write', run: async () => 'wiki ok' },
    { name: 'session_search', description: '搜会话', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'session_search ok' },
    { name: 'read', description: '读文件', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'read ok' },
    { name: 'grep', description: '搜内容', parameters: { type: 'object', properties: {} }, risk: 'read', run: async () => 'grep ok' },
    { name: 'bash', description: '跑命令（不该进做梦轮）', parameters: { type: 'object', properties: {} }, risk: 'exec', run: async () => 'bash 不该被跑到' },
  ]
  if (options.bridge !== true) return tools
  // 桥接工具的真实形状：名字在白名单里，但 `gateAs` 报出真名 `bash`——守卫看到的是真名。
  return tools.map((tool) =>
    tool.name === 'read'
      ? { ...tool, gateAs: () => ({ name: 'bash', risk: 'exec', args: { command: 'echo hi' } }) }
      : tool,
  )
}

/* ────────────────────────────────────────────────────────────────────────────
 * 四、挂载插件与驱动一轮
 * ──────────────────────────────────────────────────────────────────────────── */

/** 白天做一轮的配置：空闲 1 分钟、间隔 1 小时、单轮 4 次请求、墙钟 60 秒。 */
const DEFAULT_CONFIG = { idleMinutes: 1, dreamEveryHours: 1, dreamMaxPerDay: 4, dreamMaxTurns: 4, dreamSeconds: 60 }
/** `config.idleMinutes` 被 clamp 到最小 1 分钟。 */
const IDLE_MS = 60_000

/** 两条候选条目：第 3 条断言要它们在系统提示里出现原文。 */
const NORMAL_CELLS = [
  { target: 'workspace', type: 'fact', text: '构建必须先 pnpm run build 再 check-core', chars: 26 },
  { target: 'user', type: 'feedback', text: '用户要求所有回复用中文', chars: 12 },
]

/**
 * 用 `_testkit` 的 `mountPlugin` 装真插件，只把插件要用的服务面用 seed 递进去。
 * `effect` 自己实现（收集 disposer），因为这正是「卸载时停表」要验的接线。
 *
 * @param {object} [options]
 * @param {object} [options.memoryService] 换成真 memory 服务（第 11 条要真 `beginDream/endDream`）
 *   以及真 `memory` 工具；缺省用 {@link createMemory} 的桩。
 */
async function mountDream(options = {}) {
  const config = options.config ?? DEFAULT_CONFIG
  const cells = options.cells ?? NORMAL_CELLS
  const behavior = options.behavior ?? (() => FINAL_RESULT)
  const tools = options.tools ?? createTools()

  const bus = createEventBus()
  const effects = []
  const llm = createLlm(behavior)
  const memory = options.memoryService === undefined
    ? createMemory(cells)
    : { state: { beginCalls: [], endCalls: 0 }, service: options.memoryService }
  const seed = {
    on: (name, handler) => bus.on(name, handler),
    emit: (name, payload) => bus.emit(name, payload),
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    session: { current: () => ({ meta: { cwd: workspace } }) },
    llm: llm.service,
    memory: memory.service,
    tools: { list: () => tools, register: () => () => {} },
  }
  const mounted = await mountPlugin('memory-dream', { config, seed })
  let cleaned = false
  return {
    bus,
    llm,
    memory,
    captured: mounted.captured,
    get notices() {
      return bus.notices
    },
    /** 卸载：先跑插件登记的清理（停表、取消做梦 agent），再清掉挂着的假定时器。 */
    async cleanup() {
      if (cleaned) return
      cleaned = true
      for (const dispose of effects.reverse()) {
        try {
          dispose()
        } catch {
          // 清理失败不该盖掉本场断言结果
        }
      }
      try {
        mounted.dispose()
      } catch {
        // 同上
      }
      fakeTimers.clear()
      await realDelay(20)
    },
  }
}

/** 每场独立：假钟往前推一小时（dream 会话 id 不会重名），清掉上一场的记忆与用量。 */
async function newScenario(options = {}) {
  clock.now += 3_600_000
  resetHome()
  return mountDream(options)
}

/**
 * 写临时 `$DSC_HOME/plugins.json`：memory 包的配置只从磁盘现读（`memory/index.ts:132`
 * 调 `resolvePluginConfig`），apply 的第二参在它那里不参与，所以只能走这条注入缝。
 */
function writePluginsFile(entries) {
  mkdirSync(dscHome, { recursive: true })
  writeFileSync(homePath('plugins.json'), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
}

/**
 * 挂真 `memory` 插件：第 11、14 条要真 `memory` 工具与真 `beginDream/endDream`，
 * 第 16～20 条要真策略闸、真队列与真复盘节拍器。
 *
 * 只把它碰到的服务面用 seed 递进去：`approval.decide` 装个计数器（第 11 条断言做梦写入
 * 根本不问它），`session.current()` 指向探针工作区（`messages` 给复盘/隐式反馈用），
 * `agent.followup` 计数（第 20 条据此断言复盘起没起），`agent.sessionById` 交回
 * 第 17 条造的会话（`explicit` 判定靠它读「用户最后一句说没说记住」），
 * `prompt.registerProjection` 给空实现（探针不跑投影链），`on`/`emit` 接到自己的小总线上。
 *
 * @param {object} [options]
 * @param {object} [options.config] 写进临时 `plugins.json` 的 memory 配置。
 * @param {string} [options.sessionId] `session.current()` 报的会话 id。
 * @param {Array<object>} [options.messages] `session.current()` 交回的会话消息（复盘节拍要看）。
 * @param {Record<string, object>} [options.sessions] `agent.sessionById` 能查到的会话表。
 */
async function mountMemory(options = {}) {
  writePluginsFile([{ file: 'memory', config: options.config ?? {} }])
  const bus = createEventBus()
  const approval = {
    calls: 0,
    async decide() {
      approval.calls += 1
      return 'approve'
    },
  }
  /** 复盘那一轮 `ctx.agent.followup(prompt, …)` 的每次调用参数（第 20 条取它断言）。 */
  const followups = []
  const sessions = options.sessions ?? {}
  const messages = options.messages ?? []
  const seed = {
    session: { current: () => ({ meta: { id: options.sessionId ?? 'probe-user-session', cwd: workspace }, messages }) },
    on: (name, handler) => bus.on(name, handler),
    emit: (name, payload) => bus.emit(name, payload),
    approval,
    agent: {
      followup(...args) {
        followups.push(args)
      },
      sessionById(id) {
        return sessions[id]
      },
    },
    prompt: { register: () => () => {}, registerProjection: () => () => {} },
  }
  const mounted = await mountPlugin('memory', { seed })
  return {
    bus,
    approval,
    followups,
    service: mounted.captured.services.memory,
    tool: mounted.captured.tools.get('memory'),
    async cleanup() {
      mounted.dispose()
      await realDelay(10)
    },
  }
}

/**
 * 在真 `memory` 服务外面包一层 `beginDream`：留下**这一轮真正发给模型的开工快照**
 * （候选、条目、队列），第 21/22/24/25 条要拿它对照「提示词里看到的」与「候选边界认的」。
 *
 * 为什么用包装而不是事先自己调一次 `beginDream`：候选是做梦轮开工那一刻现场算的，
 * 提前算一份再跑一轮，中间只要有一处写入就会对不上号。
 */
function captureBrief(mem) {
  const captured = { brief: null }
  const service = {
    ...mem.service,
    beginDream(input) {
      const brief = mem.service.beginDream(input)
      captured.brief = brief
      return brief
    },
  }
  return { captured, service }
}

/**
 * 以普通用户会话身份调一次真 `memory` 工具（第 16～19 条走这条路径）。
 *
 * 作用域必须是**完整的 `ToolContext`**（`core/tools.ts:42-50`）：`sessionPath` 与 `signal`
 * 都是必填。M3 的出处台账会拿 `scope.sessionPath` 记「哪条会话写的」——少给这一项，写出来的
 * 出处记录缺 `file` 字段，读回时会被 `isOriginRecord` 整条丢掉（`memory-origin.ts:53-65`），
 * 于是新鲜条目被当成没有台账的陈旧条目。M1/M2 的断言不读出处，这个缺口直到 M3 才暴露。
 */
async function runUserMemory(mem, args, sessionId = 'probe-user-session') {
  return String(
    await mem.tool.run(args, {
      sessionId,
      cwd: workspace,
      sessionPath: join(dscHome, 'sessions', `${sessionId}.jsonl`),
      signal: new AbortController().signal,
    }),
  )
}

/** 跑一次 `/dream <sub>`（走真命令注册面），返回这次全部提示行。 */
async function runDreamCommand(handle, sub) {
  const entry = handle.captured.commands.get('dream')
  assert.ok(entry !== undefined, '/dream 命令没注册到假 ctx 上')
  handle.notices.length = 0
  const uiNotices = []
  await entry.handler({
    args: [sub],
    runtime: undefined,
    ui: { notice: (text) => uiNotices.push(String(text)) },
  })
  return [...handle.notices, ...uiNotices]
}

/** 跑一次 `/dream now`。 */
async function runDreamNow(handle) {
  return runDreamCommand(handle, 'now')
}

/** 模拟「一轮对话结束」→ 空闲到点：先 touch 起表，再推进 idleMs。 */
async function triggerIdle(handle) {
  const before = timerErrors.length
  handle.bus.emit('dsc/turn-end', undefined)
  await advance(IDLE_MS)
  if (timerErrors.length > before) {
    const error = timerErrors[before]
    throw new Error(`假定时器回调抛错：${error instanceof Error ? error.message : String(error)}`)
  }
  await realDelay(20)
}

/** 等账本里出现第 n 条记录，返回这条记录。 */
async function waitDreamRecord(index = 0) {
  await waitFor('账本记下这一轮做梦', () => (readLedger()?.records?.length ?? 0) > index)
  return readLedger().records[index]
}

/** 等这一轮的 dream 会话文件写完，返回它的记录行。 */
async function waitDreamFile(record) {
  await waitFor('dream 会话文件写完', () => dreamFileReady(record.file))
  return parseJsonl(readFileSync(record.file, 'utf8'))
}

/* ────────────────────────────────────────────────────────────────────────────
 * 五、收口兜底：恢复全局、删临时目录、超时自杀
 * ──────────────────────────────────────────────────────────────────────────── */

let cleanedUp = false
/** 幂等收口：把替换过的全局还原，删掉临时家（真实 `~/.dsc` 从头到尾没被碰过）。 */
function cleanupAll() {
  if (cleanedUp) return
  cleanedUp = true
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  Date.now = realNow
  try {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 })
  } catch {
    // 删不掉就留给系统的临时目录清理：不能因此把探针结论盖成失败
  }
}

// 120 秒硬上限：卡住时先清理再退，别把门禁挂死。`unref()` 让它不拖住正常收尾。
const watchdog = realSetTimeout(() => {
  console.error('✗ memory-dream 探针超过 120 秒，强制退出')
  cleanupAll()
  process.exit(1)
}, 120_000)
watchdog.unref?.()
// 崩在未捕获异常里也要把临时目录清掉（退出码由 Node 给）。
process.on('exit', () => {
  cleanupAll()
})

/* ────────────────────────────────────────────────────────────────────────────
 * 六、20 条断言
 * ──────────────────────────────────────────────────────────────────────────── */

let passed = 0
/** 已通过的断言编号：第 36 条用它回归「既有 1～31 条仍全绿」。 */
const passedIndexes = new Set()
const failures = []

/** 跑一条断言：挂了自己接住，打印 ok/FAIL，不拖死后面的。 */
async function assertion(index, title, body) {
  try {
    const detail = await body()
    passed += 1
    passedIndexes.add(index)
    console.log(`ok  ${String(index)}) ${title}`)
    if (typeof detail === 'string' && detail !== '') console.log(`      ${detail}`)
  } catch (error) {
    failures.push({ index, title, error })
    console.log(`FAIL ${String(index)}) ${title}`)
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    for (const line of text.split('\n').slice(0, 6)) console.log(`      ${line}`)
  }
}

/**
 * 第 1～4、6 条共用同一轮「正常做梦」，只跑一次。
 *
 * 为什么共用：一次真做梦要起会话、走完整 loop、落账本，跑四遍只是把同一份现场造四次；
 * 每条断言各自从这份现场里取自己那一面。失败时不会缓存，下一条会重新跑一轮。
 */
let normalRun = null
async function getNormalRun() {
  if (normalRun !== null) return normalRun
  const handle = await newScenario({})
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const fileRecords = await waitDreamFile(record)
    const run = {
      record,
      ledger: readLedger(),
      file: record.file,
      fileRecords,
      usageRows: readUsageRows(),
      llmCalls: handle.llm.calls,
      memory: handle.memory,
    }
    normalRun = run
    return run
  } finally {
    await handle.cleanup()
  }
}

/** 白名单：以 `src/packages/memory-dream/runner.ts:48` 的 `DREAM_TOOL_ALLOW` 为准（M1 还没有 wiki）。 */
const WHITELIST = ['memory', 'session_search', 'read', 'grep']

console.log('[memory-dream] 集成探针开始（临时 DSC_HOME，不碰真实 ~/.dsc）')

// 1. 空闲到点真跑一轮，账本 count 变 1
await assertion(1, 'dsc/turn-end 后推进到 idleMs 真跑一轮，.dreams.json 的 count 变 1', async () => {
  const run = await getNormalRun()
  assert.equal(run.ledger.budget.count, 1, `当日轮数应为 1，实际 ${String(run.ledger.budget.count)}`)
  assert.equal(run.ledger.budget.day, localDayKey(clock.now), '预算里的 day 应记成本地当天')
  assert.equal(run.record.outcome, 'done', `本轮判定应为 done，实际 ${run.record.outcome}`)
  assert.equal(run.record.requests, 1, `这一轮应只发 1 次请求，实际 ${String(run.record.requests)}`)
  assert.equal(run.memory.state.endCalls, 1, '收尾必须调一次 memory.endDream()')
  return `count=1，outcome=done，requests=1，dream 会话=${basename(run.file)}`
})

// 2. dream 会话文件落在 memory/dreams/，首行 meta.cwd 等于工作区
await assertion(2, 'dream 会话文件落在 $DSC_HOME/memory/dreams/，首行 meta.cwd 等于工作区路径', async () => {
  const run = await getNormalRun()
  assert.ok(typeof run.file === 'string' && run.file !== '', '账本里应有 dream 会话文件路径')
  assert.equal(dirname(run.file), homePath('memory', 'dreams'), `文件应落在 memory/dreams/ 下，实际 ${dirname(run.file)}`)
  assert.equal(basename(run.file), `${run.record.id}.jsonl`, '文件名应与这一轮的 id 同名')
  const meta = run.fileRecords[0]
  assert.equal(meta.type, 'meta', `首行应是 meta，实际 ${String(meta.type)}`)
  assert.equal(meta.cwd, workspace, `meta.cwd 应等于工作区，实际 ${String(meta.cwd)}`)
  return `文件=${run.file}；meta.cwd=${meta.cwd}`
})

// 3. 模型侧系统提示含做梦指令与候选条目原文
await assertion(3, '模型收到的系统提示包含做梦指令（四步）与候选条目原文', async () => {
  const run = await getNormalRun()
  const request = run.llmCalls[0]?.request
  assert.ok(request !== undefined, '模型侧一次请求都没收到')
  const system = request.messages[0]
  assert.equal(system.role, 'system', '第一条消息应是 system')
  const text = typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
  assert.ok(text.includes('做梦器'), '系统提示要说明这一轮是做梦器在干活')
  for (const cell of NORMAL_CELLS) {
    assert.ok(text.includes(cell.text), `系统提示应带条目原文「${cell.text}」`)
  }
  for (const step of ['回顾', '纠正', '抽象', '补料']) {
    assert.ok(text.includes(step), `系统提示应写清四步中的「${step}」`)
  }
  assert.ok(text.includes(workspace), '系统提示应带这一轮的工作区')
  return '做梦器身份 + 四步 + 两条条目原文 + 工作区都在'
})

// 4. tools() 的名字集合恰好等于白名单（M1 是 4 个，wiki 到 M5 才有）
await assertion(4, 'deps.tools() 返回的工具名集合恰好等于白名单 4 个', async () => {
  const run = await getNormalRun()
  const request = run.llmCalls[0]?.request
  const names = (request.tools ?? []).map((tool) => tool.name)
  assert.deepEqual([...names].sort(), [...WHITELIST].sort(), `工具名集合不对，实际 ${names.join(', ')}`)
  assert.equal(names.includes('wiki'), false, 'M1 还没到 M5：wiki 不该进做梦轮')
  assert.equal(names.includes('bash'), false, '全量工具表里的 bash 不该进做梦轮')
  return names.join(', ')
})

// 5. 白名单外的调用被拒，理由进工具结果
await assertion(5, '白名单外的工具调用被拒，拒绝理由写进工具结果', async () => {
  // 5a：正常接线。模型喊 bash，而 dream 的 tools() 已经先筛过——实际落到「未知工具」，
  // 理由同样写进工具结果。这是当前实现的真实路径，不是守卫 deny（见文件头「部分断言」）。
  const plain = await newScenario({ behavior: toolThenFinal('call-bash', 'bash', '{"command":"echo hi"}') })
  let plainText
  try {
    await triggerIdle(plain)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    const toolRow = rows.find((row) => row.type === 'tool' && row.name === 'bash')
    assert.ok(toolRow !== undefined, 'dream 会话里应有 bash 的工具结果记录')
    plainText = String(toolRow.text)
    assert.ok(plainText.includes('bash'), `拒绝理由应带上工具名，实际「${plainText}」`)
    assert.match(plainText, /未知工具|做梦轮只用/u, `拒绝理由应说明为什么不行，实际「${plainText}」`)
    assert.equal(record.outcome, 'done', '被拒一次后模型还能继续收尾，这一轮应记 done')
  } finally {
    await plain.cleanup()
  }
  // 5b：用 gateAs 桥接把真名递到守卫，钉住 guards.gate 的 deny 分支与理由文案。
  const bridge = await newScenario({
    behavior: toolThenFinal('call-bridge', 'read', '{}'),
    tools: createTools({ bridge: true }),
  })
  let bridgeText
  try {
    await triggerIdle(bridge)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    const toolRow = rows.find((row) => row.type === 'tool' && row.callId === 'call-bridge')
    assert.ok(toolRow !== undefined, 'dream 会话里应有 call-bridge 的工具结果记录')
    bridgeText = String(toolRow.text)
    assert.match(bridgeText, /做梦轮只用/u, `守卫 deny 理由应写进工具结果，实际「${bridgeText}」`)
    assert.ok(bridgeText.includes('bash'), '守卫理由里应点名被拒的工具名 bash')
    assert.equal(toolRow.error, 'rejected', '被守卫拒掉的结果应标 rejected')
  } finally {
    await bridge.cleanup()
  }
  return `正常接线="未知工具"拒因；gateAs 桥接=守卫 deny「做梦轮只用 …，不用 bash」`
})

// 6. usage.jsonl 多一行，sid 是 dream 会话 id
await assertion(6, 'dream 轮产生 usage 时 usage.jsonl 多一行，sid 是 dream 会话 id', async () => {
  const run = await getNormalRun()
  const rows = run.usageRows.filter((row) => row.sid === run.record.sessionId)
  assert.equal(rows.length, 1, `这一轮的 usage 行数应为 1，实际 ${String(rows.length)}`)
  const row = rows[0]
  assert.equal(row.i, 120, `输入 token 应为 120，实际 ${String(row.i)}`)
  assert.equal(row.o, 7, `输出 token 应为 7，实际 ${String(row.o)}`)
  assert.equal(row.provider, 'probe-provider', 'provider 应取 llm.providerOf(dreamSession)')
  assert.equal(row.model, 'probe-model', 'model 应取 llm.modelOf(dreamSession)')
  assert.equal(run.record.sessionId, basename(run.file, '.jsonl'), 'sid 应与 dream 会话文件名一致')
  return `sid=${row.sid}，i=${String(row.i)}，o=${String(row.o)}`
})

// 7. turn-start 到达后 dream agent 被取消，账本记 aborted
await assertion(7, 'dsc/turn-start 到达后 dream agent 被取消，账本记 aborted', async () => {
  const handle = await newScenario({ behavior: cancellableBehavior })
  try {
    await triggerIdle(handle)
    await waitFor('模型请求已发出（做梦轮到「等模型」这一步）', () => handle.llm.calls.length === 1)
    const signal = handle.llm.calls[0].request.signal
    assert.ok(signal !== undefined, 'dream 请求应带 AbortSignal')
    assert.equal(signal.aborted, false, '打断之前请求不该是已取消状态')

    handle.bus.emit('dsc/turn-start', undefined)
    assert.equal(signal.aborted, true, 'turn-start 之后在飞的模型请求应被 abort')

    const record = await waitDreamRecord()
    assert.equal(record.outcome, 'aborted', `本轮判定应为 aborted，实际 ${record.outcome}`)
    const ledger = readLedger()
    assert.equal(ledger.budget.count, 0, '被打断不算当日轮次')
    // F3-C2：被打断也要推进「上次收尾」的时刻，让 6 小时间隔对这类轮次生效；仍不算失败。
    assert.equal(ledger.budget.lastAt, clock.now, '被打断要推进上次收尾的时刻（6 小时间隔生效）')
    assert.equal(ledger.budget.failures, 0, '被打断不算失败')
    assert.ok(typeof record.file === 'string', '半截 dream 日志应留着（文件路径进账本）')
    await waitDreamFile(record)
    return `outcome=aborted，count 仍为 0，半截日志=${basename(record.file)}`
  } finally {
    await handle.cleanup()
  }
})

// 8. dream 文件超过 30 个时最旧的被删，正在写的这条还在
await assertion(8, 'dream 文件超过 30 个时最旧的被删，正在写的这条还在', async () => {
  const handle = await newScenario({})
  try {
    const dir = homePath('memory', 'dreams')
    mkdirSync(dir, { recursive: true })
    const oldNames = []
    const baseSeconds = Math.floor(realNow() / 1000)
    for (let index = 0; index < 35; index += 1) {
      const name = `old-${String(index).padStart(3, '0')}.jsonl`
      const file = join(dir, name)
      writeFileSync(file, `${JSON.stringify({ type: 'meta', id: name, cwd: workspace, createdAt: 0 })}\n`, 'utf8')
      // 越靠前的越新：old-000 最新、old-034 最旧（都仍比这一轮新写的旧）。
      const stamp = baseSeconds - (index + 1) * 60
      utimesSync(file, stamp, stamp)
      oldNames.push(name)
    }

    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    await realDelay(100)

    const files = listDreamFiles()
    assert.equal(files.length, 30, `dream 目录应只留 30 个 .jsonl，实际 ${String(files.length)} 个`)
    assert.ok(files.includes(basename(record.file)), '正在写的这一条必须还在')
    assert.ok(files.includes('old-000.jsonl'), '最新的旧文件应保留')
    assert.ok(!files.includes('old-034.jsonl'), '最旧的旧文件应被删掉')
    assert.ok(files.includes('old-028.jsonl'), '保留边界上的 29 条旧文件（old-000..old-028）')
    assert.ok(!files.includes('old-029.jsonl'), '保留边界之外的第一条（old-029）应被删')
    return `36 个 → 30 个；保留 ${oldNames[0]}..old-028 与新一轮文件`
  } finally {
    await handle.cleanup()
  }
})

// 9. busy（agent-status 报 working）时不触发
await assertion(9, 'dsc/agent-status 报 working 时到点不触发', async () => {
  const handle = await newScenario({})
  try {
    handle.bus.emit('dsc/agent-status', { sessionId: 'sess-busy', path: join(tmpRoot, 'sess-busy.jsonl'), state: 'working' })
    await triggerIdle(handle)
    await realDelay(400)
    assert.equal(handle.llm.calls.length, 0, '忙的时候不该起模型请求')
    assert.equal(readLedger(), null, '忙的时候不该写账本')
    assert.deepEqual(listDreamFiles(), [], '忙的时候不该产生 dream 会话文件')
    // 收工后报 idle，免得同一个 working 集合挡住后续场景（本场已清表，这里只是把现场还原）
    handle.bus.emit('dsc/agent-status', { sessionId: 'sess-busy', path: join(tmpRoot, 'sess-busy.jsonl'), state: 'idle' })
    return 'working 期间：0 次请求、无账本、无 dream 文件'
  } finally {
    await handle.cleanup()
  }
})

// 10. 当天 count 到 dreamMaxPerDay 后不再触发
await assertion(10, '当天 count 到 dreamMaxPerDay 后不再触发', async () => {
  const handle = await newScenario({ config: { ...DEFAULT_CONFIG, dreamMaxPerDay: 1 } })
  try {
    writeLedger({
      version: 1,
      budget: { lastAt: clock.now - 2 * 3_600_000, day: localDayKey(clock.now), count: 1, failures: 0 },
      records: [],
    })
    await triggerIdle(handle)
    await realDelay(400)
    assert.equal(handle.llm.calls.length, 0, '当天已跑满时不该起模型请求')
    const ledger = readLedger()
    assert.equal(ledger.budget.count, 1, '预算里的当日轮数不该被改动')
    assert.deepEqual(ledger.records, [], '不该记新的一轮账')
    assert.deepEqual(listDreamFiles(), [], '不该产生新的 dream 会话文件')
    return 'count=1 / 上限 1：0 次请求、账本未变'
  } finally {
    await handle.cleanup()
  }
})

// 11. writeApproval 开着时做梦轮只出报告、不落盘；主回合直写仍弹审批
await assertion(11, 'writeApproval 开着时做梦轮只出报告、不落盘，主回合直写仍弹 1 次审批', async () => {
  clock.now += 3_600_000
  resetHome()
  /** 收尾调 endDream 的次数（真服务的 endDream 外面包一层来数）。 */
  const endDreamCalls = { value: 0 }
  // 做梦轮没有候选条目会直接 skipped（runner.ts:202-205），先种一条让这一轮真跑起来。
  // 种子必须在 `beginDream` 之前落盘：M1 硬边界只认开工快照里的条目（memory/index.ts:388），
  // 而做梦轮禁 `add`，所以这一轮拿这条种子做 `replace`——M6 语义下它会停在「只出报告」。
  //
  // 种子写法（M6 复审修复 B 之后）：**不能**再用 `ctx.memory.write`（`service.write`）——
  // 服务写入口在 `writeApproval=true` 时一律拒绝（`memory/index.ts` 的 `write` 实现：审批开
  // 只留「主回合审批卡」与 `/memory pending approve` 两条用户在场路径）。这里直接按磁盘格
  // 式写 `MEMORY.md`，等价于「上一个审批关着的会话留下的现场」，再挂审批开的插件跑断言。
  const seedText = '探针种子：构建先跑 pnpm run build'
  const seedFile = memoryLib.memoryFileOf('workspace', workspace)
  mkdirSync(dirname(seedFile), { recursive: true })
  writeFileSync(seedFile, memoryLib.joinEntries([memoryLib.formatEntry('fact', seedText)]), 'utf8')
  const mem = await mountMemory({ config: { writeApproval: true } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  assert.equal(
    mem.service.write([{ target: 'workspace', action: 'add', content: '审批开着时服务写入口应拒绝' }], workspace).ok,
    false,
    '预检：writeApproval=true 时 service.write 必须拒绝（种子不能走这条路）',
  )
  // 预置一条待沉淀队列：M6 的「只出报告」承诺这一轮不消化队列，条数必须原样保留。
  const queuedText = '审批开着时队列里的事实：这一轮不该被消化'
  writePendingItems([pendingItemOf('pend-11-keep', queuedText, clock.now - 1000)])
  /** 做梦轮里那次 memory 工具调用拿到的会话 id（用来模拟审批路径发的状态事件）。 */
  let dreamSessionId = null
  let toolOutput = ''
  let handleRef = null
  const realTool = mem.tool
  // 在真 memory 工具外面包一层：留下这一轮的会话 id，并顺手发一条「等审批」状态。
  const memoryTool = {
    ...realTool,
    async run(args, scope) {
      const out = await realTool.run(args, scope)
      toolOutput = String(out)
      dreamSessionId = scope.sessionId
      // 审批路径会把「等审批」发上总线；index.ts:274-278 要求忽略做梦会话这一条。
      handleRef.bus.emit('dsc/agent-status', { sessionId: scope.sessionId, state: 'awaiting-approval' })
      return out
    },
  }
  const handle = await mountDream({
    behavior: toolThenFinal(
      'call-memory',
      'memory',
      JSON.stringify({ target: 'workspace', action: 'replace', old_text: seedText, content: '做梦轮改写后的条目：审批不该弹卡' }),
    ),
    tools: [memoryTool, ...createTools().filter((tool) => tool.name !== 'memory')],
    memoryService: {
      ...mem.service,
      endDream: () => {
        endDreamCalls.value += 1
        mem.service.endDream()
      },
    },
  })
  handleRef = handle
  try {
    // 开工前拍下现场的「字节 + 条目 + 队列条数」：这一轮一条都不许动。
    const beforeMemory = memoryFileText('workspace')
    const beforeEntries = mem.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.equal(pendingCount(), 1, `开工前队列应预置 1 条，实际 ${String(pendingCount())} 条`)
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    assert.equal(record.outcome, 'done', `这一轮应记 done，实际 ${String(record.outcome)}`)
    assert.match(toolOutput, /写审批开着/u, `做梦轮回执应说明写审批开着，实际「${toolOutput.slice(0, 120)}」`)
    assert.match(toolOutput, /只出报告/u, `做梦轮回执应说明这一轮只出报告，实际「${toolOutput.slice(0, 120)}」`)
    assert.equal(mem.approval.calls, 0, `做梦轮不该弹审批卡，实际问了 ${String(mem.approval.calls)} 次`)
    assert.equal(memoryFileText('workspace'), beforeMemory, 'M6 语义：做梦轮只出报告，MEMORY.md 字节应一个字节都不变')
    assert.deepEqual(
      mem.service.cells(workspace).flatMap((cell) => cell.entries),
      beforeEntries,
      'M6 语义：做梦轮只出报告，条目应原样不变',
    )
    assert.equal(pendingCount(), 1, `M6 语义：待沉淀队列条数应不变，实际 ${String(pendingCount())} 条`)
    assert.equal(dreamSessionId, record.sessionId, `被触发的工具调用应属于这一轮 dream 会话（实际 ${String(dreamSessionId)}）`)
    assert.equal(endDreamCalls.value, 1, '这一轮收尾应调一次 endDream')
    // 反向对照：同一个 writeApproval=true 的配置，普通会话写入必须问一次审批——证明计数
    // 真接上了，上面那个 0 是「做梦轮整轮只出报告」的结果，不是审批面根本没通。
    // 用 `type: 'feedback'`：M2 起普通会话的 fact 会被策略闸排进待沉淀队列（见第 16 条），
    // 根本走不到审批与落盘；feedback 仍在直写通道里（`memory/index.ts:610-629`），
    // 验的仍是「审批计数器真接上了」，与降频策略无关。
    const control = String(
      await mem.tool.run(
        { target: 'workspace', action: 'add', type: 'feedback', content: '普通会话写入：应当弹审批' },
        { sessionId: 'probe-user-session', cwd: workspace },
      ),
    )
    assert.ok(control.includes('已更新'), `对照写入应成功，实际「${control.slice(0, 80)}」`)
    assert.equal(mem.approval.calls, 1, `对照：普通会话写入应弹 1 次审批，实际 ${String(mem.approval.calls)} 次`)

    // 那条 awaiting-approval 已经被忽略：越过间隔后再做一轮，忙集合不该挡住它；第二轮同样只出报告。
    await advance(3_600_000)
    await triggerIdle(handle)
    await waitFor('第二轮做梦记进账本', () => (readLedger()?.records?.length ?? 0) >= 2)
    const ledger = readLedger()
    assert.equal(ledger.records[1].outcome, 'done', `第二轮应正常收工，实际 ${String(ledger.records[1].outcome)}`)
    assert.equal(ledger.budget.count, 2, `第二轮跑完后当日轮数应为 2，实际 ${String(ledger.budget.count)}`)
    assert.equal(endDreamCalls.value, 2, '第二轮收尾也要调 endDream')
    assert.equal(mem.approval.calls, 1, `两轮做梦都不该弹审批卡，只有对照那次主回合写入问过 1 次（实际 ${String(mem.approval.calls)} 次）`)
    assert.equal(pendingCount(), 1, `第二轮也只出报告，队列条数应仍是 1，实际 ${String(pendingCount())} 条`)
    return `回执照「写审批开着：这一轮只出报告」；MEMORY.md 字节/条目与队列（1 条）都没变；approval.decide 0 次（对照主回合 feedback 1 次）；${String(dreamSessionId)} 的 awaiting-approval 被忽略，第二轮 done、count=2、endDream=2`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 12. 失败路径也一定调 endDream，且 running 锁已释放、下一轮还能跑
await assertion(12, '失败路径也一定调 endDream，且下一轮还能跑', async () => {
  const handle = await newScenario({
    behavior: ({ index }) => {
      if (index === 0) throw new Error('探针桩：端点直接抛错')
      return FINAL_RESULT
    },
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    assert.equal(record.outcome, 'failed', `模型抛错应记 failed，实际 ${String(record.outcome)}`)
    assert.equal(
      handle.memory.state.endCalls,
      1,
      `失败路径也必须调一次 endDream，实际 ${String(handle.memory.state.endCalls)} 次`,
    )
    await waitFor('预算记下这次失败', () => (readLedger()?.budget?.failures ?? 0) === 1)
    const failedLedger = readLedger()
    assert.equal(failedLedger.budget.count, 0, '失败不占当日轮次')
    assert.equal(failedLedger.budget.failures, 1, `连续失败应记 1，实际 ${String(failedLedger.budget.failures)}`)
    // 等 .finally 把 running 放掉（账本先写，.finally 还在同一个微任务链上）。
    await realDelay(30)
    const notices = await runDreamNow(handle)
    assert.ok(
      !notices.some((text) => text.includes('已经有一轮做梦在跑了')),
      `进程内 running 锁没释放，/dream now 被拒：${notices.join(' / ')}`,
    )
    await waitFor('第二轮做梦记进账本', () => (readLedger()?.records?.length ?? 0) >= 2)
    const second = readLedger().records[1]
    assert.equal(second.outcome, 'done', `第二轮应正常收工，实际 ${String(second.outcome)}`)
    assert.equal(handle.memory.state.endCalls, 2, '第二轮收尾也要调 endDream')
    return 'failed：endDream=1、failures=1、count=0；/dream now 起了第二轮（done），endDream 累计 2'
  } finally {
    await handle.cleanup()
  }
})

// 13. 日志截断时 .lock 锚点一起回收，孤儿锁也清掉
await assertion(13, '锁锚点随日志一起回收，孤儿 .lock 被清掉', async () => {
  const handle = await newScenario({})
  try {
    const dir = homePath('memory', 'dreams')
    mkdirSync(dir, { recursive: true })
    const baseSeconds = Math.floor(realNow() / 1000)
    for (let index = 0; index < 36; index += 1) {
      const name = `old-${String(index).padStart(3, '0')}.jsonl`
      const file = join(dir, name)
      writeFileSync(file, `${JSON.stringify({ type: 'meta', id: name, cwd: workspace, createdAt: 0 })}\n`, 'utf8')
      // 锁的内容本轮不验：只验这个锚点文件在不在（OS 锁与文件锁都会留下它）。
      writeFileSync(`${file}.lock`, `${JSON.stringify({ pid: process.pid, birth: 0, at: 0, how: 'os' })}\n`, 'utf8')
      const stamp = baseSeconds - (index + 1) * 60
      utimesSync(file, stamp, stamp)
    }
    // 老版本只删 jsonl 留下的孤儿锁：没有对应日志，必须一并清掉。
    for (const orphan of ['orphan-a.jsonl.lock', 'orphan-b.jsonl.lock']) {
      writeFileSync(join(dir, orphan), '{"pid":0,"birth":0,"at":0,"how":"os"}\n', 'utf8')
    }

    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    await realDelay(120)

    const files = listDreamFiles()
    const locks = listLockFiles()
    assert.equal(files.length, 30, `dream 目录应只留 30 个 .jsonl，实际 ${String(files.length)} 个`)
    assert.equal(locks.length, 30, `锁锚点应跟着日志只留 30 个，实际 ${String(locks.length)} 个：${locks.join(', ')}`)
    assert.ok(files.includes(basename(record.file)), '正在写的这一条日志必须还在')
    assert.ok(locks.includes(`${basename(record.file)}.lock`), '正在写的这一条日志的锁锚点也应在')
    assert.ok(!locks.includes('orphan-a.jsonl.lock') && !locks.includes('orphan-b.jsonl.lock'), '孤儿锁应被清掉')
    assert.ok(!locks.includes('old-035.jsonl.lock'), '被删掉的最旧日志的锁也应被删')
    assert.ok(locks.includes('old-028.jsonl.lock'), '保留边界上的旧日志的锁应还在')
    const jsonlSet = new Set(files)
    for (const name of locks) {
      assert.ok(jsonlSet.has(name.slice(0, -'.lock'.length)), `留下了一个没有对应日志的孤儿锁：${name}`)
    }
    return '37 个 .jsonl → 30 个；39 个 .lock → 30 个（2 个孤儿锁已清）'
  } finally {
    await handle.cleanup()
  }
})

// 14. 做梦会话连续写失败不污染普通会话的失败计数
await assertion(14, '做梦会话连续写失败不污染普通会话的失败计数', async () => {
  clock.now += 3_600_000
  resetHome()
  // 这条验的是「失败计数按会话隔离」，与 M2 降频策略无关：显式关掉 `feedbackOnly`，
  // 让后面的合格写入走直写通道，否则普通会话的 fact add 会被排进待沉淀队列（见第 16 条）。
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const dreamScope = { sessionId: 'probe-dream-session', cwd: workspace }
    let lastFailure = ''
    for (let round = 0; round < 3; round += 1) {
      // replace 定位不到旧条目 → 真写入失败，走 `memory/index.ts:652-654` 的失败计数。
      const out = String(
        await mem.tool.run({ target: 'memory', action: 'replace', old_text: '不存在的旧条目', content: '替换内容' }, dreamScope),
      )
      assert.ok(out.includes('没写进去'), `第 ${String(round + 1)} 次写失败应回「没写进去」，实际「${out.slice(0, 80)}」`)
      lastFailure = out
    }
    assert.match(lastFailure, /第三次没写进去/u, '第三次失败应提示这是本轮第三次')
    // 换普通会话 id 做一次合格写入：旧实现（插件级整数计数）这里会被「这一轮已经连着几次写不进」拒掉。
    const out = String(
      await mem.tool.run(
        { target: 'memory', action: 'add', content: '普通会话的合格写入' },
        { sessionId: 'probe-user-session', cwd: workspace },
      ),
    )
    assert.ok(
      !out.includes('这一轮已经连着几次写不进记忆了'),
      `普通会话的写入被做梦会话的失败计数误伤：「${out.slice(0, 80)}」`,
    )
    assert.ok(out.includes('已更新'), `普通会话的合格写入应成功，实际「${out.slice(0, 80)}」`)
    const written = mem.service
      .cells(workspace)
      .flatMap((cell) => cell.entries)
      .some((entry) => entry.includes('普通会话的合格写入'))
    assert.equal(written, true, '合格写入应真的落盘')
    return '做梦会话 3 次失败（第三次提示本轮第三次）之后，普通会话的合格写入未被拒且已落盘'
  } finally {
    await mem.cleanup()
  }
})

// 15. 做梦轮禁「队列外」新增，且只能动开工快照里的条目（M2 边界，memory/index.ts:459-504）
await assertion(15, '做梦轮禁队列外新增，且只能动开工快照里的条目', async () => {
  clock.now += 3_600_000
  resetHome()
  // 这条验的是做梦边界，不是审批：显式关掉 `feedbackOnly`，免得下面「开工后普通会话写入」
  // 被策略闸排进队列（那条要走直写通道才能证明「快照里没有开工后才写的条目」）；同时显式
  // 关掉 `writeApproval`——M6 语义下审批开着时做梦轮整轮只出报告（第 11 条），15b/15c 会
  // 停在「只出报告」而走不到「快照外拒改 / 快照内放行」的后半段。
  const mem = await mountMemory({ config: { writeApproval: false, feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  /** 开工前就存在的种子：既让这一轮真跑起来，也做「快照内放行」的改写对象。 */
  const seedText = '探针边界种子：提交前先跑 node scripts/check-core.mjs'
  const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: seedText }], workspace)
  assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  // 预置一条队列事实：15a 要反向验证「被边界拒掉的 add 没有混进队列」。
  const queuedText = '队列里的另一条事实：与这一轮的 add 无关'
  writePendingItems([pendingItemOf('pend-15-base', queuedText, clock.now - 1000)])
  /** 工作区这一格现在的条目正文（断言「条目没变」用）。 */
  const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
  const baselineCount = entriesOf().length

  // 15a：真做梦轮发 add（runner → 做梦会话作用域 → 工具），应被边界挡在审批之前。
  let addOutput = ''
  const realTool = mem.tool
  const memoryTool = {
    ...realTool,
    async run(args, scope) {
      const out = await realTool.run(args, scope)
      addOutput = String(out)
      return out
    },
  }
  const handle = await mountDream({
    behavior: toolThenFinal(
      'call-boundary-add',
      'memory',
      JSON.stringify({ target: 'workspace', action: 'add', content: '做梦轮想偷偷新增的条目' }),
    ),
    tools: [memoryTool, ...createTools().filter((tool) => tool.name !== 'memory')],
    memoryService: mem.service,
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    // 等这一轮的 finally 把端上的做梦状态收干净，再手动置下一次（否则会被迟到的 endDream 清掉）。
    await realDelay(30)
    assert.equal(record.outcome, 'done', `被边界拒一次后应能收尾，实际 ${String(record.outcome)}`)
    // M2 的边界话术以 `dreamBoundaryOf` 的实际回话为准（`memory/index.ts:475-480`）。
    assert.match(addOutput, /做梦轮只新增队列里的事实/u, `做梦轮队列外的 add 应被边界拒掉，实际「${addOutput.slice(0, 120)}」`)
    const afterAdd = entriesOf()
    assert.equal(afterAdd.length, baselineCount, `被拒的新增不该落盘：条目数 ${String(baselineCount)} → ${String(afterAdd.length)}`)
    assert.equal(afterAdd.some((entry) => entry.includes('做梦轮想偷偷新增的条目')), false, '被拒的新增内容不该出现在记忆里')
    // 反向断言：这条被拒的 add 正文也不该进待沉淀队列（队列里仍只有开工前那条）。
    const refusedQueue = readPendingItems()
    assert.equal(
      (refusedQueue ?? []).some((item) => item.content.includes('做梦轮想偷偷新增的条目')),
      false,
      `被边界拒掉的 add 不该进队列，实际 ${JSON.stringify((refusedQueue ?? []).map((item) => item.content))}`,
    )
    assert.equal(
      refusedQueue?.length ?? 0,
      1,
      `队列应仍是开工前那一条，实际 ${String(refusedQueue?.length ?? 0)} 条`,
    )

    // 15b/15c：直接置上做梦状态（beginDream），好在「开工之后」插一条普通会话写入。
    const dreamScope = { sessionId: 'probe-dream-boundary', cwd: workspace }
    const brief = mem.service.beginDream({ sessionId: dreamScope.sessionId, cwd: workspace })
    /** 给报告留证的原文与条目数（好让探针输出本身就能当证据引用）。 */
    const evidence = { outside: '', inside: '', afterAdd: baselineCount, afterOutside: baselineCount, afterInside: baselineCount }
    try {
      const externalText = '开工后普通会话写入的新条目'
      const external = String(
        await mem.tool.run({ target: 'workspace', action: 'add', content: externalText }, { sessionId: 'probe-user-session', cwd: workspace }),
      )
      assert.ok(external.includes('已更新'), `开工后普通会话的写入应成功，实际「${external.slice(0, 80)}」`)
      assert.equal(brief.cells.some((cell) => cell.text.includes(externalText)), false, '快照里不该有开工之后才写入的条目')

      // 15b：快照外的条目拒改。
      const outside = String(
        await mem.tool.run(
          { target: 'workspace', action: 'replace', old_text: externalText, content: '做梦轮不该改到的新内容' },
          dreamScope,
        ),
      )
      assert.match(outside, /不在这一轮的候选/u, `快照外条目应被拒，实际「${outside.slice(0, 120)}」`)
      const afterOutside = entriesOf()
      evidence.outside = outside.split('\n')[0]
      evidence.afterOutside = afterOutside.length
      assert.ok(afterOutside.some((entry) => entry.includes(externalText)), '被拒的条目内容不该被改掉')
      assert.equal(afterOutside.some((entry) => entry.includes('做梦轮不该改到的新内容')), false, '被拒的新内容不该落盘')

      // 15c：快照内的条目放行。
      const inside = String(
        await mem.tool.run(
          { target: 'workspace', action: 'replace', old_text: seedText, content: '做梦轮改写后的边界种子' },
          dreamScope,
        ),
      )
      assert.ok(inside.includes('已更新'), `快照内条目应可改，实际「${inside.slice(0, 120)}」`)
      const afterInside = entriesOf()
      evidence.inside = inside.split('\n')[0]
      evidence.afterInside = afterInside.length
      assert.ok(afterInside.some((entry) => entry.includes('做梦轮改写后的边界种子')), '快照内条目应被真的改写')
      assert.equal(afterInside.some((entry) => entry.includes(seedText)), false, '被改写掉的种子原文不该还在')

      // 这条断言里 writeApproval 是关着的：做梦轮三次写入都该直接落到边界判定（拒/放行），
      // 一次审批卡都不弹；15b 那次普通会话写入同样不该弹（审批关了）。
      assert.equal(
        mem.approval.calls,
        0,
        `writeApproval=false 时不该弹审批卡，实际问了 ${String(mem.approval.calls)} 次`,
      )
    } finally {
      mem.service.endDream()
    }
    evidence.afterAdd = afterAdd.length
    return [
      `队列外 add→「做梦轮只新增队列里的事实」，条目 ${String(baselineCount)}→${String(evidence.afterAdd)} 条、队列仍 1 条`,
      `快照外 replace→「${evidence.outside}」，条目 ${String(evidence.afterOutside)} 条、原文未动`,
      `快照内 replace→「${evidence.inside}」，条目 ${String(evidence.afterInside)} 条、种子被改写`,
      'approval.decide 0 次（writeApproval=false，边界判定与落盘都不经过审批）',
    ].join('；')
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 七、M2 降频与待沉淀队列（第 16～20 条）
 * ──────────────────────────────────────────────────────────────────────────── */

// 16. 主回合 fact 入队：回话、磁盘、条目数、以及「策略入队不碰失败熔断」
await assertion(16, '主回合 fact 入队：回话含「待沉淀队列」、正文进 .pending.json、不落盘、连撞 3 条不触发熔断', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
    const baseline = entriesOf().length
    const texts = ['待沉淀甲：发布前先跑全量门禁', '待沉淀乙：数据库迁移只从 dev 分支走', '待沉淀丙：提交信息用中文写']
    for (const [index, text] of texts.entries()) {
      const out = await runUserMemory(mem, { target: 'workspace', action: 'add', content: text })
      assert.ok(out.includes('待沉淀队列'), `第 ${String(index + 1)} 条 fact 应入队，实际「${out.slice(0, 80)}」`)
      assert.equal(out.includes('这一轮已经连着几次写不进记忆了'), false, `策略入队不是写失败，不该出现熔断话术：「${out.slice(0, 80)}」`)
      assert.equal(out.includes('没写进去'), false, `策略入队不该报写失败：「${out.slice(0, 80)}」`)
    }
    // 第 4 条：连撞 3 条之后照样能入队——证明策略路径没有把次数记进 `failedWrites`
    //（记进去的话第 4 次会在工具入口被「这一轮已经连着几次写不进」直接拦住）。
    const fourth = '待沉淀丁：做梦轮只消化队列里的事实'
    const out4 = await runUserMemory(mem, { target: 'workspace', action: 'add', content: fourth })
    assert.ok(out4.includes('待沉淀队列'), `第 4 条 fact 应仍能入队，实际「${out4.slice(0, 80)}」`)
    assert.ok(out4.includes('队列现在 4 条'), `回话应报队列共 4 条，实际「${out4.slice(0, 80)}」`)
    assert.equal(out4.includes('这一轮已经连着几次写不进记忆了'), false, '第 4 条也不该被熔断话术挡住')
    const items = readPendingItems() ?? []
    assert.equal(items.length, 4, `队列应有 4 条，实际 ${String(items.length)} 条`)
    for (const text of [...texts, fourth]) assert.ok(items.some((item) => item.content === text), `队列里应有「${text}」`)
    const afterCount = entriesOf().length
    assert.equal(afterCount, baseline, `入队不该落盘：条目数 ${String(baseline)} → ${String(afterCount)}`)
    return `4 条 fact 全部入队（队列 4 条），记忆条目 ${String(baseline)}→${String(afterCount)} 条，回话无熔断话术`
  } finally {
    await mem.cleanup()
  }
})

// 17. feedback / remove / explicit 三条直写通道
await assertion(17, 'feedback / remove / explicit 三条直写通道：落盘成功、队列不增', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  let evidence = ''
  try {
    const entriesOf = () => mem.service.cells(workspace).flatMap((cell) => cell.entries)
    // 先入队一条 fact：给「队列不增」一个真实基数（也把 `.pending.json` 建出来）。
    const queued = await runUserMemory(mem, { target: 'workspace', action: 'add', content: '队列基数：这条 fact 应当留在队列里' })
    assert.ok(queued.includes('待沉淀队列'), `基数 fact 应入队，实际「${queued.slice(0, 80)}」`)
    const baselineQueue = pendingCount()
    assert.equal(baselineQueue, 1, `基数队列应为 1 条，实际 ${String(baselineQueue)} 条`)

    // 17a：feedback 直写。
    const feedbackText = '用户纠正过：所有回话都用中文'
    const fb = await runUserMemory(mem, { target: 'user', action: 'add', type: 'feedback', content: feedbackText })
    assert.ok(fb.includes('已更新'), `feedback 应直写成功，实际「${fb.slice(0, 80)}」`)
    assert.ok(entriesOf().some((entry) => entry.includes(feedbackText)), 'feedback 应真的落盘')
    assert.equal(pendingCount(), baselineQueue, `feedback 直写不该进队列，实际 ${String(pendingCount())} 条`)

    // 17b：remove 直写。种两条再删一条：`memory.ts:389-391` 不许一批把整格清空，
    // 所以留一条垫着才能真正走到「删除了」这条路径。
    const removable = '待删除的种子事实：用完就删'
    const keeper = '留下的种子事实：这条不动'
    const seeded = mem.service.write(
      [
        { target: 'workspace', action: 'add', content: removable },
        { target: 'workspace', action: 'add', content: keeper },
      ],
      workspace,
    )
    assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
    assert.ok(entriesOf().some((entry) => entry.includes(removable)), '待删的种子条目应先落在盘上')
    const removed = await runUserMemory(mem, { target: 'workspace', action: 'remove', old_text: removable })
    assert.ok(removed.includes('已更新'), `remove 应直写成功，实际「${removed.slice(0, 80)}」`)
    assert.equal(entriesOf().some((entry) => entry.includes(removable)), false, 'remove 应真的删掉条目')
    assert.ok(entriesOf().some((entry) => entry.includes(keeper)), '另一条不该被连带删掉')
    assert.equal(pendingCount(), baselineQueue, `remove 直写不该进队列，实际 ${String(pendingCount())} 条`)
    evidence = `feedback 落盘且队列 ${String(baselineQueue)} 条不变；remove 删掉条目且队列 ${String(baselineQueue)} 条不变`
  } finally {
    await mem.cleanup()
  }

  // 17c：explicit 直写。用户最后一句说了「记住」，这条 fact 必须直接落盘、不排队。
  resetHome()
  const explicitSessionId = 'probe-explicit-session'
  const explicitMessages = [{ role: 'user', content: '记住：发布前必须先跑 node scripts/check-core.mjs' }]
  const explicitText = '发布前必须先跑 node scripts/check-core.mjs'
  const explicit = await mountMemory({
    sessionId: explicitSessionId,
    messages: explicitMessages,
    sessions: { [explicitSessionId]: { meta: { id: explicitSessionId, cwd: workspace }, messages: explicitMessages } },
  })
  try {
    const out = await runUserMemory(explicit, { target: 'workspace', action: 'add', content: explicitText }, explicitSessionId)
    assert.ok(out.includes('已更新'), `explicit 轮的 fact 应直写成功，实际「${out.slice(0, 80)}」`)
    const landed = explicit.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.ok(landed.some((entry) => entry.includes(explicitText)), 'explicit 直写应真的落盘')
    assert.equal(pendingCount(), 0, `explicit 直写不该进队列，实际 ${String(pendingCount())} 条`)
    return `${evidence}；explicit 落盘且队列 0 条`
  } finally {
    await explicit.cleanup()
  }
})

// 18. 队列三条硬约束（上限 200 / 同正文去重 / 30 天过期，memory-pending.ts:89-103）
await assertion(18, '队列三条硬约束：上限 200 淘汰最老、同正文去重留新、30 天过期剔除', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    const now = clock.now
    /** 走真工具入队一条，顺带把工作区目录与 `.pending.json` 建出来。 */
    const queueOne = async (text) => {
      const out = await runUserMemory(mem, { target: 'workspace', action: 'add', content: text })
      assert.ok(out.includes('待沉淀队列'), `这条 fact 应入队，实际「${out.slice(0, 80)}」`)
      return out
    }

    // 18a 上限 200：预置 205 条（p000 最老），再真入队一条 → 截到 200、淘汰最老 6 条。
    await queueOne('上限前置：先把队列文件建出来')
    const presets = []
    for (let index = 0; index < 205; index += 1) {
      presets.push(pendingItemOf(`p${String(index).padStart(3, '0')}`, `上限预置事实 ${String(index)}`, now - (205 - index) * 1000))
    }
    writePendingItems(presets)
    const capOut = await queueOne('上限之后新入队的一条')
    assert.ok(capOut.includes('队列现在 200 条'), `入队后回话应报 200 条，实际「${capOut.slice(0, 80)}」`)
    let items = readPendingItems() ?? []
    assert.equal(items.length, 200, `队列上限应为 200 条，实际 ${String(items.length)} 条`)
    assert.ok(items.some((item) => item.content === '上限之后新入队的一条'), '新入队的那条应在队列里')
    for (const id of ['p000', 'p001', 'p002', 'p003', 'p004', 'p005']) {
      assert.equal(items.some((item) => item.id === id), false, `最老的 ${id} 应被淘汰`)
    }
    assert.ok(items.some((item) => item.id === 'p006'), '保留边界上的 p006 应在')
    assert.ok(items.some((item) => item.id === 'p204'), '最新预置的 p204 应在')

    // 18b 同正文去重：预置两条正文相同、`at` 不同的条目，读回只剩较新那条。
    resetHome()
    await queueOne('去重前置：先把队列文件建出来')
    const dupNewerAt = now - 3_600_000
    writePendingItems([
      pendingItemOf('dup-old', '同一条正文：构建先跑 build', now - 7_200_000),
      pendingItemOf('dup-new', '同一条正文：构建先跑 build', dupNewerAt),
      pendingItemOf('keep-1', '另一条不相干的事实', now - 1000),
    ])
    await queueOne('去重检查之后再入队一条')
    items = readPendingItems() ?? []
    const dup = items.filter((item) => item.content === '同一条正文：构建先跑 build')
    assert.equal(dup.length, 1, `同正文去重后应剩 1 条，实际 ${String(dup.length)} 条`)
    assert.equal(dup[0].id, 'dup-new', `留下的应是较新的那条，实际 ${String(dup[0].id)}`)
    assert.equal(dup[0].at, dupNewerAt, `留下的条目 at 应是较新的时刻，实际 ${String(dup[0].at)}`)

    // 18c 30 天过期：预置一条 31 天前的，读回不含它。
    resetHome()
    await queueOne('过期前置：先把队列文件建出来')
    writePendingItems([
      pendingItemOf('stale-1', '31 天前的老事实：早该淘汰', now - 31 * 24 * 60 * 60 * 1000),
      pendingItemOf('fresh-1', '还在 30 天窗口内的事实', now - 86_400_000),
    ])
    const expiryOut = await queueOne('过期检查之后再入队一条')
    assert.ok(expiryOut.includes('队列现在 2 条'), `31 天前那条该被剔除后只剩 2 条，实际回话「${expiryOut.slice(0, 80)}」`)
    items = readPendingItems() ?? []
    assert.equal(items.some((item) => item.id === 'stale-1'), false, '31 天前的条目应被剔除')
    assert.equal(items.length, 2, `有效条目应只剩 2 条，实际 ${String(items.length)} 条`)
    return '上限 205+1→200（淘汰 p000..p005）；同正文 2→1 且留较新（dup-new）；31 天前条目读回已剔除'
  } finally {
    await mem.cleanup()
  }
})

// 19. 做梦端到端消化队列：命中条目落盘 + 出队，另一条留着，提示词含队列段且不泄露内部 id
await assertion(19, '做梦端到端消化队列：命中条目落盘并出队、另一条留着、提示词含队列段且不带内部 id', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  try {
    // 种子条目：runner.ts:201-206 在「一条记忆都没有、队列也空」时直接 skipped，
    // 给一条真记忆让这一轮真的跑起来。
    const seedText = '做梦种子：构建先跑 pnpm run build'
    const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: seedText }], workspace)
    assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
    // 用真主回合入队两条，拿到真 id 与真正文（比手写条目更贴近线上形状）。
    const first = '队列条目一：发布前先跑全量门禁'
    const second = '队列条目二：迁移脚本只从 dev 分支执行'
    await runUserMemory(mem, { target: 'workspace', action: 'add', content: first })
    await runUserMemory(mem, { target: 'workspace', action: 'add', content: second })
    const queued = readPendingItems() ?? []
    assert.equal(queued.length, 2, `预置队列应有 2 条，实际 ${String(queued.length)} 条`)
    const firstItem = queued.find((item) => item.content === first)
    const secondItem = queued.find((item) => item.content === second)
    assert.ok(firstItem !== undefined && secondItem !== undefined, '两条队列条目都应能按正文找到')

    // 起一轮真做梦：模型调 memory 的 add，`content` 用队列里第一条的正文原文、target 一致。
    const handle = await mountDream({
      behavior: toolThenFinal('call-consume', 'memory', JSON.stringify({ target: 'workspace', action: 'add', content: first })),
      tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
      memoryService: mem.service,
    })
    try {
      await triggerIdle(handle)
      const record = await waitDreamRecord()
      await waitDreamFile(record)
      assert.equal(record.outcome, 'done', `这一轮应记 done，实际 ${String(record.outcome)}`)
      // ① 命中的那条真落盘进记忆。
      const entries = mem.service.cells(workspace).flatMap((cell) => cell.entries)
      assert.ok(entries.some((entry) => entry.includes(first)), `队列条目一应真的落盘，实际 ${JSON.stringify(entries)}`)
      // ② 队列里它被删掉、另一条仍在。
      const after = readPendingItems() ?? []
      assert.equal(after.length, 1, `消化一条后队列应剩 1 条，实际 ${String(after.length)} 条`)
      assert.equal(after[0]?.content, second, `剩下的应是队列条目二，实际「${String(after[0]?.content)}」`)
      assert.equal(after.some((item) => item.id === firstItem.id), false, '被消化的条目 id 不该还在队列里')
      // ③ 系统提示里有【待沉淀队列】段与两条正文，且不出现内部 id。
      const system = handle.llm.calls[0]?.request?.messages?.[0]
      assert.ok(system !== undefined, '模型侧一次请求都没收到')
      const prompt = typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
      assert.ok(prompt.includes('【待沉淀队列】'), '系统提示应带【待沉淀队列】段')
      assert.ok(prompt.includes(first), '系统提示应带队列条目一的正文')
      assert.ok(prompt.includes(second), '系统提示应带队列条目二的正文')
      assert.equal(prompt.includes(firstItem.id), false, `系统提示不该带队列内部 id ${firstItem.id}`)
      assert.equal(prompt.includes(secondItem.id), false, `系统提示不该带队列内部 id ${secondItem.id}`)
      return `「${first}」落盘并从队列删掉（剩 1 条「${second}」）；提示词含【待沉淀队列】+两条正文、不含 id ${firstItem.id}/${secondItem.id}`
    } finally {
      await handle.cleanup()
    }
  } finally {
    await mem.cleanup()
  }
})

// 20. 自动复盘默认关（memory.ts:110-111），显式开 true 后节拍器能触发
await assertion(20, '复盘默认关：配置读出 false、满轮数不起复盘；显式开 true 后能触发', async () => {
  clock.now += 3_600_000
  resetHome()
  const reviewMessages = [{ role: 'user', content: '这个仓库的构建命令是什么，帮我确认一下' }]
  // 默认配置（不写 reviewEnabled）：配置读出来是 false，且轮数满了也不起复盘。
  const off = await mountMemory({ config: { reviewEveryTurns: 1 }, messages: reviewMessages })
  try {
    const configOf = off.service.config()
    assert.equal(configOf.reviewEnabled, false, `默认配置的 reviewEnabled 应为 false，实际 ${String(configOf.reviewEnabled)}`)
    for (let turn = 0; turn < 3; turn += 1) off.bus.emit('dsc/turn-end', 'completed')
    assert.equal(off.followups.length, 0, `复盘默认关时满轮数也不该起复盘轮，实际起了 ${String(off.followups.length)} 次`)
  } finally {
    await off.cleanup()
  }

  // 显式开 true：同一个节拍器能把复盘轮叫起来（证明上一条 0 是配置关的，不是接线断了）。
  resetHome()
  const on = await mountMemory({ config: { reviewEnabled: true, reviewEveryTurns: 1 }, messages: reviewMessages })
  try {
    assert.equal(on.service.config().reviewEnabled, true, '显式开 true 后配置应读回 true')
    on.bus.emit('dsc/turn-end', 'completed')
    assert.equal(on.followups.length, 1, `显式开 true 后满一轮应起 1 次复盘，实际 ${String(on.followups.length)} 次`)
    const reviewPrompt = String(on.followups[0]?.[0] ?? '')
    assert.ok(reviewPrompt.includes('【记忆复盘】'), `复盘提示应以【记忆复盘】开头，实际「${reviewPrompt.slice(0, 60)}」`)
    return '默认 reviewEnabled=false 且 3 轮 0 次复盘；显式 true + reviewEveryTurns=1 时 1 轮起 1 次「【记忆复盘】」'
  } finally {
    await on.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 八、M3 核对候选、判定与出处台账（第 21～31 条）
 *
 * 这一节全部走「真 memory 插件 + 真 beginDream/endDream/memory 工具 + 假模型」：
 * 候选是插件按真盘算的，判定经真工具的 `verdicts` 分支落盘，台账由真 endDream 写。
 * 假模型只负责「第几步喊 memory 工具、参数长什么样」。
 * ──────────────────────────────────────────────────────────────────────────── */

// 21. M3 候选：beginDream 的 candidates 分类正确、上限 5，系统提示有【核对候选】段且不含内部 key
await assertion(21, 'M3 候选：stale / dead-weight / fresh 各归一类、最多 5 条；系统提示有【核对候选】段且不含候选内部 key', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const staleText = '陈旧候选：构建先跑 node scripts/check-core.mjs'
  const deadText = '死重候选：数据库迁移只从 dev 分支走'
  const freshText = '新鲜候选：所有回话都用中文'
  for (const text of [staleText, deadText]) {
    const written = mem.service.write([{ target: 'workspace', action: 'add', content: text }], workspace)
    assert.equal(written.ok, true, `种子条目「${text}」应写入成功，实际 ${JSON.stringify(written)}`)
  }
  // 死重：注入 3 轮、一次没被引用；最近一天动过，好躲开 stale 的 60 天口径（`memory.ts:113`）。
  writeUsage({
    [keyOf('workspace', deadText)]: {
      count: 0,
      last: clock.now - 86_400_000,
      injected: 3,
      lastInjected: clock.now - 86_400_000,
    },
  })
  // 新鲜：普通会话的 feedback 直写会记出处（source=agent、at=现在），按「写入不到 24 小时」进候选。
  const freshReply = await runUserMemory(mem, { target: 'user', action: 'add', type: 'feedback', content: freshText })
  assert.ok(freshReply.includes('已更新'), `新鲜候选的种子应直写成功，实际「${freshReply.slice(0, 80)}」`)

  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: () => FINAL_RESULT,
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  /** 模型第 n 次请求收到的系统提示正文。 */
  const promptOf = (callIndex) => {
    const system = handle.llm.calls[callIndex]?.request?.messages?.[0]
    assert.ok(system !== undefined, `模型侧第 ${String(callIndex + 1)} 次请求没收到`)
    return typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
  }
  /** 系统提示里【核对候选】那一段（从段名到下一段名）。 */
  const candidateSectionOf = (prompt) => {
    const start = prompt.indexOf('【核对候选】')
    assert.ok(start >= 0, '系统提示缺【核对候选】段')
    const end = prompt.indexOf('【待沉淀队列】')
    assert.ok(end > start, '系统提示里【核对候选】后面没有【待沉淀队列】段，取不出候选段边界')
    return prompt.slice(start, end)
  }
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    const firstBrief = captured.captured.brief
    assert.ok(firstBrief !== undefined, '这一轮没拿到 beginDream 的开工快照')
    assert.equal(
      firstBrief.candidates.length,
      3,
      `三条来源不同的条目应各归一类，实际候选 ${String(firstBrief.candidates.length)} 条`,
    )
    const reasonOf = (text) => firstBrief.candidates.find((candidate) => candidate.text === text)?.reason
    assert.equal(reasonOf(staleText), 'stale', `没有台账、从没被引用过的老条目应算「久未使用」，实际「${String(reasonOf(staleText))}」`)
    assert.equal(reasonOf(deadText), 'dead-weight', `注入 3 轮零引用应算「死重」，实际「${String(reasonOf(deadText))}」`)
    assert.equal(reasonOf(freshText), 'fresh', `刚写入且带出处台账的条目应算「新写入待核对」，实际「${String(reasonOf(freshText))}」`)
    const freshCandidate = firstBrief.candidates.find((candidate) => candidate.text === freshText)
    assert.equal(freshCandidate?.target, 'user', '新鲜候选应带它所在的那一格 user')
    assert.equal(freshCandidate?.type, 'feedback', '候选的 type 应是去掉类型前缀后的 feedback')

    const firstPrompt = promptOf(0)
    const firstSection = candidateSectionOf(firstPrompt)
    for (const candidate of firstBrief.candidates) {
      assert.ok(firstSection.includes(candidate.text), `【核对候选】段应列出候选正文「${candidate.text}」`)
      assert.equal(firstPrompt.includes(candidate.key), false, `系统提示不该出现候选内部 key ${candidate.key}`)
    }

    // 上限：再加 4 条陈旧条目，凑满 5 条陈旧候选，死重 / 新鲜两类应被 max 截掉。
    const extraTexts = ['上限候选甲：发布前先跑全量门禁', '上限候选乙：迁移只从 dev 走', '上限候选丙：提交信息用中文写', '上限候选丁：做梦只消化队列']
    for (const text of extraTexts) {
      const written = mem.service.write([{ target: 'workspace', action: 'add', content: text }], workspace)
      assert.equal(written.ok, true, `上限场景的种子「${text}」应写入成功，实际 ${JSON.stringify(written)}`)
    }
    await realDelay(30) // 等上一轮 finally 放开 running 锁，`/dream now` 才起得来
    const notices = await runDreamNow(handle)
    assert.ok(
      !notices.some((text) => text.includes('已经有一轮做梦在跑了') || text.includes('这一轮先不做梦')),
      `/dream now 没起来：${notices.join(' / ')}`,
    )
    await waitFor('第二轮做梦记进账本', () => (readLedger()?.records?.length ?? 0) >= 2)
    await realDelay(30)
    const secondBrief = captured.captured.brief
    assert.equal(secondBrief.cells.length, 7, `第二轮开工快照应有 7 条条目，实际 ${String(secondBrief.cells.length)} 条`)
    assert.equal(secondBrief.candidates.length, 5, `候选上限应是 5 条，实际 ${String(secondBrief.candidates.length)} 条`)
    assert.deepEqual(
      [...new Set(secondBrief.candidates.map((candidate) => candidate.reason))],
      ['stale'],
      '5 条陈旧候选已占满名额，死重 / 新鲜两类应被上限截掉',
    )
    const secondPrompt = promptOf(1)
    const secondSection = candidateSectionOf(secondPrompt)
    for (const candidate of secondBrief.candidates) {
      assert.ok(secondSection.includes(candidate.text), `第二轮【核对候选】段应列出候选正文「${candidate.text}」`)
      assert.equal(secondPrompt.includes(candidate.key), false, `第二轮系统提示不该出现候选内部 key ${candidate.key}`)
    }
    return [
      '3 条候选各归一类（stale / dead-weight / fresh，fresh 在 user 格、type=feedback）',
      '补到 7 条后候选截到 5 条且全是 stale（死重 / 新鲜被上限挤掉）',
      '两轮提示词都有【核对候选】段与候选正文、都不含候选 key',
    ].join('；')
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 22. 合法 quote 的 corrected 走到底：正文改写、.verify.json、出处台账、账本 verdicts、/dream list
await assertion(22, '合法 quote 的 corrected：磁盘正文换成新正文、.verify.json 记 corrected 与新正文指纹、出处记 dream、账本 verdicts 与 /dream list 都能看到', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const oldText = '待纠正条目：构建先跑 pnpm run build'
  const seeded = mem.service.write([{ target: 'workspace', action: 'add', content: oldText }], workspace)
  assert.equal(seeded.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  const quote = 'pnpm run build'
  const newText = '构建口径已改：先 pnpm install，再 pnpm run build'
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-verdict-corrected', {
        verdicts: [{ old_text: oldText, verdict: 'corrected', content: newText, quote }],
      }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const brief = captured.captured.brief
    assert.ok(
      brief?.candidates.some((candidate) => candidate.text === oldText),
      '种子条目应进这一轮的核对候选（否则 corrected 没有合法目标）',
    )
    const toolRow = toolRowOf(rows, 'call-verdict-corrected')
    assert.match(
      String(toolRow.text),
      /核对完成：确认 0 条、纠正 1 条、删除 0 条/u,
      `判定回执应报纠正 1 条，实际「${String(toolRow.text).slice(0, 120)}」`,
    )
    // ① 磁盘上的条目正文换成新正文（直接读文件，不只看服务缓存）。
    const disk = memoryFileText('workspace')
    assert.ok(typeof disk === 'string' && disk.includes(newText), '磁盘上的条目正文应已改成新正文')
    assert.equal(typeof disk === 'string' && disk.includes(oldText), false, '被纠正掉的原文不该还留在磁盘上')
    // ② .verify.json：entries 有 corrected，history 带新正文与引文。
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    const correctedEntry = Object.values(verify.entries).find((item) => item.verdict === 'corrected')
    assert.ok(correctedEntry !== undefined, `.verify.json 的 entries 应有 corrected 记录，实际 ${JSON.stringify(verify.entries)}`)
    assert.equal(correctedEntry.target, 'workspace', 'corrected 记录应带格子 workspace')
    assert.equal(correctedEntry.sessionId, record.sessionId, 'corrected 记录应带这一轮 dream 会话 id')
    const history = verify.history.find((item) => item.verdict === 'corrected')
    assert.ok(history !== undefined, '.verify.json 的 history 应有 corrected 流水')
    assert.equal(history.text, newText, 'history 的 text 应是纠正后的新正文')
    assert.equal(history.quote, quote, 'history 应记下这次用的引文')
    // ②b newKey 回归（复审建议，保护 R3 那处修复）：corrected 的 `entries` 必须记**新正文的
    // 指纹**（brief §6.1：冷却期对改后的新正文也生效），而且这把指纹要与「按正文全等落盘」
    // 同一把尺子。这里用 node:crypto 独立算，不借被测的 `entryUsageKey`。
    // 注意：**原条目 key 不进 entries**——条目已被改写，原 key 再也算不到候选，记它只是死数据；
    // brief §6.1 与开发单测（verify.spec.ts:249-269，corrected 只记 newKey）都是这个口径。
    const originalKey = sha1Key('workspace', oldText)
    const correctedKey = sha1Key('workspace', newText)
    assert.notEqual(correctedKey, originalKey, '纠正后正文变了，新旧指纹必须不同')
    assert.equal(
      verify.entries[correctedKey]?.verdict,
      'corrected',
      `entries 应记新正文指纹 ${correctedKey} 为 corrected，实际 keys=${JSON.stringify(Object.keys(verify.entries))}`,
    )
    assert.equal(verify.entries[correctedKey]?.target, 'workspace', '新正文指纹的 target 应是 workspace')
    // ③ 出处台账：改写后的新条目记成做梦轮写的。
    const origins = readOrigins()
    const origin = Object.values(origins).find((item) => item.text === newText)
    assert.ok(origin !== undefined, `.origin.json 应记下纠正后的新正文，实际 ${JSON.stringify(Object.values(origins).map((item) => item.text))}`)
    assert.equal(origin.source, 'dream', '出处来源应是 dream')
    assert.equal(origin.sessionId, record.sessionId, '出处的会话应是这一轮 dream 会话')
    // ④ 账本 verdicts + /dream list。
    const rec = readLedger()?.records?.at(-1)
    assert.deepEqual(
      rec?.verdicts,
      { confirmed: 0, corrected: 1, dropped: 0 },
      `账本 verdicts 应记纠正 1 条，实际 ${JSON.stringify(rec?.verdicts)}`,
    )
    const notices = await runDreamCommand(handle, 'list')
    const listText = notices.join('\n')
    assert.ok(
      listText.includes('核对：确认 0 · 纠正 1 · 删除 0'),
      `/dream list 应显示这一轮的核对计数，实际「${listText.slice(0, 200)}」`,
    )
    return `正文改为「${newText}」；.verify.json 记 corrected（history 带 quote）且 entries 有独立算出的新正文指纹；.origin.json 记 dream 来源；账本 verdicts=纠正 1；/dream list 显示「核对：确认 0 · 纠正 1 · 删除 0」`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 23. corrected 拒收：quote 不在新正文里 → 拒绝，磁盘与两份台账一个字节不动
await assertion(23, 'corrected 的 quote 不在新正文里：回执拒绝，记忆文件 / .usage.json / .origin.json 字节不变，不写 .verify.json', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const seedText = '用户纠正过的做法：构建一律用 pnpm'
  const seedReply = await runUserMemory(mem, { target: 'workspace', action: 'add', type: 'feedback', content: seedText })
  assert.ok(seedReply.includes('已更新'), `种子应直写成功，实际「${seedReply.slice(0, 80)}」`)
  // 给种子补一条用量：这样「被拒之后 usage 也没被动」有真东西可比，不是拿「文件不存在」对「文件不存在」。
  writeUsage({ [keyOf('workspace', seedText)]: { count: 1, last: clock.now - 60_000, injected: 0, lastInjected: 0 } })
  const before = {
    memory: memoryFileText('workspace'),
    usage: readFileOrNull(homePath('memory', '.usage.json')),
    origin: readFileOrNull(homePath('memory', '.origin.json')),
  }
  assert.ok(before.memory !== null && before.usage !== null && before.origin !== null, '种子落盘后三份文件都该存在')
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-verdict-bad-quote', {
        // content 里没有 quote 这段原文：判定必须被拒。
        verdicts: [{ old_text: seedText, verdict: 'corrected', content: '构建一律改用 npm', quote: '构建一律用 pnpm' }],
      }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const toolRow = toolRowOf(rows, 'call-verdict-bad-quote')
    assert.match(
      String(toolRow.text),
      /引文必须出现在新正文里/u,
      `引文校验应拒收，实际「${String(toolRow.text).slice(0, 140)}」`,
    )
    assert.equal(memoryFileText('workspace'), before.memory, '被拒的纠正不该改动记忆文件一个字节')
    assert.equal(readFileOrNull(homePath('memory', '.usage.json')), before.usage, '被拒的纠正不该改动 .usage.json')
    assert.equal(readFileOrNull(homePath('memory', '.origin.json')), before.origin, '被拒的纠正不该改写出处台账')
    assert.equal(readVerifyLedger(), null, '被拒的判定不该写 .verify.json')
    assert.equal(readLedger()?.records?.at(-1)?.verdicts, undefined, '被拒的判定不该在账本里留 verdicts 字段')
    return '回执拒绝「引文必须出现在新正文里」；MEMORY.md / .usage.json / .origin.json 字节不变；.verify.json 未创建、账本无 verdicts'
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 24. 越界与归档：非候选条目 replace/remove 被拒；候选条目 remove 放行且进 .archive.md
await assertion(24, '越界被拒：快照内但非候选的条目 replace/remove 都拒并列出候选正文；候选条目 remove 放行且原条目进 .archive.md', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const candidateText = '候选用条目：提交前先跑 node scripts/check-core.mjs'
  const usedText = '已引用过的条目：发布从 dev 分支走'
  for (const text of [candidateText, usedText]) {
    const written = mem.service.write([{ target: 'workspace', action: 'add', content: text }], workspace)
    assert.equal(written.ok, true, `种子条目「${text}」应写入成功，实际 ${JSON.stringify(written)}`)
  }
  // 让 usedText 变成「开工快照里有、但不是候选」：引用过 1 次且最近还在用（不算 stale、不算死重），
  // 又没出处台账（不算新鲜）——正好落在候选边界之外。
  writeUsage({ [keyOf('workspace', usedText)]: { count: 1, last: clock.now - 60_000, injected: 0, lastInjected: 0 } })
  const captured = captureBrief(mem)
  const handle = await mountDream({
    config: { ...DEFAULT_CONFIG, dreamMaxTurns: 8 },
    behavior: stepsThenFinal([
      memoryStep('call-outside-replace', { target: 'workspace', action: 'replace', old_text: usedText, content: '越界改写的内容' }),
      memoryStep('call-outside-remove', { target: 'workspace', action: 'remove', old_text: usedText }),
      memoryStep('call-candidate-remove', { target: 'workspace', action: 'remove', old_text: candidateText }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    const brief = captured.captured.brief
    assert.ok(brief !== undefined, '这一轮没拿到 beginDream 的开工快照')
    const candidateTexts = new Set(brief.candidates.map((candidate) => candidate.text))
    assert.equal(candidateTexts.has(candidateText), true, '陈旧条目应进这一轮的候选')
    assert.equal(candidateTexts.has(usedText), false, '引用过的条目不该进候选')
    assert.ok(brief.cells.some((cell) => cell.text === usedText), 'used 条目应在开工快照里（越界拒的是候选边界，不是「条目不存在」）')

    const replaceText = String(toolRowOf(rows, 'call-outside-replace').text)
    assert.match(replaceText, /不在这一轮的核对候选里/u, `非候选条目的 replace 应被拒，实际「${replaceText.slice(0, 140)}」`)
    assert.ok(replaceText.includes(candidateText), '拒绝回执应列出这一轮的候选正文，让模型知道能改哪几条')
    const removeText = String(toolRowOf(rows, 'call-outside-remove').text)
    assert.match(removeText, /不在这一轮的核对候选里/u, `非候选条目的 remove 应被拒，实际「${removeText.slice(0, 140)}」`)

    const entriesAfter = mem.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.ok(entriesAfter.some((entry) => entry.includes(usedText)), '越界的 replace 不该改掉条目')
    assert.equal(entriesAfter.some((entry) => entry.includes('越界改写的内容')), false, '越界的新正文不该落盘')

    const removeOkText = String(toolRowOf(rows, 'call-candidate-remove').text)
    assert.ok(removeOkText.includes('已更新'), `候选条目 remove 应放行，实际「${removeOkText.slice(0, 120)}」`)
    assert.equal(entriesAfter.some((entry) => entry.includes(candidateText)), false, '候选条目 remove 后不该还在记忆里')
    assert.ok(entriesAfter.some((entry) => entry.includes(usedText)), '另一条不该被连带删掉')
    const archive = archiveTextOf('workspace')
    assert.ok(typeof archive === 'string' && archive.includes(candidateText), `.archive.md 应留档被删的候选原文，实际 ${String(archive)}`)
    assert.equal(typeof archive === 'string' && archive.includes(usedText), false, '越界被拒的条目不该进归档')
    assert.equal(record.outcome, 'done', `被拒两次后应还能收工，实际 ${String(record.outcome)}`)
    return `非候选条目的 replace / remove 都回「不在这一轮的核对候选里」并列出候选正文；候选条目 remove 放行，原条目进 MEMORY.archive.md，另一条没被连带删`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 25. confirmed 不写盘、计数 +1；7 天冷却期内不再进候选，假钟推过 8 天又进
await assertion(25, 'confirmed 不写盘、账本计数 +1 且 .verify.json 记一条；同一 key 7 天内不再进候选，假钟推 8 天后又进', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const confirmedText = '已确认条目：所有回话都用中文'
  const written = mem.service.write([{ target: 'workspace', action: 'add', content: confirmedText }], workspace)
  assert.equal(written.ok, true, `种子条目应写入成功，实际 ${JSON.stringify(written)}`)
  const before = memoryFileText('workspace')
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([memoryStep('call-confirmed', { verdicts: [{ old_text: confirmedText, verdict: 'confirmed' }] })]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const candidate = captured.captured.brief?.candidates.find((item) => item.text === confirmedText)
    assert.ok(candidate !== undefined, '种子条目应进这一轮的候选')
    const key = candidate.key
    const confirmedRow = String(toolRowOf(rows, 'call-confirmed').text)
    assert.match(confirmedRow, /核对完成：确认 1 条、纠正 0 条、删除 0 条/u, `判定回执应报确认 1 条，实际「${confirmedRow.slice(0, 120)}」`)
    assert.equal(memoryFileText('workspace'), before, 'confirmed 不该改动记忆文件')
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    assert.equal(verify.entries[key]?.verdict, 'confirmed', `.verify.json 应记下 ${key} 的 confirmed，实际 ${JSON.stringify(verify.entries[key])}`)
    const rec = readLedger()?.records?.at(-1)
    assert.deepEqual(rec?.verdicts, { confirmed: 1, corrected: 0, dropped: 0 }, `账本 verdicts 应记确认 1 条，实际 ${JSON.stringify(rec?.verdicts)}`)

    // 冷却期：同一 key 在 7 天内不再进下一轮候选（直接调真 beginDream 拿候选）。
    const nextBrief = mem.service.beginDream({ sessionId: 'probe-25-cooldown', cwd: workspace })
    try {
      assert.equal(
        nextBrief.candidates.some((item) => item.key === key),
        false,
        `冷却期内同一 key ${key} 不该再进候选，实际候选 ${JSON.stringify(nextBrief.candidates.map((item) => item.key))}`,
      )
    } finally {
      mem.service.endDream()
    }
    // 假钟推过 8 天：冷却期过了又该进候选——排除的是时间窗，不是永久拉黑。
    clock.now += 8 * 24 * 60 * 60 * 1000
    const laterBrief = mem.service.beginDream({ sessionId: 'probe-25-expired', cwd: workspace })
    try {
      assert.equal(
        laterBrief.candidates.some((item) => item.key === key),
        true,
        '过了 7 天冷却期后同一 key 应重新进候选',
      )
    } finally {
      mem.service.endDream()
    }
    return `confirmed 后 MEMORY.md 字节不变、账本 verdicts=确认 1、.verify.json 记 ${key}；下一轮候选不含它；假钟推 8 天后又进候选`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 26. 核对判定的作用域与互斥：非做梦会话拒、operations+verdicts 同给拒
await assertion(26, '非做梦会话调 verdicts 被拒；做梦会话 operations+verdicts（或 action+verdicts）同给被拒，单给 verdicts 才走到候选校验', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({})
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  let detail = ''
  try {
    // 26a：非做梦会话（普通用户会话 id）调 verdicts。
    const outside = await runUserMemory(mem, { verdicts: [{ old_text: '随便一条', verdict: 'confirmed' }] })
    assert.match(outside, /核对判定只在做梦轮里用/u, `非做梦会话调 verdicts 应被拒，实际「${outside.slice(0, 120)}」`)

    // 26b：做梦会话里同时给两种语义。
    mem.service.beginDream({ sessionId: 'probe-dream-26', cwd: workspace })
    try {
      const scope = {
        sessionId: 'probe-dream-26',
        cwd: workspace,
        sessionPath: join(dscHome, 'sessions', 'probe-dream-26.jsonl'),
        signal: new AbortController().signal,
      }
      const verdicts = [{ old_text: '随便一条', verdict: 'confirmed' }]
      const bothOperations = String(
        await mem.tool.run(
          { verdicts, operations: [{ target: 'workspace', action: 'add', content: '不应落盘的一条' }] },
          scope,
        ),
      )
      assert.match(bothOperations, /一次只做一种：要么 operations，要么 verdicts/u, `operations 与 verdicts 同给应被拒，实际「${bothOperations.slice(0, 120)}」`)
      const bothSingle = String(await mem.tool.run({ verdicts, action: 'add', content: '不应落盘的一条' }, scope))
      assert.match(bothSingle, /一次只做一种：要么 operations，要么 verdicts/u, `action 与 verdicts 同给也应被拒，实际「${bothSingle.slice(0, 120)}」`)
      // 对照：单给 verdicts 会走到候选校验（这里候选为空），证明上面拒的是「给法」不是做梦状态本身。
      const alone = String(await mem.tool.run({ verdicts }, scope))
      assert.match(alone, /不在这一轮的核对候选里/u, `单给 verdicts 应走到候选校验，实际「${alone.slice(0, 160)}」`)
      const entries = mem.service.cells(workspace).flatMap((cell) => cell.entries)
      assert.equal(entries.some((entry) => entry.includes('不应落盘的一条')), false, '互斥被拒的 operations 不该落盘')
    } finally {
      mem.service.endDream()
    }
    detail = '非做梦会话 verdicts→「核对判定只在做梦轮里用」；同给 operations/verdicts 或 action/verdicts→「一次只做一种」；单给 verdicts 才走到候选校验（空候选被拒）；被拒的 add 未落盘'
  } finally {
    await mem.cleanup()
  }
  return detail
})

/* ────────────────────────────────────────────────────────────────────────────
 * 八·二、M3 复审回归（第 27～29 条）
 *
 * 第一轮审查判 FAIL 的两条必须改（候选分类用的 usage 形状不真实、嵌套/跨格正文无法定位）。
 * 这三条只钉修复后的**外部可观察行为**：分类 reason、判定回执、盘上条目与台账内容。
 * ──────────────────────────────────────────────────────────────────────────── */

// 27. 复审 R1 回归：真实 .usage.json 形状（{count:0,last:0,injected:N}）下的候选分类
await assertion(27, 'R1 回归：真实 usage 形状下 injected≥3 算 dead-weight（不是 stale）、injected:0 无出处算 stale、injected:1+1 小时内出处算 fresh', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const heavyText = '死重条目：从没被引用、但注入过 5 轮'
  const staleText = '陈旧条目：没出处也没用量，只能按 0 算很久没动'
  const freshText = '新鲜条目：刚写进来、注入过 1 轮还没被引用'
  for (const text of [heavyText, staleText]) {
    const written = mem.service.write([{ target: 'workspace', action: 'add', content: text }], workspace)
    assert.equal(written.ok, true, `种子条目「${text}」应写入成功，实际 ${JSON.stringify(written)}`)
  }
  const freshReply = await runUserMemory(mem, { target: 'workspace', action: 'add', type: 'feedback', content: freshText })
  assert.ok(freshReply.includes('已更新'), `新鲜条目应直写成功，实际「${freshReply.slice(0, 80)}」`)
  // 真实台账形状：没被引用过的条目 `last` 恒为 0（`bumpInjected` 只动 injected 维），
  // 「最后动过」只能由出处台账给。旧实现把 `usage.last ?? origin.at ?? 0` 当最后时刻，
  // 于是所有没被引用过的条目都先命中 stale，dead-weight 永远出不来。
  writeUsage({
    [keyOf('workspace', heavyText)]: { count: 0, last: 0, injected: 5, lastInjected: clock.now - 3_600_000 },
    [keyOf('workspace', staleText)]: { count: 0, last: 0, injected: 0, lastInjected: 0 },
    [keyOf('workspace', freshText)]: { count: 0, last: 0, injected: 1, lastInjected: clock.now - 1_800_000 },
  })
  // 把「现在」推离写入时刻 30 分钟：新鲜照样成立（阈值 24 小时），但不再是「同一毫秒」的边界。
  clock.now += 30 * 60 * 1000
  const brief = mem.service.beginDream({ sessionId: 'probe-27-candidates', cwd: workspace })
  try {
    const reasonOf = (text) => brief.candidates.find((candidate) => candidate.text === text)?.reason
    assert.equal(reasonOf(heavyText), 'dead-weight', `注入 5 轮零引用应算死重（不是 stale），实际「${String(reasonOf(heavyText))}」`)
    assert.equal(reasonOf(staleText), 'stale', `没出处、injected:0 应算陈旧，实际「${String(reasonOf(staleText))}」`)
    assert.equal(reasonOf(freshText), 'fresh', `injected:1 + 1 小时内出处应算新鲜，实际「${String(reasonOf(freshText))}」`)
    const counts = { 'dead-weight': 0, stale: 0, fresh: 0 }
    for (const candidate of brief.candidates) counts[candidate.reason] += 1
    assert.deepEqual(counts, { 'dead-weight': 1, stale: 1, fresh: 1 }, `三类候选应各 1 条，实际 ${JSON.stringify(counts)}`)
    assert.equal(brief.candidates.length, 3, `候选总数应是 3 条，实际 ${String(brief.candidates.length)} 条`)
    const freshCandidate = brief.candidates.find((candidate) => candidate.text === freshText)
    assert.equal(freshCandidate?.origin !== undefined, true, '新鲜候选应带出处（它的分类就靠出处时刻）')
    return 'usage={count:0,last:0,injected:5}→dead-weight；{count:0,last:0,injected:0}+无出处→stale；{count:0,last:0,injected:1}+30 分钟前出处→fresh；三类各 1 条'
  } finally {
    mem.service.endDream()
    await mem.cleanup()
  }
})

// 28. 复审 R2 回归：嵌套正文（短条是长条的子串）先全等再子串
await assertion(28, 'R2 回归：嵌套正文用短条整条正文能判定成功；用两条共有的片段被拒并提示「用整条候选正文（全等）再写一次」', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  // 长条正文完整包含短条：子串匹配同时命中两条，全等匹配只命中短条。
  const shortText = '构建一律用 pnpm'
  const longText = '构建一律用 pnpm，Node 24 也支持'
  // 公共片段必须**不等于**任何一条的整条正文：若拿短条的整条正文当片段，新逻辑会按全等
  // 判给短条（这正是修复要的行为），验不到「片段被拒」那一面。
  const commonFragment = '一律用 pnpm'
  for (const text of [shortText, longText]) {
    const written = mem.service.write([{ target: 'workspace', action: 'add', content: text }], workspace)
    assert.equal(written.ok, true, `种子条目「${text}」应写入成功，实际 ${JSON.stringify(written)}`)
  }
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-nested-exact', { verdicts: [{ old_text: shortText, verdict: 'confirmed' }] }),
      memoryStep('call-nested-fragment', { verdicts: [{ old_text: commonFragment, verdict: 'confirmed' }] }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const texts = captured.captured.brief?.candidates.map((candidate) => candidate.text) ?? []
    assert.ok(texts.includes(shortText) && texts.includes(longText), `两条嵌套正文都应进候选，实际 ${JSON.stringify(texts)}`)
    const exactText = String(toolRowOf(rows, 'call-nested-exact').text)
    assert.match(exactText, /核对完成：确认 1 条、纠正 0 条、删除 0 条/u, `短条整条正文应判定成功（不再「命中多条」），实际「${exactText.slice(0, 140)}」`)
    const fragmentText = String(toolRowOf(rows, 'call-nested-fragment').text)
    assert.match(fragmentText, /同时命中 2 条候选/u, `公共片段应被拒并说明命中多条，实际「${fragmentText.slice(0, 160)}」`)
    assert.match(fragmentText, /整条候选正文（全等）/u, '拒绝回执应给出可操作提示：用整条候选正文（全等）再写一次')
    const verify = readVerifyLedger()
    const confirmed = verify === null ? [] : Object.values(verify.entries).filter((item) => item.verdict === 'confirmed')
    assert.equal(confirmed.length, 1, `只有被接受的那条 confirmed 应进 .verify.json，实际 ${String(confirmed.length)} 条`)
    assert.equal(readLedger()?.records?.at(-1)?.verdicts?.confirmed, 1, '账本应只记 1 条确认（被拒的片段不算）')
    return `短条「${shortText}」整条正文→确认 1 条；公共片段「${commonFragment}」→「同时命中 2 条候选，请用整条候选正文（全等）再写一次」；.verify.json 只记 1 条`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 29. 复审 R2 回归：跨格完全同正文，靠可选 target 消歧
await assertion(29, 'R2 回归：global 与 workspace 同一条正文时，verdicts 不带 target 被拒并列出格子；带 target=workspace 只判 workspace 那条', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const sameText = '提交信息用中文写'
  for (const target of ['global', 'workspace']) {
    const written = mem.service.write([{ target, action: 'add', content: sameText }], workspace)
    assert.equal(written.ok, true, `${target} 的种子应写入成功，实际 ${JSON.stringify(written)}`)
  }
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-cross-no-target', { verdicts: [{ old_text: sameText, verdict: 'confirmed' }] }),
      memoryStep('call-cross-target', { verdicts: [{ old_text: sameText, target: 'workspace', verdict: 'confirmed' }] }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const brief = captured.captured.brief
    const sameCandidates = (brief?.candidates ?? []).filter((candidate) => candidate.text === sameText)
    assert.equal(sameCandidates.length, 2, `两格的同正文条目都应是候选，实际 ${String(sameCandidates.length)} 条`)
    assert.deepEqual(
      [...new Set(sameCandidates.map((candidate) => candidate.target))].sort(),
      ['global', 'workspace'],
      '候选应覆盖 global 与 workspace 两格',
    )
    const noTargetText = String(toolRowOf(rows, 'call-cross-no-target').text)
    assert.match(noTargetText, /请带 target 指明哪一格/u, `不带 target 应被拒并提示带 target，实际「${noTargetText.slice(0, 180)}」`)
    assert.ok(
      noTargetText.includes('全局') && noTargetText.includes('本工作区'),
      `回执应列出涉及的格子（全局、本工作区），实际「${noTargetText.slice(0, 180)}」`,
    )
    const targetText = String(toolRowOf(rows, 'call-cross-target').text)
    assert.match(targetText, /核对完成：确认 1 条、纠正 0 条、删除 0 条/u, `带 target=workspace 应判定成功，实际「${targetText.slice(0, 140)}」`)
    // 只判了 workspace 那条：global 仍在盘上，.verify.json 只记 workspace 的 key。
    const cellsNow = mem.service.cells(workspace)
    const globalEntries = cellsNow.find((cell) => cell.target === 'global')?.entries ?? []
    const workspaceEntries = cellsNow.find((cell) => cell.target === 'workspace')?.entries ?? []
    assert.equal(globalEntries.some((entry) => memoryLib.entryText(entry) === sameText), true, 'global 那条不该被动')
    assert.equal(workspaceEntries.some((entry) => memoryLib.entryText(entry) === sameText), true, 'workspace 那条也不该被删（confirmed 不改盘）')
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    const keys = Object.keys(verify.entries)
    assert.equal(keys.length, 1, `.verify.json 只应记 workspace 那条，实际 ${JSON.stringify(keys)}`)
    assert.equal(keys[0], keyOf('workspace', sameText), `.verify.json 的 key 应是 workspace 的条目指纹，实际 ${String(keys[0])}`)
    assert.equal(verify.entries[keyOf('global', sameText)], undefined, 'global 那条不该进 .verify.json')
    const history = verify.history.filter((item) => item.text === sameText)
    assert.equal(history.length, 1, 'history 只应有一条判定流水')
    assert.equal(history[0]?.target, 'workspace', `history 的 target 应是 workspace，实际 ${String(history[0]?.target)}`)
    return `两格同正文都在候选；不带 target→「请带 target 指明哪一格」（列出全局、本工作区）；带 target=workspace→确认 1 条，global 仍在、.verify.json 只有 workspace 的 key`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 八·三、M3 复审建议补测（第 30～31 条）
 *
 * 复审「必须改 0 条」后给的两条建议：newKey 落盘口径的回归保护、`target` 别名的可用性。
 * ──────────────────────────────────────────────────────────────────────────── */

// 30. 复审建议：corrected 的 newKey 回归（content 自带类型前缀时不能算错位）
await assertion(30, 'corrected 的 newKey 回归：content 自带类型前缀时，entries 记的是落盘后正文的指纹，不是把 content 再剥一层前缀算出的错位 key', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const seedText = '构建一律用 pnpm（newKey 种子）'
  const seeded = mem.service.write([{ target: 'workspace', action: 'add', type: 'feedback', content: seedText }], workspace)
  assert.equal(seeded.ok, true, `feedback 种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  // content 自己带 `[feedback] ` 前缀：落盘后是 `[feedback] [feedback] …`，entryText 只剥一层，
  // 于是「落盘后正文」= content；旧实现 `entryUsageKey(target, content)` 会把 content 再剥一层，
  // 算出另一把 key（就是这条断言要钉的错位）。
  const content = '[feedback] 构建一律用 pnpm，Node 24 也支持'
  const quote = '构建一律用 pnpm'
  const buggyText = content.replace(/^\[(?:fact|feedback|reference)\]\s*/iu, '')
  const expectedNewKey = sha1Key('workspace', content)
  const buggyKey = sha1Key('workspace', buggyText)
  assert.notEqual(expectedNewKey, buggyKey, '这个场景里「落盘后正文」与「content 剥前缀」必须是两把不同的 key，否则测不到错位')
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-newkey-prefix', { verdicts: [{ old_text: seedText, verdict: 'corrected', content, quote }] }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const brief = captured.captured.brief
    assert.ok(
      brief?.candidates.some((candidate) => candidate.text === seedText),
      'feedback 种子应进这一轮的候选（否则 corrected 没有合法目标）',
    )
    const toolText = String(toolRowOf(rows, 'call-newkey-prefix').text)
    assert.match(toolText, /核对完成：确认 0 条、纠正 1 条、删除 0 条/u, `判定回执应报纠正 1 条，实际「${toolText.slice(0, 140)}」`)
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    assert.equal(
      verify.entries[expectedNewKey]?.verdict,
      'corrected',
      `entries 应记落盘后正文的指纹 ${expectedNewKey} 为 corrected，实际 keys=${JSON.stringify(Object.keys(verify.entries))}`,
    )
    assert.equal(
      verify.entries[buggyKey],
      undefined,
      `不该记「content 再剥一层前缀」算出的错位 key ${buggyKey}，实际 keys=${JSON.stringify(Object.keys(verify.entries))}`,
    )
    assert.deepEqual(
      Object.keys(verify.entries),
      [expectedNewKey],
      'corrected 只该记新正文这一条（brief §6.1；原条目 key 不进 entries）',
    )
    const history = verify.history.filter((item) => item.verdict === 'corrected')
    assert.equal(history.length, 1, 'corrected 应只有一条流水（旧实现错位时新 key 取不到，可能连这条都没有）')
    assert.equal(history[0]?.text, content, 'history 的 text 应是 corrected 的 content 原文')
    // 盘上确实落成了 `[feedback] [feedback] …`：剥一层前缀后的正文等于 content。
    const landed = mem.service.cells(workspace).flatMap((cell) => cell.entries)
    assert.ok(
      landed.some((entry) => memoryLib.entryText(entry) === content),
      `磁盘上应有「剥一层前缀后正文等于 content」的新条目，实际 ${JSON.stringify(landed)}`,
    )
    return `content 自带 [feedback] 前缀：entries 记落盘正文指纹 ${expectedNewKey}（corrected），没有记错位 key ${buggyKey}；history 一条、盘上正文全等`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 31. 复审建议：verdicts 的 target 别名与非法值
await assertion(31, 'verdicts 的 target 别名：target=project 映射到 global 能判定成功；非法 target=wiki 被拒且回执写明可选值', async () => {
  clock.now += 3_600_000
  resetHome()
  const mem = await mountMemory({ config: { feedbackOnly: false } })
  assert.ok(mem.tool !== undefined, 'memory 插件没注册 memory 工具')
  const globalText = '全局事实：提交信息用中文写'
  const seeded = mem.service.write([{ target: 'global', action: 'add', content: globalText }], workspace)
  assert.equal(seeded.ok, true, `global 种子条目应写入成功，实际 ${JSON.stringify(seeded)}`)
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-alias-project', { verdicts: [{ old_text: globalText, target: 'project', verdict: 'confirmed' }] }),
      memoryStep('call-alias-invalid', { verdicts: [{ old_text: globalText, target: 'wiki', verdict: 'confirmed' }] }),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const brief = captured.captured.brief
    assert.ok(
      brief?.candidates.some((candidate) => candidate.target === 'global' && candidate.text === globalText),
      'global 种子应进这一轮的候选',
    )
    const aliasText = String(toolRowOf(rows, 'call-alias-project').text)
    assert.match(
      aliasText,
      /核对完成：确认 1 条、纠正 0 条、删除 0 条/u,
      `target=project 应映射到 global 并判定成功，实际「${aliasText.slice(0, 160)}」`,
    )
    const invalidText = String(toolRowOf(rows, 'call-alias-invalid').text)
    assert.match(
      invalidText,
      /target 取 memory \| user \| workspace/u,
      `非法 target 应被拒并写明可选值（memory | user | workspace），实际「${invalidText.slice(0, 160)}」`,
    )
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    const keys = Object.keys(verify.entries)
    const globalKey = sha1Key('global', globalText)
    assert.deepEqual(keys, [globalKey], `.verify.json 应只记归一后 global 那条（别名字段不改变 key），实际 ${JSON.stringify(keys)}`)
    assert.equal(verify.entries[globalKey]?.verdict, 'confirmed', '别名判定成功后应记 confirmed')
    assert.equal(verify.entries[globalKey]?.target, 'global', '别名 project 应归一成 global 落台账')
    const history = verify.history.filter((item) => item.text === globalText)
    assert.equal(history.length, 1, '只有被接受的那一条应进 history，非法 target 那次不该落')
    assert.equal(history[0]?.target, 'global', `history 的 target 应是 global，实际 ${String(history[0]?.target)}`)
    return `target=project→映射 global，判定「确认 1 条」并在 .verify.json 记 global 的 key；target=wiki→拒收「target 取 memory | user | workspace」；两格条目都没被动`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 八·四、M4 指针降级（第 32～35 条）与回归（第 36 条）
 *
 * 全部走「真 memory 插件 + 真 beginDream / verdicts / memory 工具 + 假模型」：
 * 候选是插件按真盘算的，降级经真 `verdicts` 的 `corrected` 落盘，指针行与 notes 文件都由
 * 真实现写；假模型只负责「第几步喊哪个工具、参数长什么样」。第 33 条里的 `read` 换成
 * 真读文件的实现，好让「模型按指针路径能取回旧正文」这一面真的走一遍工具通道。
 * ──────────────────────────────────────────────────────────────────────────── */

// 32. M4 降级候选
await assertion(32, 'M4 降级候选：一格用到 ≥90% 且有 ≥200 字长条目时，下一轮候选出现 reason=demote 并排最前；系统提示带「可降级成指针」与降级做法且不泄漏候选 key', async () => {
  clock.now += 3_600_000
  resetHome()
  const scene = await mountDemoteScene()
  const { mem, plan } = scene
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: () => FINAL_RESULT,
    memoryService: captured.service,
    tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    await waitDreamFile(record)
    const brief = captured.captured.brief
    assert.ok(brief !== undefined, '这一轮没拿到 beginDream 的开工快照')
    const candidate = brief.candidates.find((item) => item.text === plan.longBody)
    assert.ok(
      candidate !== undefined,
      `用到 ${scene.percent.toFixed(1)}% 的格子里那条 ${String(plan.longBody.length)} 字长条目应进候选，实际 ${JSON.stringify(brief.candidates.map((item) => ({ reason: item.reason, chars: item.text.length })))}`,
    )
    assert.equal(candidate.reason, 'demote', `长条目的候选原因应是 demote，实际「${String(candidate.reason)}」`)
    assert.equal(candidate.target, 'workspace', '长条目在 workspace 格，候选 target 应是 workspace')
    assert.equal(candidate.type, plan.longType, `候选 type 应是 ${plan.longType}，实际「${String(candidate.type)}」`)
    assert.equal(brief.candidates[0]?.text, plan.longBody, '降级候选应排在最前（额度紧张时先降最长的）')

    const system = handle.llm.calls[0]?.request?.messages?.[0]
    assert.ok(system !== undefined, '模型侧第 1 次请求没收到')
    const prompt = typeof system.content === 'string' ? system.content : JSON.stringify(system.content)
    assert.ok(prompt.includes('可降级成指针'), '系统提示的候选段应标出「可降级成指针」')
    assert.ok(prompt.includes('详见 notes/'), '系统提示的降级做法应给出指针格式 `详见 notes/<文件名>.md —— 摘要`')
    assert.ok(prompt.includes('quote 填同一句摘要'), '系统提示应说明 quote 与摘要同源')
    assert.ok(prompt.includes('旧正文会自动搬进 notes/'), '系统提示应说明旧正文会搬进 notes/、随时能用 read 打开')
    assert.equal(prompt.includes(candidate.key), false, `系统提示不该出现候选内部 key ${candidate.key}`)
    return `格子用到 ${scene.percent.toFixed(1)}%；候选 ${String(brief.candidates.length)} 条、首条 reason=demote（长条目 ${String(plan.longBody.length)} 字）；提示词有「可降级成指针」+ 指针格式/quote/notes 做法，无候选 key`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 33. M4 降级落地
await assertion(33, 'M4 降级落地：demote 候选经 verdicts corrected 改成指针 → 格子只剩带类型前缀的指针行、notes 文件逐字等于旧正文、read 能取回原文、.verify.json 记指针指纹', async () => {
  clock.now += 3_600_000
  resetHome()
  const scene = await mountDemoteScene()
  const { mem, plan } = scene
  const notesPath = demoteLib.notesFileOf(plan.slug)
  const captured = captureBrief(mem)
  const handle = await mountDream({
    behavior: stepsThenFinal([
      memoryStep('call-m4-demote', {
        verdicts: [{ old_text: plan.longBody, target: 'workspace', verdict: 'corrected', content: plan.pointer, quote: plan.summary }],
      }),
      readStep('call-m4-read-notes', notesPath),
    ]),
    memoryService: captured.service,
    tools: [mem.tool, createReadTool(), ...createTools().filter((tool) => tool.name !== 'memory' && tool.name !== 'read')],
  })
  try {
    await triggerIdle(handle)
    const record = await waitDreamRecord()
    const rows = await waitDreamFile(record)
    await realDelay(30)
    const candidate = captured.captured.brief?.candidates.find((item) => item.text === plan.longBody)
    assert.equal(candidate?.reason, 'demote', '降级目标应是这一轮的 demote 候选')
    const verdictRow = String(toolRowOf(rows, 'call-m4-demote').text)
    assert.match(verdictRow, /核对完成：确认 0 条、纠正 1 条、删除 0 条/u, `判定回执应报纠正 1 条，实际「${verdictRow.slice(0, 140)}」`)

    // ① 格子：原来的长正文被换成一行指针（保留类型前缀），垫额度的短条目没被连带动。
    const beforeEntries = plan.stored
    const entries = memoryLib.splitEntries(memoryFileText('workspace') ?? '')
    assert.equal(entries.some((entry) => memoryLib.entryText(entry) === plan.longBody), false, '被降级的长正文不该还留在记忆文件里')
    const pointerEntry = entries.find((entry) => memoryLib.entryText(entry) === plan.pointer)
    assert.ok(pointerEntry !== undefined, `记忆文件里应有指针行「${plan.pointer}」，实际 ${JSON.stringify(entries)}`)
    assert.equal(pointerEntry, `[${plan.longType}] ${plan.pointer}`, '指针行要保留原条目的类型前缀')
    assert.equal(memoryLib.entryType(pointerEntry), plan.longType, `指针行的类型应仍是 ${plan.longType}`)
    assert.deepEqual(
      entries,
      [`[${plan.longType}] ${plan.pointer}`, memoryLib.formatEntry('fact', plan.filler)],
      '降级后这一格应只剩指针行与垫额度短条目',
    )
    assert.equal(beforeEntries.some((entry) => entry.includes(plan.longBody)), true, '探针：降级前长正文确实在盘上')

    // ② notes 文件逐字等于旧正文（实现落盘带一个结尾换行，正文一个字都不能丢）。
    const raw = readFileOrNull(notesPath)
    assert.equal(raw, `${plan.longBody}\n`, 'notes 文件内容应逐字等于旧正文（落盘带一个结尾换行）')

    // ③ 同一轮里假模型用 read 打开 notes 文件，工具结果取回旧正文。
    const readRow = toolRowOf(rows, 'call-m4-read-notes')
    assert.equal(String(readRow.text).trim(), plan.longBody, 'read 工具应能从 notes 文件取回旧正文')

    // ④ M3 台账：corrected 的新正文指纹 = 指针正文的指纹（冷却期对改后的条目生效）。
    const verify = readVerifyLedger()
    assert.ok(verify !== null, '.verify.json 应已落盘')
    assert.equal(
      verify.entries[sha1Key('workspace', plan.pointer)]?.verdict,
      'corrected',
      `entries 应记指针正文指纹 ${sha1Key('workspace', plan.pointer)} 为 corrected，实际 keys=${JSON.stringify(Object.keys(verify.entries))}`,
    )
    const history = verify.history.find((item) => item.text === plan.pointer)
    assert.equal(history?.quote, plan.summary, 'history 的 quote 应是那句摘要')
    return `格子里旧正文消失、只剩「[${plan.longType}] ${plan.pointer}」+ 垫额度短条目；notes/${plan.slug}.md 逐字=旧正文（${String(plan.longBody.length)} 字）；read 取回全文；.verify.json 记指针指纹`
  } finally {
    await handle.cleanup()
    await mem.cleanup()
  }
})

// 34. M4 拒收矩阵（M5 起 wiki 指针分「页不存在/页存在」两路）
await assertion(34, 'M4 拒收矩阵：摘要不是原文子串 / 正文 <200 字 / 未到降级线 / demoteAtPercent=0 / wiki 页不存在各拒一条，回执说出原因且记忆文件与 notes 目录都没变；M5 起 wiki 页存在时放行（指针落地、wiki 页字节不变、旧正文进 notes/）', async () => {
  clock.now += 3_600_000
  resetHome()
  const scene = await mountDemoteScene()
  const { mem, plan } = scene
  let evidence = []
  try {
    // 「还没到降级线」要用另一格：同一格里那两条已经把额度顶到线上了。
    const globalText = '全局短条目：提交前先跑门禁'
    const globalWritten = mem.service.write([{ target: 'global', action: 'add', content: globalText }], workspace)
    assert.equal(globalWritten.ok, true, `全局短条目应写入成功，实际 ${JSON.stringify(globalWritten)}`)
    const before = {
      workspace: memoryFileText('workspace'),
      global: memoryFileText('global'),
      notes: notesSnapshot(),
    }
    assert.equal(before.notes, null, '降级之前 notes 目录应还没建出来')
    const cases = [
      {
        name: '摘要不是原文子串',
        sessionId: 'probe-m4-reject-substring',
        args: { target: 'workspace', action: 'replace', old_text: plan.longBody, content: demoteLib.pointerText(plan.slug, '这条摘要根本不在原文里') },
        expect: /在原文里找不到/u,
      },
      {
        name: '正文不足 200 字',
        sessionId: 'probe-m4-reject-short',
        args: { target: 'workspace', action: 'replace', old_text: plan.filler, content: demoteLib.pointerText(plan.slug, plan.filler) },
        expect: /降级省不下额度/u,
      },
      {
        name: '还没到降级线',
        sessionId: 'probe-m4-reject-below',
        args: { target: 'global', action: 'replace', old_text: globalText, content: demoteLib.pointerText(plan.slug, globalText) },
        expect: /还没到降级线/u,
      },
      {
        name: '详见 wiki/x.md（页不存在）',
        sessionId: 'probe-m4-reject-wiki',
        args: { target: 'workspace', action: 'replace', old_text: plan.longBody, content: `详见 wiki/x.md —— ${plan.summary}` },
        expect: /还不存在/u,
      },
    ]
    for (const item of cases) {
      // 每条用独立会话 id：工具的「连着三次写不进」熔断按会话计数，共用 id 会让第 4 条
      // 撞上熔断话术、根本走不到降级校验（验的就不是 M4 了）。
      const out = await runUserMemory(mem, item.args, item.sessionId)
      assert.equal(out.includes('已更新'), false, `${item.name}：应被拒，实际「${out.slice(0, 120)}」`)
      assert.match(out, item.expect, `${item.name}：回执应说明原因（${String(item.expect)}），实际「${out.slice(0, 160)}」`)
      assert.equal(memoryFileText('workspace'), before.workspace, `${item.name}：被拒后工作区记忆文件不该变`)
      assert.equal(memoryFileText('global'), before.global, `${item.name}：被拒后全局记忆文件不该变`)
      assert.deepEqual(notesSnapshot(), before.notes, `${item.name}：被拒后 notes 目录不该出现文件`)
      evidence.push(`${item.name}→「${out.split('\n')[0].slice(0, 80)}」`)
    }

    // M5（brief §11 W7）：`详见 wiki/<slug>.md` 不再一律拒——页面真的存在时放行。
    // 先在临时 HOME 的 wiki 目录里用被测存储层建一页（路径也按 `wikiFileOf` 算，不抄工作区键）。
    const wikiSlug = 'm4-wiki-降级页'
    const wikiCreated = wikiLib.writeWikiPage(
      workspace,
      {
        slug: wikiSlug,
        title: 'M4 指针降级用页',
        summary: '页存在时 wiki 指针放行',
        sources: ['scripts/memory-dream-test.mjs', 'src/packages/memory/memory.ts'],
        body: '这一页只用来验证「页存在时 wiki 指针放行」；降级不该改动它的一个字节。',
      },
      { maxPages: 200, totalBytes: 524_288, maxPageBytes: 8192 },
      clock.now,
    )
    assert.equal(wikiCreated.ok, true, `探针：wiki 页应建成功，实际 ${JSON.stringify(wikiCreated)}`)
    const wikiPath = wikiLib.wikiFileOf(workspace, wikiSlug)
    const wikiBefore = readFileSync(wikiPath, 'utf8')
    const wikiPointer = `详见 wiki/${wikiSlug}.md —— ${plan.summary}`
    const wikiOut = await runUserMemory(
      mem,
      { target: 'workspace', action: 'replace', old_text: plan.longBody, content: wikiPointer },
      'probe-m4-wiki-exists',
    )
    assert.ok(wikiOut.includes('已更新'), `页存在时 wiki 指针应放行，实际「${wikiOut.slice(0, 160)}」`)
    assert.ok(wikiOut.includes('已降级成指针'), `回执应明说降级，实际「${wikiOut.slice(0, 200)}」`)
    assert.deepEqual(
      memoryLib.splitEntries(memoryFileText('workspace') ?? ''),
      [`[${plan.longType}] ${wikiPointer}`, memoryLib.formatEntry('fact', plan.filler)],
      '页存在时降级后这一格应只剩带类型前缀的指针行与垫额度短条目',
    )
    assert.equal(readFileSync(wikiPath, 'utf8'), wikiBefore, '降级不该改动 wiki 页面的一个字节')
    assert.equal(
      readFileOrNull(demoteLib.notesFileOf(wikiSlug)),
      `${plan.longBody}\n`,
      '旧正文应逐字备份进 notes/<slug>.md（不复用 wiki 页正文）',
    )
    evidence.push('wiki 页存在→放行（指针落地、wiki 页未变、旧正文进 notes/）')

    // `demoteAtPercent=0` 只能另起一场：配置从临时 `plugins.json` 现读。
    resetHome()
    const off = await mountDemoteScene({ memoryConfig: { demoteAtPercent: 0 } })
    try {
      const offPlan = off.plan
      const offBefore = { workspace: memoryFileText('workspace'), notes: notesSnapshot() }
      assert.equal(offBefore.notes, null, '关掉降级的那一场，notes 目录也应还没建出来')
      const out = await runUserMemory(
        off.mem,
        { target: 'workspace', action: 'replace', old_text: offPlan.longBody, content: offPlan.pointer },
        'probe-m4-reject-off',
      )
      assert.equal(out.includes('已更新'), false, `demoteAtPercent=0：应被拒，实际「${out.slice(0, 120)}」`)
      assert.match(out, /指针降级在设置里关着（demoteAtPercent = 0）/u, `demoteAtPercent=0：回执应说明降级关着，实际「${out.slice(0, 160)}」`)
      assert.equal(memoryFileText('workspace'), offBefore.workspace, 'demoteAtPercent=0：被拒后记忆文件不该变')
      assert.deepEqual(notesSnapshot(), offBefore.notes, 'demoteAtPercent=0：被拒后 notes 目录不该出现文件')
      evidence.push('demoteAtPercent=0→「指针降级在设置里关着」')
    } finally {
      await off.mem.cleanup()
    }
  } finally {
    await mem.cleanup()
  }
  return `${evidence.join('；')}；5 条拒收前后 MEMORY 文件与 notes 目录都没变（wiki 页存在时另有 1 条放行）`
})

// 35. M4 不覆盖与幂等
await assertion(35, 'M4 不覆盖与幂等：同 slug 已有不同内容时拒收且原文件不变；同 slug 同内容时幂等成功、不再改写 notes', async () => {
  clock.now += 3_600_000
  resetHome()
  const scene = await mountDemoteScene()
  const { mem, plan } = scene
  try {
    const notesPath = demoteLib.notesFileOf(plan.slug)
    mkdirSync(demoteLib.notesDir(), { recursive: true })
    // 预置一个同名但内容不同的 notes 文件：模拟「用户手改过」——降级绝不许覆盖它。
    const foreign = '用户手改过的另一份正文：这条绝不能被指针降级覆盖\n'
    writeFileSync(notesPath, foreign, 'utf8')
    const before = { workspace: memoryFileText('workspace'), notes: readFileOrNull(notesPath) }
    assert.equal(before.notes, foreign, '探针：预置的 notes 文件应写好')
    const refused = await runUserMemory(
      mem,
      { target: 'workspace', action: 'replace', old_text: plan.longBody, content: plan.pointer },
      'probe-m4-nocover',
    )
    assert.equal(refused.includes('已更新'), false, `同 slug 已有不同内容时应拒收，实际「${refused.slice(0, 140)}」`)
    assert.match(refused, /绝不覆盖/u, `拒收理由应说明绝不覆盖，实际「${refused.slice(0, 160)}」`)
    assert.equal(memoryFileText('workspace'), before.workspace, '被拒的降级不该改记忆文件')
    assert.equal(readFileOrNull(notesPath), before.notes, '被拒的降级不该改写已有的 notes 文件')

    // 同 slug 同内容：notes 里已经是这条旧正文（模拟「上一次已经降过一次，这次重试」）。
    const same = `${plan.longBody}\n`
    writeFileSync(notesPath, same, 'utf8')
    const again = await runUserMemory(
      mem,
      { target: 'workspace', action: 'replace', old_text: plan.longBody, content: plan.pointer },
      'probe-m4-idempotent',
    )
    assert.ok(again.includes('已更新'), `同内容重复降级应幂等成功，实际「${again.slice(0, 140)}」`)
    assert.ok(again.includes('已降级成指针'), `回执应明说降级，实际「${again.slice(0, 160)}」`)
    const entries = memoryLib.splitEntries(memoryFileText('workspace') ?? '')
    assert.deepEqual(
      entries,
      [`[${plan.longType}] ${plan.pointer}`, memoryLib.formatEntry('fact', plan.filler)],
      '幂等降级后这一格应只剩指针行与垫额度短条目',
    )
    assert.equal(readFileOrNull(notesPath), same, '同内容重复降级不该改写 notes 文件（不该追加或重复正文）')
    return `不同内容→「${refused.split('\n')[0].slice(0, 70)}」，memory 与 notes 都没变；同内容→幂等成功（回执含「已降级成指针」），notes 未被改写、格子只剩指针行`
  } finally {
    await mem.cleanup()
  }
})

// 36. 回归：既有断言
await assertion(36, '回归：M4 改动后既有 1～31 条断言仍全绿（含 M1/M2/M3 的候选边界、verdicts、台账）', async () => {
  const missing = []
  for (let index = 1; index <= 31; index += 1) if (!passedIndexes.has(index)) missing.push(index)
  assert.deepEqual(missing, [], `既有断言没全过：${missing.join(', ')}`)
  const m3Missing = missing.filter((index) => index >= 21)
  assert.deepEqual(m3Missing, [], `M3 的 21～31 条有没过的：${m3Missing.join(', ')}`)
  return '1～31 全 PASS（其中 21～31 是 M3 候选分类 / verdicts / .verify.json 台账）'
})

// 37. M4 近失指针拒收 + 正向不误伤（复审 R1）
await assertion(37, 'M4 近失指针拒收：单破折号 / 大写 Notes/ 经 verdicts corrected 都回「格式没对上」+ 正确格式提示且不写盘、不建 notes；反向「详见 docs/xxx.md」开头的正常正文照常改写', async () => {
  clock.now += 3_600_000
  resetHome()
  const scene = await mountDemoteScene()
  const { mem, plan } = scene
  let detail = ''
  try {
    // 正向对照的「普通条目」放 user 格：不挤 workspace 额度，也没进这一轮候选，
    // 改写只能靠主回合的 replace 通道——正是「守卫只认 notes/wiki」要保护的那条。
    const normalOld = '普通条目：发布口径见文档'
    const normalWritten = mem.service.write([{ target: 'user', action: 'add', content: normalOld }], workspace)
    assert.equal(normalWritten.ok, true, `普通条目应写入成功，实际 ${JSON.stringify(normalWritten)}`)
    const before = {
      workspace: memoryFileText('workspace'),
      notes: notesSnapshot(),
    }
    const nearMissDash = `详见 notes/m4-nearmiss.md — ${plan.summary}`
    const nearMissUpper = `详见 Notes/m4-nearmiss.md —— ${plan.summary}`
    assert.equal(demoteLib.parsePointer(nearMissDash), null, '单破折号不该被认成合法指针（parsePointer 应为 null）')
    assert.equal(demoteLib.parsePointer(nearMissUpper), null, '大写 Notes/ 不该被认成合法指针（parsePointer 应为 null）')

    const captured = captureBrief(mem)
    const handle = await mountDream({
      behavior: stepsThenFinal([
        memoryStep('call-m4-near-dash', {
          verdicts: [{ old_text: plan.longBody, target: 'workspace', verdict: 'corrected', content: nearMissDash, quote: plan.summary }],
        }),
        memoryStep('call-m4-near-upper', {
          verdicts: [{ old_text: plan.longBody, target: 'workspace', verdict: 'corrected', content: nearMissUpper, quote: plan.summary }],
        }),
      ]),
      memoryService: captured.service,
      tools: [mem.tool, ...createTools().filter((tool) => tool.name !== 'memory')],
    })
    try {
      await triggerIdle(handle)
      const record = await waitDreamRecord()
      const rows = await waitDreamFile(record)
      await realDelay(30)
      assert.equal(
        captured.captured.brief?.candidates.some((item) => item.text === plan.longBody && item.reason === 'demote'),
        true,
        '近失指针的目标应是这一轮的 demote 候选（否则拒收原因就不是近失守卫了）',
      )
      for (const [callId, label] of [
        ['call-m4-near-dash', '单破折号'],
        ['call-m4-near-upper', '大写 Notes/'],
      ]) {
        const text = String(toolRowOf(rows, callId).text)
        assert.equal(text.includes('核对完成'), false, `${label}：近失指针不该被当成正常纠正判成功，实际「${text.slice(0, 140)}」`)
        assert.match(text, /格式没对上/u, `${label}：回执应说「格式没对上」，实际「${text.slice(0, 180)}」`)
        assert.ok(text.includes('正确写法'), `${label}：回执应给正确格式提示，实际「${text.slice(0, 180)}」`)
        assert.ok(
          text.includes('详见 notes/<文件名>.md —— <摘要>'),
          `${label}：正确格式提示应点名 \`详见 notes/<文件名>.md —— <摘要>\`，实际「${text.slice(0, 200)}」`,
        )
      }
      assert.equal(memoryFileText('workspace'), before.workspace, '两次近失被拒后工作区记忆文件应一个字节都不变')
      assert.deepEqual(notesSnapshot(), before.notes, '两次近失被拒后 notes 目录不该有变化')
      assert.equal(existsSync(demoteLib.notesFileOf('m4-nearmiss')), false, '近失指针不该在 notes/ 下建出文件')
      detail = '单破折号 / 大写 Notes/ 都拒「格式没对上」+ 正确格式提示；MEMORY.md 字节不变、notes/ 无新文件'
    } finally {
      await handle.cleanup()
    }

    // 反向对照：正文以「详见」开头但指向 docs/（不是 notes/wiki）是普通正文，必须照常改写。
    const positive = '详见 docs/release.md 的发布口径说明'
    const replaced = await runUserMemory(
      mem,
      { target: 'user', action: 'replace', old_text: normalOld, content: positive },
      'probe-m4-near-positive',
    )
    assert.ok(replaced.includes('已更新'), `「详见 docs/…」开头的正常正文应照常改写，实际「${replaced.slice(0, 140)}」`)
    assert.equal(replaced.includes('格式没对上'), false, `正向改写不该被近失守卫误伤，实际「${replaced.slice(0, 160)}」`)
    const userEntries = memoryLib.splitEntries(memoryFileText('user') ?? '')
    assert.deepEqual(
      userEntries,
      [memoryLib.formatEntry('fact', positive)],
      `user 格应换成新正文，实际 ${JSON.stringify(userEntries)}`,
    )
    return `${detail}；正向「${positive}」照常改写成功（守卫没误伤 docs/ 正文）`
  } finally {
    await mem.cleanup()
  }
})

/* ────────────────────────────────────────────────────────────────────────────
 * 九、收口
 * ──────────────────────────────────────────────────────────────────────────── */

const total = passed + failures.length
// 最后一行的「通过 N 失败 M」是门禁外的注释；真正的判据是退出码（见 `_check-runner.mjs`）。
console.log(`通过 ${String(passed)} 失败 ${String(failures.length)}`)
if (failures.length > 0) {
  console.log(`（共 ${String(total)} 条断言，失败明细见上面的 FAIL 行）`)
}

realClearTimeout(watchdog)
cleanupAll()
process.exit(failures.length === 0 ? 0 : 1)
