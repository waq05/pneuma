/**
 * 「Git 图谱」页签：把 `git log --graph` 画成一列带泳道色的提交。
 *
 * 数据只有一条读类 op（`dock git-log { graph: true }`，见 `desktop-dock/index.ts`），
 * 解析在 `./git-graph.ts`（零依赖，探针直读）。图线是**原样**渲染 git 给的
 * `* | / \ _` 字符，只把每一列染上一个循环色——不自己推算泳道，省掉一整类
 * 「合并画错线」的 bug。
 *
 * 入口有两处：右侧栏「开始」页没有单独入口卡（这块是伴读面，不是主功能），
 * 分支菜单底部的「Git 图谱」直接 `openDockTab('git-graph')`。
 *
 * @module dsc-ui-shell/plugins/files/git-graph-panel
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { IconRefresh, createT, useHostChannel } from '@dsc/ui'
import { laneCells, parseGraphLog, type GitGraphRow } from './git-graph'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

export function GitGraphPanel(): ReactNode {
  const channel = useHostChannel()
  /** null = 还没读到（画「正在读取」），[] = 读到了但仓库是空的。 */
  const [rows, setRows] = useState<GitGraphRow[] | null>(null)
  const [error, setError] = useState('')

  const load = useCallback((): void => {
    setError('')
    void channel
      .invoke<{ graph: string }>('dock', ['git-log', { graph: true }])
      .then((data) => {
        setRows(parseGraphLog(String(data?.graph ?? '')))
      })
      .catch((cause: unknown) => {
        setRows([])
        setError(t('files.graph.failed', { message: cause instanceof Error ? cause.message : String(cause) }))
      })
  }, [channel])

  useEffect(() => {
    load()
  }, [load])

  return (
    <div className="git-graph-pane">
      <div className="files-bar">
        <span className="files-cwd">{t('files.graph.title')}</span>
        <button
          type="button"
          className="icon-btn"
          data-tip={t('files.graph.refreshTip')}
          aria-label={t('files.graph.refresh')}
          onClick={load}
        >
          <IconRefresh size={13} />
        </button>
      </div>
      {error === '' ? null : <div className="tree-note">{error}</div>}
      <div className="git-graph-list">
        {rows === null ? (
          <div className="tree-note">{t('files.graph.loading')}</div>
        ) : rows.length === 0 ? (
          <div className="tree-note">{t('files.graph.empty')}</div>
        ) : (
          rows.map((row, index) => (
            // 行没有稳定 id（同一段图线可能重复），按位置作 key：这一列只读、不重排。
            <div className={`git-graph-row${row.hash === '' ? ' lane-only' : ''}`} key={`${String(index)}:${row.hash}`}>
              <code className="git-graph-lanes">
                {laneCells(row.graph).map((cell, cellIndex) =>
                  cell.char === ' ' ? (
                    <span key={String(cellIndex)}> </span>
                  ) : (
                    <span className={`git-lane-${String(cell.lane)}`} key={String(cellIndex)}>
                      {cell.char}
                    </span>
                  ),
                )}
              </code>
              {row.hash === '' ? null : (
                <>
                  <code className="git-graph-hash">{row.hash}</code>
                  <span className="git-graph-msg" title={row.subject}>
                    {row.subject}
                  </span>
                  <span className="git-graph-meta">{`${row.author} · ${row.date}`}</span>
                </>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
