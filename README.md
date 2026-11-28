# dsh-layout-governor

**一句话**：让工作区始终保持一张能读懂的地图——每个顶层条目都在册，每份文件都有一个家，Agent 的写入落在图上指着的位置。

插件就是一份「家具清单」加一道门：

- `layout.policy.yml` 是清单：哪些顶层目录合法、什么算备份、哪些路径受保护。
- 门在写入落地之前判定：新顶层条目先登记，再落地。

职责范围很窄：目录与文件的归属。代码与符号查询由 `codegraph` 承担，版本历史由 git 承担。

## 它做九件事

| 规则 | 问什么 | 默认严重度 |
| --- | --- | --- |
| `top-level` | 根上的名字在册吗？ | fail |
| `backups` | 备份都在 `_archive/YYYYMMDD_<来源>/` 吗？ | fail |
| `duplicates` | 有没有两份一模一样的大文件？ | fail |
| `families` | 同一个目录里同一类产物超预算了吗？ | warn |
| `large-files` | 超过 1 GiB 的文件登记过用途和归属吗？ | fail |
| `docs` | README 说的和盘上一致吗？ | fail |
| `empty-dirs` | 有多少目录是空壳？ | warn |
| `name-collisions` | 同一个名字住在几个地方？ | warn |
| `protected` | 受保护的模式还匹配得到东西吗（为零就是警报）？ | warn |

三个入口：

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| 写入前判定 | `tools/pre-execute`、`fs/write-intent`、`fs/edit-intent` | 新顶层条目按清单放行；已存在的目录照常可写 |
| 盘点现状 | `layout_audit` 工具、`POST /api/layout-governor/report`、CLI | 只读：走一遍树，给出 fail / warn 与每条规则的覆盖账目 |
| 面板数据 | `report`（`mode: status` 默认 ~0.5 s／`full` 全量约 3 min）、`POST /api/layout-governor/progress`（只读当前扫描进度，不启动扫描） | 面板打开只要 status；全量由「全量扫描」按钮显式触发，并用进度条显示 entries/bytes/速率/当前规则 |
| 给出修法 | `--fix-plan` | `review` / `edit-doc` / `delete` / `move-to-archive` / `register`，按 risk 分档，高风险一律转人工 |

## 清单长这样

```yaml
guard:
  enabled: true          # 门口这道闸；关掉它只影响写入判定，不影响审计

rules:
  top-level:
    allow: [writings, mining, video, game, _projects, _tools, _context]
    archiveUnknown: false   # 未登记目录默认只出 review，不自动搬走

classification:
  regenerable: ["**/.venv/**", "**/node_modules/**"]
  protected: ["writings/writer/**", "**/.codegraph*/**"]

autofix:
  enabled: false         # 先跑 --fix-plan 看过，再打开
```

## 四条硬线

1. **只读**：审计在受审的树上零写入；`.gitignore` 不参与"存不存在"的判断。
2. **可回滚**：移动带 `undo.sh`，重名先占位，已有目标一律跳过并回报。
3. **按会话**：工作区从发起调用的会话解析，多工作区同时成立。
4. **看得到的部分才发言**：扫描被截断时，用「缺席」当警报的规则（`protected`、`large-files` 的 stale 分支）不开口。

## 快速开始

```bash
# 看现状（只读）
node bin/layout-governor.mjs --root /mnt/e/Scylla_Kairos --format text

# 看修法（只打印，不执行；APPLY=1 才落地）
node bin/layout-governor.mjs --root /mnt/e/Scylla_Kairos --fix-plan

# 门禁：任何非 pass 都退出 1
node bin/layout-governor.mjs --root /mnt/e/Scylla_Kairos --check
```

## 装进 DSH

**不要 `link:` 到工作区里的路径。** 工作区搬一次家，软链就死一次，插件随之消失。
装一份实体副本：

```bash
npm pack                       # 产出 dsh-layout-governor-<version>.tgz
dsh plugin --profile web install ./dsh-layout-governor-<version>.tgz
```

`package.json` 的 `files` 必须同时包含 `lib/host/**` 与 `lib/engine/**`：`main`
指向的 `lib/index.js` 两个目录都 import，漏一个就得到一个能装、不能加载的包。

改完 policy 不用重启：守卫沿着根向上找 `layout.policy.yml`，每次调用按
`mtime + size` 判断变没变，变了就重解析。审计的缓存键里也带着这个签名，
所以「改了 policy，下一次调用立刻生效」在门与报告两侧都成立。

## 位置

这个插件在 `E:\projects\layout-governor`（`/mnt/e/projects/layout-governor`），
不在工作区仓库里。工作区根上的 `layout.policy.yml` / `layout.registry.yml`
是指向它的相对软链——审计读的是同一份清单。

## 相邻职责

代码与符号查询：`codegraph serve --mcp`。版本历史：git。本插件管「目录语义」。

## 文档

- [`docs/policy.md`](docs/policy.md) — 清单字段逐项说明，含九条规则的默认值
- [`docs/quality.md`](docs/quality.md) — 自审记录、被接手的评审（Round 9）与实测数据
