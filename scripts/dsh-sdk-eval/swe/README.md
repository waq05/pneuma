# 在 SWE-bench 真题上跑 numa

给 numa 一个真实仓库和一段真实 issue，让它改出 patch，然后按 SWE-bench 官方口径判分。

判分不是「看模型说修好了」，是四道关：

1. patch 能落到干净基线上（`git apply --check` 退出码 0）；
2. 官方测试文件还原到基线（**模型自己写的测试一律不算数**）；
3. 打上官方 `test_patch`，跑官方测试命令；
4. `FAIL_TO_PASS` 全过、`PASS_TO_PASS` 一个不掉。

## 跑

```bash
# 1. 抓数据（一次性；要 pyarrow，转成 JSONL 之后全程标准库）
python -m pip install pyarrow
python scripts/dsh-sdk-eval/swe/fetch_dataset.py

# 2. 跑指定的几道题
export DEEPSEEK_API_KEY=...
python scripts/dsh-sdk-eval/swe/harness.py --instances django__django-17029,django__django-16485

# 3. 从一个仓库里随机抽 30 道（种子固定，可复现）
python scripts/dsh-sdk-eval/swe/harness.py \
  --repo django/django --versions 5.0,4.2 --sample 30 --seed 20261125 --jobs 3
```

每题一个目录，产物齐全，出问题能翻：

```
scripts/dsh-sdk-eval/swe/data/runs/<run-id>/
    results.json                机器可读
    summary.md                  人看的表格与通过率
    <instance_id>/
        work/                   numa 在这里干活
        grade/                  判分用的干净副本
        numa.patch              模型产出
        issue.txt               投给模型的题目正文
        baseline-output.log     基线那一跑（证明这题真坏着）
        grade-output.log        判分那一跑
```

`data/` 整个目录不入库（几十 MB 起）。

## 两个刻意的偏离

**一、在宿主上跑，不在官方镜像里跑。** 官方镜像里 Python 版本、依赖版本、系统库都是钉死的；这里用宿主这份。代价写在下面「限制」里。收益是不需要 Docker 就能量。

**二、判据用「失败用例集合」，不用「用例总数」。** 宿主上可能有与题目无关的用例本来就挂（平台差异）。所以先跑一遍基线记下本来就挂的是哪些，判分只看目标用例和回归用例有没有挂；基线里本来就挂的算「平台噪声」，单列出来不算到模型头上。

## 环境为什么准备得这么快

Django 的 `tests/runtests.py` 只要求 `import django` 能找到源码，所以用 `PYTHONPATH=<仓库>` 指回源码，再配一个所有题共用的 venv（只装 `asgiref`/`sqlparse`/`tzdata`），就不必每题 `pip install -e .` 一遍。这一步把每题准备时间从几分钟压到几秒。

仓库没登记 profile 时退回慢路子：每题建 venv 并 `pip install -e .`。要加仓库就在 `harness.py` 的 `PROFILES` 里加一行。

## 限制（都是实测撞出来的，不是猜的）

- **题目的测试代码绑死当年那个 Python。** `pallets/flask` 那题用了 `ast.Str`（Python 3.12 已废弃）和 pytest 7 的 `_pytest.monkeypatch.notset`，在这台机器的 Python 3.12 上 60 个用例全部 ERROR。这类题会停在基线自检，报「环境不支持」而不是判模型失败。要覆盖它们只能上官方镜像。
- **git 协议在这台机器上会被重置**，仓库用 codeload 的 tarball 取；没有真实历史，但判分只看内容，patch 是内容对内容的。
- **tar 在 Windows 上抽不出个别文件**（Django 仓库里是 4 个 docs 主题 png 和一个名字带 `⊗` 的夹具）。程序按 tarball 条目数核对完整性，缺几个不影响判分，但要知道这件事。
- **一题一个 numa 进程，串行或有限并行**。协议没有取消方法，超时只能杀进程。

## 与官方结果的差别

这份东西给的是「在宿主 Windows 上、用这份 Python 依赖组合」的成绩，和 SWE-bench 官方排行榜的数字不可直接比较。同一批题换官方镜像重跑，数字会变。
