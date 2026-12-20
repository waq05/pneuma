/**
 * 受管工作树纯逻辑的确定性探针（docs/voice-input-and-worktree-design.md §5.4）。
 *
 * 钉的是四类容易写错、写错了很难看出来的判断：
 *   [1] 目录布局：受管根、bucket 合法性、目录名；
 *   [2] 路径解析：两级布局、monorepo 子目录、越界；
 *   [3] 包含判定：`C:\a` 不能把 `C:\ab` 当子目录（前缀陷阱）；
 *   [4] git 输出解析与失败归因：`-z` 格式、detached、prunable、报错分类。
 *
 * 第 [5] 段是反向对照：用朴素的 `startsWith` 判包含，第 [3] 段那几条会全绿——证明本探针
 * 不是空转，确实在验「按路径段判」这件事。
 *
 * 运行：node scripts/worktree-test.mjs（纯 Node 类型擦除直读 .ts，只依赖 node:path）
 *
 * @module dsc/scripts/worktree-test
 */
const wt = await import(new URL('../src/core/worktree.ts', import.meta.url).href)
const {
  WORKTREE_INCLUDE_FILE,
  WORKTREE_OUTPUT_LIMIT,
  ignoredCandidatesArgs,
  classifyGitFailure,
  includeCandidatesArgs,
  isManagedBucket,
  isPathInside,
  isSamePath,
  parseWorktreeListPorcelain,
  parseWorktreePath,
  pickIncludedFiles,
  repoRootFromCommonGitDir,
  resolveManagedRoot,
  sourceRepoFromGitFile,
  tailOutput,
  worktreeDirectoryName,
  worktreeLabel,
} = wt

let passed = 0
let failures = 0
const check = (name, condition, detail) => {
  if (condition) {
    passed += 1
    console.log(`  ok  ${name}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  <- ${detail}`}`)
  }
}

const DATA = 'C:\\Users\\me\\.dsc'
const ROOT = resolveManagedRoot(DATA)

console.log('[1] 目录布局')
{
  check('受管根 = 数据根下的 worktrees', ROOT === 'C:\\Users\\me\\.dsc\\worktrees', ROOT)
  check('清单文件名是 .worktreeinclude', WORKTREE_INCLUDE_FILE === '.worktreeinclude', WORKTREE_INCLUDE_FILE)
  check('4 位小写 hex 是合法 bucket', isManagedBucket('3f2a'), '')
  check('大写不算（git 与路径都不认大小写混写的布局）', isManagedBucket('3F2A') === false, '')
  check('长度不对不算', isManagedBucket('3f2') === false && isManagedBucket('3f2ab') === false, '')
  check('非 hex 字符不算', isManagedBucket('3g2a') === false, '')
  check('目录名取仓库 basename', worktreeDirectoryName('D:\\code\\numa') === 'numa', '')
  check('目录名忽略结尾分隔符', worktreeDirectoryName('D:\\code\\numa\\') === 'numa', '')
  check('界面短标识是「仓库名 · bucket」', worktreeLabel('numa', '3f2a') === 'numa · 3f2a', '')
}

console.log('[2] 路径解析')
{
  const rootOnly = parseWorktreePath(ROOT, ROOT)
  check('受管根本身不是一条工作树', rootOnly === null, JSON.stringify(rootOnly))
  const bucketOnly = parseWorktreePath(ROOT, `${ROOT}\\3f2a`)
  check('只有一级（没检出来）不算', bucketOnly === null, JSON.stringify(bucketOnly))
  const bad = parseWorktreePath(ROOT, `${ROOT}\\zzzz\\numa`)
  check('bucket 不是 4 位 hex 不算受管', bad === null, JSON.stringify(bad))
  const outside = parseWorktreePath(ROOT, 'D:\\code\\numa')
  check('布局外的路径不算受管', outside === null, JSON.stringify(outside))
  const ok = parseWorktreePath(ROOT, `${ROOT}\\3f2a\\numa`)
  check('两级布局解析出根、bucket、名字', ok !== null && ok.worktreeRoot === `${ROOT}\\3f2a\\numa` && ok.bucket === '3f2a' && ok.name === 'numa', JSON.stringify(ok))
  check('输入就是根时相对路径为空', ok !== null && ok.relativePath === '', JSON.stringify(ok))
  const nested = parseWorktreePath(ROOT, `${ROOT}\\3f2a\\numa\\packages\\ui`)
  check('monorepo 子目录保留相对路径', nested !== null && nested.worktreeRoot === `${ROOT}\\3f2a\\numa` && nested.relativePath === 'packages\\ui', JSON.stringify(nested))
}

console.log('[3] 包含判定：按路径段判，不按字符串前缀判')
{
  check('兄弟目录不算子目录（C:\\a 对 C:\\ab）', isPathInside('C:\\a', 'C:\\ab') === false, 'startsWith 会判 true')
  check('真子目录算', isPathInside('C:\\a', 'C:\\a\\b') === true, '')
  check('自己算自己', isPathInside('C:\\a', 'C:\\a') === true, '')
  check('父目录不算', isPathInside('C:\\a\\b', 'C:\\a') === false, '')
  check('盘符不同不算', isPathInside('C:\\a', 'D:\\a\\b') === false, '')
  check('同一路径（结尾分隔符不同）算同一处', isSamePath('C:\\a', 'C:\\a\\') === true, '')
  check('Windows 上大小写不同算同一处', isSamePath('C:\\Users\\Me', 'c:\\users\\me') === true, '')
  check('不同路径不算同一处', isSamePath('C:\\a', 'C:\\b') === false, '')
}

console.log('[4] git worktree list --porcelain -z 的解析')
{
  const output = [
    'worktree D:\\code\\numa',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/dev',
    '',
    'worktree D:\\data\\worktrees\\3f2a\\numa',
    'HEAD 2222222222222222222222222222222222222222',
    'detached',
    '',
    'worktree D:\\data\\worktrees\\9c1b\\numa',
    'HEAD 3333333333333333333333333333333333333333',
    'branch refs/heads/feat/x',
    'prunable gitdir file points to non-existent location',
    '',
  ].join('\0')
  const rows = parseWorktreeListPorcelain(output)
  check('三条记录都解析出来', rows.length === 3, String(rows.length))
  check('主检出：分支去掉 refs/heads 前缀', rows[0]?.path === 'D:\\code\\numa' && rows[0]?.branch === 'dev', JSON.stringify(rows[0]))
  check('detached 的工作树没有分支', rows[1]?.branch === null, JSON.stringify(rows[1]))
  check('prunable 被标出来（目录被用户在外部删了）', rows[2]?.prunable === true, JSON.stringify(rows[2]))
  check('没写 prunable 的就是 false', rows[0]?.prunable === false, JSON.stringify(rows[0]))
  check('空输出解析成空清单', parseWorktreeListPorcelain('').length === 0, '')
  check('不认识的键不影响解析（git 加字段不会崩）', parseWorktreeListPorcelain('worktree D:\\w\0HEAD a\0locked reason here\0').length === 1, '')
}

console.log('[5] 拷贝清单的 git 参数与失败归因')
{
  const include = includeCandidatesArgs()
  check('候选清单按 .worktreeinclude 取（不列举整个仓库的被忽略文件）', include.includes('--exclude-from=.worktreeinclude'), include.join(' '))
  check('未跟踪 + 被忽略 + NUL 分隔', include.includes('--others') && include.includes('--ignored') && include.includes('-z'), include.join(' '))
  const ignored = ignoredCandidatesArgs()
  check('被忽略的全集按仓库标准规则取', ignored.includes('--exclude-standard') && ignored.includes('-z'), ignored.join(' '))
  // 为什么不用 check-ignore：它对 -z 要求配 --stdin，执行层不接 stdin，真踩过
  // `fatal: -z only makes sense with --stdin`。所以只许两次 ls-files 求交。
  check(
    '取交集：只在两份清单里都出现的才算（清单匹配 + 真被忽略）',
    pickIncludedFiles(['.env', 'keep.txt', 'a/b.log'], ['.env', 'a/b.log', 'other']).join('|') === '.env|a/b.log',
    '',
  )
  check('候选顺序保留（日志与进度可读）', pickIncludedFiles(['b', 'a'], ['a', 'b']).join('|') === 'b|a', '')
  check('一份空清单得到空结果', pickIncludedFiles([], ['.env']).length === 0 && pickIncludedFiles(['.env'], []).length === 0, '')
  check('不是仓库：not-repository', classifyGitFailure('fatal: not a git repository (or any of the parent directories): .git') === 'not-repository', '')
  check('起点不存在：invalid-start-ref', classifyGitFailure("fatal: ambiguous argument 'nope^{commit}': unknown revision or path not in the working tree.") === 'invalid-start-ref', '')
  check('认不出来的报错归 git-failed（不猜）', classifyGitFailure('fatal: something nobody predicted') === 'git-failed', '')
  const long = 'x'.repeat(WORKTREE_OUTPUT_LIMIT + 50)
  check('输出只留末尾到上限', tailOutput(long).length === WORKTREE_OUTPUT_LIMIT, String(tailOutput(long).length))
  check('短输出原样返回', tailOutput('abc') === 'abc', '')
}

console.log('[6] 反向对照：朴素的字符串前缀判定会放过兄弟目录')
{
  const naive = (parent, candidate) => candidate.startsWith(parent)
  check('朴素判定把 C:\\ab 当成 C:\\a 的子目录（本探针不是空转）', naive('C:\\a', 'C:\\ab') === true, '')
  check('本模块判 false', isPathInside('C:\\a', 'C:\\ab') === false, '')
}

console.log('[7] 源仓库反推：common-dir 与 linked worktree 的 .git 文件')
{
  check('普通仓库的 common-dir 取 .git 父目录', repoRootFromCommonGitDir('D:\\code\\numa\\.git') === 'D:\\code\\numa', '')
  check('不是 .git 结尾返回 null（不瞎猜）', repoRootFromCommonGitDir('D:\\code\\numa\\.git\\modules\\x') === null, '')
  const gitFile = 'gitdir: D:/code/numa/.git/worktrees/numa\n'
  check(
    'linked worktree 的 .git 文件反推出主仓库',
    sourceRepoFromGitFile('D:\\home\\worktrees\\ab12\\numa', gitFile) === 'D:/code/numa',
    String(sourceRepoFromGitFile('D:\\home\\worktrees\\ab12\\numa', gitFile)),
  )
  const relativeGitFile = 'gitdir: ../.git/worktrees/numa\n'
  check(
    '相对 gitdir 按工作树根解析',
    sourceRepoFromGitFile('D:\\code\\numa', relativeGitFile) === 'D:\\code',
    String(sourceRepoFromGitFile('D:\\code\\numa', relativeGitFile)),
  )
  check('不是 gitdir 行返回 null', sourceRepoFromGitFile('D:\\w', 'hello') === null, '')
  check(
    'submodule 的 .git 文件（modules 而非 worktrees）不算',
    sourceRepoFromGitFile('D:\\w', 'gitdir: ../.git/modules/sub\n') === null,
    '',
  )
}

console.log(`\n工作树纯逻辑：${String(passed)}/${String(passed + failures)} 通过`)
process.exit(failures === 0 ? 0 : 1)
