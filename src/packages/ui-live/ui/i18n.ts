/**
 * 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。
 * controller 与页面共用这一份。
 *
 * @module pneuma/ui-live/ui/i18n
 */
import { createT } from '@dsc/ui'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

export const t = createT({ zh, en })
