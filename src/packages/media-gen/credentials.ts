/**
 * media-gen 的密钥：每个生成服务一把，只写不读。
 *
 * ## 为什么单独一个模块
 *
 * 设计文档 §3.3 把「密钥」与「普通配置」分成两条存储：普通配置进 `plugins.json`，密钥进
 * `~/.dsc/credentials.yaml`（mode 600）。这条分工不能靠设置页自觉——它同时是「不回显」
 * 的实现方式：设置分区 `values()` 里这些 key 永远返回空串，想拿到真值只能经
 * {@link readCredential} 读凭据库。**任何代码都不许把读到的值写回 `plugins.json` 或卡片。**
 *
 * ref 的命名沿用 `web-search` / 模型端点那一套：`<服务名大写>_API_KEY`
 * （模型端点见 `src/core/config-store.ts:254`，同一个规律）。服务名里的非字母数字折成
 * 下划线，所以「openai-a」与「openai_a」会撞成同一个 ref——这是有意的：ref 只用于
 * 环境变量名，撞名时用户应当自己改服务名。
 *
 * 读值统一走 `resolveCredentialRef`（环境变量优先，再两个凭据文件；见
 * `src/core/config.ts:352`）。为什么不用 `process.env[name]`：凭据库的 key 是宿主启动时
 * 才注进 env 的，插件比那次注入早挂载一个节拍就会读到空值。写值走 `writeProviderKey`
 * （`src/core/config-store.ts:309`），它同时写文件与 `process.env`，保存后立刻生效。
 *
 * @module dsc/plugins/media-gen/credentials
 */
import { resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import { writeProviderKey } from '@pneuma/runtime/core/config-store.js'

/**
 * 服务名 → 凭据 ref：`<服务名大写>_API_KEY`。
 *
 * 例：`openai-a` → `OPENAI_A_API_KEY`；`即梦` → `MEDIA_GEN_API_KEY`（汉字没有 ASCII
 * 对应，全折成下划线后为空，退回 `MEDIA_GEN`，避免生成一个叫 `_API_KEY` 的怪名字）。
 */
export function serviceKeyRef(name: string): string {
  const normalized = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `${normalized === '' ? 'MEDIA_GEN' : normalized}_API_KEY`
}

/** 这个服务的密钥是否已配置（环境变量或凭据库任一有效）。 */
export function credentialConfigured(name: string): boolean {
  return resolveCredentialRef(serviceKeyRef(name)) !== ''
}

/**
 * 读密钥明文。
 *
 * 只允许在**发请求前**调用，且返回值不许进日志、卡片、`presentation` 或 `plugins.json`。
 * 读不到时给空串（调用方给可执行指引，不要抛「鉴权失败」这类远处报错）。
 */
export function readCredential(name: string): string {
  return resolveCredentialRef(serviceKeyRef(name))
}

/**
 * 写 / 清一个服务的密钥，返回一句可以直接显示的说明（不含密钥值）。
 *
 * 传空串等于清除：设置页把输入框清空再保存就走这条，`writeProviderKey` 会从
 * `credentials.yaml` 删掉这一项。删除后还要把 `process.env[ref]` 也清掉：同一进程里
 * 刚保存过的 key 会被 `writeProviderKey` 同时写进 env，只删文件的话「已配置」会一直亮着
 * 直到重启（用户会以为清除没生效）。外部 shell 导出的同名变量只影响本进程，下次启动仍在。
 */
export function writeCredential(name: string, value: string): string {
  const ref = serviceKeyRef(name)
  const key = value.trim()
  const notice = writeProviderKey(ref, key === '' ? null : key)
  if (key === '') {
    delete process.env[ref]
    return `已清除 ${ref}`
  }
  return notice
}
