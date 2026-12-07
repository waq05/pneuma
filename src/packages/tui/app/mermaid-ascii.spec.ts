/**
 * 终端 mermaid 渲染器的探针：图形快照 + 每条失败路径。
 *
 * 断言快照而不是「包含某个字符」：ASCII 图的全部价值就是对齐，错一格就是错图，
 * 只有逐行比才看得见。失败路径逐条测，因为它们决定「退回源码」还是「画半张图」。
 */
import { describe, expect, it } from 'vitest'
import {
  MERMAID_ASCII_MAX_EDGES,
  MERMAID_ASCII_MAX_LABEL,
  MERMAID_ASCII_MAX_NODES,
  MERMAID_ASCII_MAX_SOURCE,
  renderMermaidAscii,
} from './mermaid-ascii.js'

/** 成功渲染并拼回文本；失败时让断言直接看到原因。 */
function draw(source: string, width = 80): string {
  const result = renderMermaidAscii(source, width)
  if (!result.ok) throw new Error(`渲染失败：${result.reason}`)
  return result.lines.join('\n')
}

/** 失败原因。 */
function reason(source: string, width = 80): string {
  const result = renderMermaidAscii(source, width)
  return result.ok ? 'ok' : result.reason
}

describe('flowchart', () => {
  it('分支、带标签的边与回边都画在同一张图里', () => {
    expect(
      draw(`flowchart TD
A[Start] --> B{Done?}
B -->|yes| C[Ship]
B -->|no| D[Retry]
D --> A`),
    ).toMatchInlineSnapshot(`
      "┌─────────┐
      │ Start   │
      │         ├────────┐
      │         ├◄───────╪─────┐
      └─────────┘        │     │
                         │     │
                         │     │
      ┌─────────┐        │     │
      │ ◇ Done? │        │     │
      │         ├◄───────┘     │
      │         ├──yes─────┐   │
      │         ├──no──────╪─┐ │
      └─────────┘          │ │ │
                           │ │ │
                           │ │ │
      ┌─────────┐          │ │ │
      │ Ship    │          │ │ │
      │         ├◄─────────┘ │ │
      └─────────┘            │ │
                             │ │
                             │ │
      ┌─────────┐            │ │
      │ Retry   │            │ │
      │         ├◄───────────┘ │
      │         ├──────────────┘
      └─────────┘"
    `)
  })

  it('LR 方向把画布转置', () => {
    expect(
      draw(`flowchart LR
A[Read] --> B{Valid?}
B -->|yes| C[Save]
B -->|no| D[Reject]`),
    ).toMatchInlineSnapshot(`
      "┌──────┐  ┌───────────────┐  ┌──────┐  ┌────────┐
      │ Read │  │ ◇ Valid?      │  │ Save │  │ Reject │
      └┬─────┘  └┬────┬────┬────┘  └┬─────┘  └┬───────┘
       │         ▲    │    │        ▲         ▲
       │         │    │yes │no      │         │
       │         │    │    │        │         │
       │         │    │    │        │         │
       └─────────┘    │    │        │         │
                      │    │        │         │
                      └────╪────────┘         │
                           │                  │
                           └──────────────────┘"
    `)
  })

  it('stadium 用圆角框，菱形节点带 ◇ 前缀', () => {
    expect(
      draw(`flowchart TD
A([Start]) --> B[Work]
B --> C{Done?}`),
    ).toMatchInlineSnapshot(`
      "╭─────────╮
      │ Start   │
      │         ├─────┐
      ╰─────────╯     │
                      │
                      │
      ┌─────────┐     │
      │ Work    │     │
      │         ├◄────┘
      │         ├───────┐
      └─────────┘       │
                        │
                        │
      ┌─────────┐       │
      │ ◇ Done? │       │
      │         ├◄──────┘
      └─────────┘"
    `)
  })

  it('`&` 并联展开成多条边', () => {
    const lines = draw(`flowchart TD
A[Root] --> B[One] & C[Two]`)
    expect(lines).toContain('Root')
    expect(lines).toContain('One')
    expect(lines).toContain('Two')
    // 两条边各占一条车道，所以画布上出现两个独立拐角。
    expect(lines.split('\n').filter((line) => line.includes('┐')).length).toBeGreaterThanOrEqual(2)
  })

  it('多行边标签逐行落位（<br> 不能挤在同一行）', () => {
    const lines = draw(`flowchart TD
A[Start] -->|"first line<br>second line"| B[End]`)
    const rows = lines.split('\n')
    const first = rows.findIndex((line) => line.includes('first line'))
    const second = rows.findIndex((line) => line.includes('second line'))
    expect(first).toBeGreaterThanOrEqual(0)
    expect(second).toBe(first + 1)
    // 换行符本身绝不能出现在任何一行里。
    expect(rows.every((line) => !line.includes('\n'))).toBe(true)
  })

  it('圆头与叉头端点不画（否则会连到叫 o/x 的节点上）', () => {
    expect(reason('flowchart TD\nA ---o B')).toBe('unsupported')
    expect(reason('flowchart TD\nA ---x B')).toBe('unsupported')
  })

  it('BT 把节点顺序倒过来', () => {
    const down = draw(`flowchart TD
A --> B
B --> C`)
    const up = draw(`flowchart BT
A --> B
B --> C`)
    expect(up.split('\n').length).toBe(down.split('\n').length)
    const upLines = up.split('\n')
    const first = upLines.findIndex((line) => line.includes(' C '))
    const last = upLines.findIndex((line) => line.includes(' A '))
    expect(first).toBeGreaterThanOrEqual(0)
    expect(last).toBeGreaterThan(first)
  })
})

describe('stateDiagram', () => {
  it('初始/终止伪状态与带标签的迁移', () => {
    expect(
      draw(`stateDiagram-v2
[*] --> Idle
Idle --> Run : start
Run --> [*]`),
    ).toMatchInlineSnapshot(`
      "┌───────────┐
      │ ● initial │
      │           ├──────────┐
      └───────────┘          │
                             │
                             │
      ┌───────────┐          │
      │ Idle      │          │
      │           ├◄─────────┘
      │           ├──start─────┐
      └───────────┘            │
                               │
                               │
      ┌───────────┐            │
      │ Run       │            │
      │           ├◄───────────┘
      │           ├──────────────┐
      └───────────┘              │
                                 │
                                 │
      ┌───────────┐              │
      │ ◎ final   │              │
      │           ├◄─────────────┘
      └───────────┘"
    `)
  })

  it('别名与描述累加成成员行', () => {
    expect(
      draw(`stateDiagram
state "等待中" as Wait
Wait --> Run : 开始
Wait : 已排队`),
    ).toMatchInlineSnapshot(`
      "┌────────┐
      │ 等待中 │
      │ ────── │
      │ 已排队 │
      │        ├──开始───┐
      └────────┘         │
                         │
                         │
      ┌────────┐         │
      │ Run    │         │
      │        ├◄────────┘
      └────────┘"
    `)
  })
})

describe('classDiagram', () => {
  it('类块里的成员与继承箭头', () => {
    expect(
      draw(`classDiagram
class Animal {
  +String name
  +eat()
}
class Dog
Animal <|-- Dog`),
    ).toMatchInlineSnapshot(`
      "┌──────────────┐
      │ Animal       │
      │ ──────────── │
      │ +String name │
      │ +eat()       │
      │              ├◁────┐
      └──────────────┘     │
                           │
                           │
      ┌──────────────┐     │
      │ Dog          │     │
      │              ├─────┘
      └──────────────┘"
    `)
  })

  it('不带块体的 class 声明不会把后面的语句粘成一块', () => {
    // 判据是「同一行里两段用 `;` 隔开的关系」：`class Foo` 若无块体却被当成块开始，
    // 后面整行就不再切句，这段会被并成一条解析不了的关系。
    expect(
      draw(`classDiagram
class Foo
Foo --> Bar; Bar --> Baz`),
    ).toMatchInlineSnapshot(`
      "┌─────┐
      │ Foo │
      │     ├─────┐
      └─────┘     │
                  │
                  │
      ┌─────┐     │
      │ Bar │     │
      │     ├◄────┘
      │     ├───────┐
      └─────┘       │
                    │
                    │
      ┌─────┐       │
      │ Baz │       │
      │     ├◄──────┘
      └─────┘"
    `)
  })
})

describe('erDiagram', () => {
  it('基数、关系标签与属性块', () => {
    expect(
      draw(`erDiagram
CUSTOMER ||--o{ ORDER : places
CUSTOMER {
  string name PK
  string email UK
}`),
    ).toMatchInlineSnapshot(`
      "┌─────────────────┐
      │ CUSTOMER        │
      │ ─────────────── │
      │ string name PK  │
      │ string email UK │
      │                 ├──(1) places───┐
      └─────────────────┘               │
                                        │
                                        │
      ┌─────────────────┐               │
      │ ORDER           │               │
      │                 ├──(0..many)────┘
      └─────────────────┘"
    `)
  })

  it('属性只有注释时不留双空格', () => {
    expect(
      draw(`erDiagram
A {
  int id "主键"
}`),
    ).toMatchInlineSnapshot(`
      "┌───────────────┐
      │ A             │
      │ ───────────── │
      │ int id — 主键 │
      └───────────────┘"
    `)
  })
})

describe('subgraph', () => {
  it('组内节点连续排布，外面套一圈框', () => {
    expect(
      draw(`flowchart TD
subgraph one[第一组]
A[读] --> B[写]
end
B --> C[完成]`),
    ).toMatchInlineSnapshot(`
      "┌─第一组─────────┐
      │                │
      │ ┌──────┐       │
      │ │ 读   │       │
      │ │      ├─────┐ │
      │ └──────┘     │ │
      │              │ │
      │              │ │
      │ ┌──────┐     │ │
      │ │ 写   │     │ │
      │ │      ├◄────┘ │
      │ │      ├───────┼──┐
      │ └──────┘       │  │
      │                │  │
      └────────────────┘  │
                          │
                          │
        ┌──────┐          │
        │ 完成 │          │
        │      ├◄─────────┘
        └──────┘"
    `)
  })

  it('组内边走内侧车道，跨组边从框线穿出', () => {
    const lines = draw(`flowchart TD
subgraph g1[组一]
A --> B
end
subgraph g2[组二]
C --> D
end
B --> C`).split('\n')
    expect(lines[0]).toContain('组一')
    expect(lines.some((line) => line.includes('组二'))).toBe(true)
    // 跨组边要穿过组框的右边线：那一格画 `┼`（线穿过去），不是框的分叉点。
    expect(lines.some((line) => line.includes('┼'))).toBe(true)
    // 两个组框的右边线在同一列：组框是整张图最外层的框（顶部框线行里带组名）。
    const frameTops = lines.filter((line) => line.includes('┌') && (line.includes('组一') || line.includes('组二')))
    expect(frameTops.length).toBe(2)
    expect(new Set(frameTops.map((line) => line.indexOf('┐'))).size).toBe(1)
  })

  it('组内边不穿框：组框内不出现跨组用的外部车道拐角', () => {
    const lines = draw(`flowchart TD
subgraph g1[单组]
A --> B
end`).split('\n')
    // 只有一个组、组内一条边：整张图不出现 `┼`（没有任何线穿过框线）。
    expect(lines.some((line) => line.includes('┼'))).toBe(false)
    expect(lines[0]).toContain('单组')
  })

  it('未闭合的分组与跨组重复归属都退回源码', () => {
    expect(
      reason(`flowchart TD
subgraph one
A --> B`),
    ).toBe('unsupported')
    // 同一个节点先归了一组，再出现在另一组：后一组会变空，整张图不画。
    expect(
      reason(`flowchart TD
subgraph g1
A --> B
end
subgraph g2
A
end`),
    ).toBe('unsupported')
    // 组名与节点 id 撞车同样是歧义。
    expect(
      reason(`flowchart TD
A[节点]
subgraph A
A --> B
end`),
    ).toBe('unsupported')
  })

  it('横向（LR）时分组框与节点文字仍对齐', () => {
    expect(
      draw(`flowchart LR
subgraph g1[组一]
A[读] --> B[写]
end
B --> C[完成]`),
    ).toMatchInlineSnapshot(`
      "┌─组一───────────┐
      │                │
      │ ┌────┐  ┌────┐ │  ┌──────┐
      │ │ 读 │  │ 写 │ │  │ 完成 │
      │ └┬───┘  └┬─┬─┘ │  └┬─────┘
      │  │       ▲ │   │   ▲
      │  │       │ │   │   │
      │  │       │ │   │   │
      │  │       │ │   │   │
      │  └───────┘ │   │   │
      │            │   │   │
      └────────────┼───┘   │
                   │       │
                   │       │
                   └───────┘"
    `)
  })
})

describe('sequenceDiagram', () => {
  it('参与者、实线/虚线消息、Note 与自消息', () => {
    expect(
      draw(`sequenceDiagram
participant U as User
participant S as Server
U->>S: login
S-->>U: token
Note over U,S: cached
U->>U: retry`),
    ).toMatchInlineSnapshot(`
      "          ┌────────┐      ┌────────┐
                │ User   │      │ Server │
                └────────┘      └────────┘
                     │ login         │
                     ├───────────────▶
                     │               │
                     │ token         │
                     ◀┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┤
                     │               │
                     ┌───────────────┐
                     │ Note: cached  │
                     └───────────────┘
                     │ retry         │
                     ├───┐           │
                     ◀───┘           │
                     │               │"
    `)
  })

  it('alt 框随 end 收口', () => {
    expect(
      draw(`sequenceDiagram
A->>B: ask
alt ok
A->>B: go
else fail
A->>B: stop
end`),
    ).toMatchInlineSnapshot(`
      "          ┌───┐        ┌───┐
                │ A │        │ B │
                └───┘        └───┘
                  │ ask        │
                  ├────────────▶
                  │            │
      ┌─alt ok───────────────────────────────────────┐
      │           │            │                     │
      │           │            │                     │
      │           │ go         │                     │
      │           ├────────────▶                     │
      │           │            │                     │
      ├─else fail────────────────────────────────────┤
      │           │            │                     │
      │           │            │                     │
      │           │ stop       │                     │
      │           ├────────────▶                     │
      │           │            │                     │
      └──────────────────────────────────────────────┘
                  │            │
                  │            │"
    `)
  })
})

describe('降级', () => {
  it('超出可用宽度返回 too-wide', () => {
    expect(reason(`flowchart TD
A[Long label here] --> B[Another long label]`, 8)).toBe('too-wide')
  })

  it('节点超上限返回 limit', () => {
    const nodes = Array.from({ length: MERMAID_ASCII_MAX_NODES + 1 }, (_, index) => `N${String(index)}`).join(' --> ')
    expect(reason(`flowchart TD\n${nodes}`)).toBe('limit')
  })

  it('边超上限返回 limit', () => {
    const sources = Array.from({ length: 5 }, (_, index) => `S${String(index)}`).join(' & ')
    const targets = Array.from({ length: 5 }, (_, index) => `T${String(index)}`).join(' & ')
    const chains = Array.from({ length: 5 }, () => `${sources} --> ${targets}`).join('\n')
    expect(reason(`flowchart TD\n${chains}`)).toBe('limit')
  })

  it('标签超列宽返回 limit', () => {
    expect(reason(`flowchart TD\nA[${'x'.repeat(MERMAID_ASCII_MAX_LABEL + 1)}] --> B`)).toBe('limit')
  })

  it('源码超长返回 limit', () => {
    expect(reason(`flowchart TD\nA --> B\n%% ${'x'.repeat(MERMAID_ASCII_MAX_SOURCE)}`)).toBe('limit')
  })

  it('没覆盖的图族返回 unsupported', () => {
    expect(reason(`gitGraph
commit`)).toBe('unsupported')
    expect(reason(`pie
"a" : 1`)).toBe('unsupported')
    expect(reason(`journey
title x`)).toBe('unsupported')
  })

  it('空文档与只有注释的文档返回 unsupported', () => {
    expect(reason('')).toBe('unsupported')
    expect(reason(`flowchart TD
%% 只有注释`)).toBe('unsupported')
  })

  it('同名节点重复声明成不同标签返回 unsupported', () => {
    expect(reason(`flowchart TD
A[One] --> B
A[Two] --> C`)).toBe('unsupported')
  })

  it('标签里的制表符与结构符返回 unsupported', () => {
    expect(reason('flowchart TD\nA --> B')).toBe('ok')
    expect(reason('flowchart TD\nA["x\ty"] --> B')).toBe('unsupported')
  })

  it('组合符标签退回源码（终端里不单独占列）', () => {
    expect(reason('flowchart TD\nA[e\u0301] --> B')).toBe('unsupported')
  })

  it('sequence 缺 end 返回 unsupported', () => {
    expect(reason(`sequenceDiagram
A->>B: hi
alt ok`)).toBe('unsupported')
  })

  it('sequence 参与者超上限返回 limit', () => {
    const lines = Array.from({ length: 9 }, (_, index) => `P${String(index)}->>P0: hi`).join('\n')
    expect(reason(`sequenceDiagram\n${lines}`)).toBe('limit')
  })

  it('边上限常量与 codex 一致', () => {
    expect(MERMAID_ASCII_MAX_EDGES).toBe(24)
    expect(MERMAID_ASCII_MAX_NODES).toBe(16)
  })
})
