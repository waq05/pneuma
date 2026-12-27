/**
 * 分支控制（输入框上方那一行）：一颗钮显示当前分支，点开是「搜 / 切 / 新建」菜单。
 *
 * 读数来自宿主快照面 `surfaces.git`（宿主自己按节奏拍，壳只渲染），不是仓库时整行不画。
 * 写口（切 / 新建）走 `dock` 的写类 op，与暂存 / 提交同一档：过审批。
 *
 * 开关是受控的（`open` / `onOpenChange`）：输入区那几张浮层互斥，谁开谁关由父组件定；
 * 清单、搜索词、新建输入框这些只属于这张菜单的状态留在本组件里。
 *
 * 从 `composer/ui.tsx` 拆出来（2026-10-28，只搬不改）。
 *
 * @module dsc-ui-shell/plugins/composer/branch-menu
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { HUMAN_WAIT_TIMEOUT_MS, IconBranch, IconCheck, IconChevronDown, IconGitGraph, IconPlus, IconSearch, openDockTab, toastOk, useHostChannel, type GitSurface } from '@dsc/ui'
import { createT } from '@dsc/ui'
import { Presence } from '@dsc/ui-primitives'
// 本包自己的中英对照：中文原文是语义真源，英文是译本（构建时内联进插件 bundle）。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'
import { BranchCreateDialog } from './branch-create-dialog'
import { filteredBranches, wouldOverwrite, type GitBranchRow } from './git-branch'

/** 本包的取词器：语言由启动图的 `host.language` 决定。 */
const t = createT({ zh, en })

/** `dock git-branches` 的回包（宿主 desktop-dock 的形状）。 */
interface GitBranchList {
  current: string
  detached: boolean
  branches: GitBranchRow[]
  /** 远端跟踪分支（工作树起点可选；老宿主不给时按空数组处理）。 */
  remotes?: string[]
}

/** 菜单的输入：开关归父组件，读数与通道由调用方递进来。 */
export interface BranchMenuProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  git: GitSurface
  channel: ReturnType<typeof useHostChannel>
  /** 失败写到输入框下面那行（那颗钮就在输入框上方，用户的眼睛在那儿）。 */
  onFault: (text: string | null) => void
  /**
   * 渲染在分支钮右边的同一行（工作树开关用）。
   *
   * 为什么挂在这里而不是让调用方自己包一层：`.composer-git` 是「输入框上方那一行」，
   * 多包一层 flex 容器会和它自己的内边距叠成两条基线，钮就对不齐了。
   */
  trailing?: ReactNode
  /**
   * 工作树起点模式：勾上「独立工作树」之后，这颗钮从「切换分支」变成「从哪个起点检出」。
   * 选中只改这一格的 ref，不改当前分支、不走 `git-checkout` 审批。
   */
  worktree?: {
    ref: string | null
    onChange(ref: string | null): void
  }
}

export function BranchMenu({ open, onOpenChange, git, channel, onFault, trailing, worktree }: BranchMenuProps): ReactNode {
  const worktreeMode = worktree !== undefined
  /** 分支清单：null = 还没读到（菜单里显示「正在读取分支…」）。每次展开都重读一次。 */
  const [branchList, setBranchList] = useState<GitBranchList | null>(null)
  const [branchQuery, setBranchQuery] = useState('')
  /** 有分支动作在跑（切换 / 新建）：期间整个菜单禁用，免得连点两下切两次。 */
  const [branchBusy, setBranchBusy] = useState(false)
  /** 「创建并检出…」那张弹框开着没有（弹框自己持有输入的名字）。 */
  const [createOpen, setCreateOpen] = useState(false)
  const branchRows = useRef<HTMLDivElement | null>(null)

  /**
   * 当前分支那一行底下的第二行小字（照 zcode 的形态：当前行是「名字 + 一句现状」）。
   *
   * 只在**有未提交改动**时出这一行：干净仓库里这句话没有信息量，而当前行与其它行
   * 等高时整张清单更整齐。HEAD 分离时清单里根本没有「当前」那一行可挂，
   * 那句现状改挂在分组名右边（见下面的 `git-group-note`）。
   */
  const currentNote = git.dirtyFileCount > 0 ? t('branch.row.note.dirty', { count: git.dirtyFileCount }) : ''
  /** HEAD 分离的现状提示：分组名右边那半句。 */
  const detachedNote = git.detached || branchList?.detached === true ? t('branch.row.note.detached') : ''
  /** 工作树模式下的当前 HEAD 文案（游离时只说「当前 HEAD」）。 */
  const worktreeHeadLabel = git.detached
    ? t('worktree.ref.currentHeadDetached')
    : t('worktree.ref.currentHead', { branch: git.branch })
  const worktreeRefLabel = worktree === undefined
    ? git.branch
    : (worktree.ref ?? worktreeHeadLabel)
  const branchTip =
    worktree === undefined
      ? git.detached
        ? t('branch.tip.detached')
        : t('branch.tip.current', { branch: git.branch })
      : t('worktree.ref.tip', { ref: worktree.ref ?? worktreeHeadLabel })
  const groupNote = worktreeMode ? t('worktree.ref.groupNote') : detachedNote
  const groupTitle = worktreeMode ? t('worktree.ref.group') : t('branch.group')
  const remoteQuery = branchQuery.trim().toLowerCase()
  const remoteBranches = (branchList?.remotes ?? []).filter(
    (name) => remoteQuery === '' || name.toLowerCase().includes(remoteQuery),
  )

  /**
   * 分支菜单展开时读一次本地分支清单（`dock git-branches`，读类 op 直接放行）。
   *
   * 每次展开都重读（对照参考实现：切完再展开必须是新的那一份，不能复用上次的快照）。
   * 关掉菜单不清清单——下一次展开会立刻重读，清空只会闪一下「正在读取」。
   */
  useEffect(() => {
    if (!open) return undefined
    let alive = true
    setBranchQuery('')
    void channel
      .invoke<GitBranchList>('dock', ['git-branches', {}])
      .then((list) => {
        if (alive) setBranchList(list)
      })
      .catch((reason: unknown) => {
        if (!alive) return
        setBranchList(null)
        onFault(t('branch.readFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      })
    return () => {
      alive = false
    }
  }, [open, channel, git.branch])

  // 清单到手后把「当前分支」那一条滚进视野（参考实现同款）：分支多的仓库里，
  // 展开就看到自己在哪，不必自己找。`block: 'nearest'` 已在视野里就不动。
  useEffect(() => {
    if (!open || branchList === null) return
    const node = branchRows.current?.querySelector<HTMLElement>('[data-branch-current="true"]')
    node?.scrollIntoView({ block: 'nearest' })
  }, [open, branchList])

  /**
   * 切分支：`dock git-checkout`（**写类 op，过审批**——切分支会把改动带过去或让 git 拒掉，
   * 所以与暂存 / 提交同一档，卡片上写着切到哪个分支）。
   *
   * 失败分两种，都往输入的 fault 行上写（那颗钮就在输入框上方，用户的眼睛在那儿）：
   *   - 审批被拒 / git 自己拒（工作树里有会被覆盖的改动）：git 的原文已经说清了是哪些文件，
   *     原样给出去，再补一句「往哪儿走」（先提交或暂存）。
   *   - 通道 / 参数层面的错：原文照给。
   */
  const switchBranch = (name: string): void => {
    setBranchBusy(true)
    onFault(null)
    // 菜单先收起来：接下来可能弹审批卡，卡才是这一刻该看的东西（菜单盖在卡上面会让人点不到）。
    onOpenChange(false)
    void channel
      .invoke('dock', ['git-checkout', { branch: name }], { timeoutMs: HUMAN_WAIT_TIMEOUT_MS })
      .then(() => {
        toastOk(t('branch.switched', { name }))
      })
      .catch((reason: unknown) => {
        const text = reason instanceof Error ? reason.message : String(reason)
        onFault(wouldOverwrite(text) ? t('branch.overwrite', { message: text }) : text)
      })
      .finally(() => {
        setBranchBusy(false)
      })
  }

  /** 新建分支并切过去：`dock git-branch-create`（同样是写类 op，过审批）。 */
  const createBranch = (name: string): void => {
    setBranchBusy(true)
    onFault(null)
    // 菜单先收起来：接下来可能弹审批卡，卡才是这一刻该看的东西（菜单盖在卡上面会让人点不到）。
    // 弹框**不收**：失败时名字还在，改一个字符就能再来一次（见 branch-create-dialog.tsx 的注释）。
    onOpenChange(false)
    void channel
      .invoke('dock', ['git-branch-create', { branch: name }], { timeoutMs: HUMAN_WAIT_TIMEOUT_MS })
      .then(() => {
        setCreateOpen(false)
        toastOk(t('branch.created', { name }))
      })
      .catch((reason: unknown) => {
        onFault(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        setBranchBusy(false)
      })
  }

  // 读数来自宿主快照面 `surfaces.git`（宿主自己按节奏拍，壳只渲染），**不是仓库时整行不画**。
  // 写口（切 / 新建）走 `dock` 的写类 op，与暂存 / 提交同一档：过审批。
  return git.repo ? (
    <div className="composer-git">
      <div className="model-anchor">
        <button
          type="button"
          className={`model-btn git-btn${open ? ' open' : ''}`}
          data-tip={branchTip}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => {
            // 四张浮层互斥：开这一张由父组件把别的收掉（onOpenChange 里做）。
            onOpenChange(!open)
          }}
        >
          <IconBranch size={13} />
          <span className="git-branch-name">{worktreeRefLabel}</span>
          <IconChevronDown size={12} />
        </button>
        <Presence show={open}>
          {(leaving) => (
          <>
            <div
              className="pop-mask"
              data-leaving={leaving ? '1' : undefined}
              onClick={() => {
                onOpenChange(false)
              }}
            />
            <div
              className="model-pop git-pop"
              data-leaving={leaving ? '1' : undefined}
              role="menu"
              aria-label={worktreeMode ? t('worktree.ref.menuAria') : t('branch.menu.aria')}
            >
              <div className="git-search">
                <IconSearch size={13} />
                <input
                  type="text"
                  value={branchQuery}
                  placeholder={t('branch.search.placeholder')}
                  aria-label={t('branch.search.aria')}
                  autoFocus
                  onChange={(event) => {
                    setBranchQuery(event.target.value)
                  }}
                />
              </div>
              <div className="pop-group git-group">
                {groupTitle}
                {groupNote === '' ? null : <span className="git-group-note">{groupNote}</span>}
              </div>
              <div className="model-list git-branch-list" ref={branchRows}>
                {branchList === null ? (
                  <div className="pop-item">
                    <span className="name">{t('branch.loading')}</span>
                  </div>
                ) : worktree !== undefined ? (
                  <>
                    {branchQuery.trim() === '' ? (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={worktree.ref === null}
                        className={`pop-item git-row${worktree.ref === null ? ' on current' : ''}`}
                        title={t('worktree.ref.row', { name: worktreeHeadLabel })}
                        onClick={() => {
                          worktree.onChange(null)
                          onOpenChange(false)
                        }}
                      >
                        <IconBranch size={13} className="git-item-icon" />
                        <span className="git-row-text">
                          <span className="name">{worktreeHeadLabel}</span>
                        </span>
                        {worktree.ref === null ? <IconCheck size={14} className="check" /> : null}
                      </button>
                    ) : null}
                    {filteredBranches(branchList.branches, branchQuery).map((row) => {
                      const selected = worktree.ref === row.name
                      return (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          key={row.name}
                          className={`pop-item git-row${selected ? ' on current' : ''}`}
                          title={t('worktree.ref.row', { name: row.name })}
                          onClick={() => {
                            worktree.onChange(row.name)
                            onOpenChange(false)
                          }}
                        >
                          <IconBranch size={13} className="git-item-icon" />
                          <span className="git-row-text">
                            <span className="name">{row.name}</span>
                            {row.current && currentNote !== '' ? (
                              <span className="git-row-note">{currentNote}</span>
                            ) : null}
                          </span>
                          {selected ? <IconCheck size={14} className="check" /> : null}
                        </button>
                      )
                    })}
                    {remoteBranches.length > 0 ? (
                      <>
                        <div className="pop-group git-group">{t('worktree.ref.remoteGroup')}</div>
                        {remoteBranches.map((name) => {
                          const selected = worktree.ref === name
                          return (
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              key={name}
                              className={`pop-item git-row${selected ? ' on current' : ''}`}
                              title={t('worktree.ref.row', { name })}
                              onClick={() => {
                                worktree.onChange(name)
                                onOpenChange(false)
                              }}
                            >
                              <IconBranch size={13} className="git-item-icon" />
                              <span className="git-row-text">
                                <span className="name">{name}</span>
                              </span>
                              {selected ? <IconCheck size={14} className="check" /> : null}
                            </button>
                          )
                        })}
                      </>
                    ) : null}
                    {branchQuery.trim() !== '' &&
                    filteredBranches(branchList.branches, branchQuery).length === 0 &&
                    remoteBranches.length === 0 ? (
                      <div className="pop-item">
                        <span className="name">{t('branch.noMatch')}</span>
                      </div>
                    ) : null}
                  </>
                ) : filteredBranches(branchList.branches, branchQuery).length === 0 ? (
                  <div className="pop-item">
                    <span className="name">
                      {branchQuery.trim() === '' ? t('branch.empty') : t('branch.noMatch')}
                    </span>
                  </div>
                ) : (
                  filteredBranches(branchList.branches, branchQuery).map((row) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={row.current}
                      key={row.name}
                      className={`pop-item git-row${row.current ? ' on current' : ''}`}
                      title={
                        row.current ? t('branch.row.current', { name: row.name }) : t('branch.row.switch', { name: row.name })
                      }
                      disabled={row.current || branchBusy}
                      {...(row.current ? { 'data-branch-current': 'true' } : {})}
                      onClick={() => {
                        switchBranch(row.name)
                      }}
                    >
                      <IconBranch size={13} className="git-item-icon" />
                      <span className="git-row-text">
                        <span className="name">{row.name}</span>
                        {row.current && currentNote !== '' ? (
                          <span className="git-row-note">{currentNote}</span>
                        ) : null}
                      </span>
                      {row.current ? <IconCheck size={14} className="check" /> : null}
                    </button>
                  ))
                )}
              </div>
              {worktreeMode ? null : (
                <div className="git-foot">
                  <button
                    type="button"
                    className="git-foot-btn"
                    disabled={branchBusy}
                    onClick={() => {
                      // 先收菜单再开卡：菜单自己也是半透明的浮层，两张卡叠在一起会糊成一片
                      // （实机截图里字压字）。卡挂在 `.composer-git` 这一层，菜单收掉它还在。
                      onOpenChange(false)
                      setCreateOpen(true)
                    }}
                  >
                    <IconPlus size={13} />
                    {t('branch.create.open')}
                  </button>
                  {/* 照 zcode：底部第二条是「Git 图谱」——开右侧栏那张提交图页签。
                      读类 op（`git-log { graph: true }`）直接放行，不过审批。 */}
                  <button
                    type="button"
                    className="git-foot-btn"
                    onClick={() => {
                      openDockTab('git-graph')
                      onOpenChange(false)
                    }}
                  >
                    <IconGitGraph size={13} />
                    {t('branch.graph.open')}
                  </button>
                </div>
              )}
            </div>
          </>
          )}
        </Presence>
      </div>
      {/* 弹框挂在按钮这一层而不是菜单里面：菜单收起（提交时）它要留下，失败时能接着改。 */}
      {!worktreeMode && createOpen ? (
        <BranchCreateDialog
          busy={branchBusy}
          onClose={() => {
            setCreateOpen(false)
          }}
          onSubmit={(name) => {
            createBranch(name)
          }}
        />
      ) : null}
      {trailing ?? null}
    </div>
  ) : null
}
