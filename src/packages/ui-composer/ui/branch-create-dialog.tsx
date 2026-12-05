/**
 * 「创建并检出分支」的弹框（照 zcode：菜单底部那一格点开是一张独立小卡，不是就地展开一格输入框）。
 *
 * 为什么不就地展开：这一格展开会把菜单底部撑高、把清单往上挤（分支多时当前分支那一行
 * 就被挤出视野），而且名字一长那格输入框把菜单宽度也带偏。独立小卡的宽度由卡的规则定，
 * 与菜单解耦。
 *
 * 与菜单是**兄弟**而不是子节点（父组件把它挂在 `.composer-git` 那一层）：提交时会先收起
 * 菜单（接下来要弹审批卡，菜单盖在卡上面会让人点不到），而这张卡要留着——失败时名字还在，
 * 用户改一个字符再来一次，不必重开菜单重打一遍。
 *
 * Esc 关、Tab 圈在卡内、关掉把焦点还给来源：这三件由 `useDialogFocus` 统一管（与提交对话框
 * 同一套）。
 *
 * @module dsc-ui-shell/plugins/composer/branch-create-dialog
 */
import { useState, type ReactNode } from 'react'
import { createT } from '@dsc/ui'
import { useDialogFocus } from '@dsc/ui-primitives'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 弹框的输入：忙碌态与两个动作由调用方给（重名 / 权限这些判断在宿主，卡里不抢着做）。 */
export interface BranchCreateDialogProps {
  /** 有一次 `git-branch-create` 在跑：期间输入与两颗钮都禁用，免得连提交两次。 */
  busy: boolean
  onClose: () => void
  onSubmit: (name: string) => void
}

export function BranchCreateDialog({ busy, onClose, onSubmit }: BranchCreateDialogProps): ReactNode {
  const [name, setName] = useState('')
  // 条件渲染（打开才挂载），所以这里常 true（与提交对话框同一写法）。
  const dialog = useDialogFocus(true, onClose)
  const trimmed = name.trim()
  const canSubmit = trimmed !== '' && !busy

  const submit = (): void => {
    if (!canSubmit) return
    onSubmit(trimmed)
  }

  return (
    <div className="git-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="git-dialog branch-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('branch.create.title')}
        ref={dialog.ref}
        onClick={(event) => {
          event.stopPropagation()
        }}
      >
        <div className="git-dialog-head">{t('branch.create.title')}</div>
        <form
          className="branch-create-form"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <input
            className="branch-create-input"
            type="text"
            data-autofocus
            value={name}
            placeholder={t('branch.create.placeholder')}
            aria-label={t('branch.create.aria')}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value)
            }}
          />
          <div className="git-dialog-foot">
            <button type="button" className="icon-btn" onClick={onClose} disabled={busy}>
              {t('branch.create.cancel')}
            </button>
            <button type="submit" className="btn-primary" disabled={!canSubmit}>
              {busy ? t('branch.create.busy') : t('branch.create.submit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
