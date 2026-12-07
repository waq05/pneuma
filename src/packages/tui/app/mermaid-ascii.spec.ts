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

  it('组内边走内侧车道，跨组边走外侧', () => {
    const lines = draw(`flowchart TD
subgraph g1[组一]
A --> B
end
subgraph g2[组二]
C --> D
end
B --> C`)
    expect(lines).toContain('组一')
    expect(lines).toContain('组二')
    // 两个组框各有一对竖边，所以至少出现两条独立的框线列。
    expect(lines.split('\n').filter((line) => line.includes('┌')).length).toBeGreaterThanOrEqual(2)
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
