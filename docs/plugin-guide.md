# dsh-cortex-agency · 插件介绍

> `dsh-cortex` 的伴生层：驱力、空闲沉思、元认知目标。
> 当前版本 **0.2.5**，MIT。

它不是意识，也不假装是。它是一台很小的、可审计的调度器：决定「什么时候值得花一点 token，让角色独自想一想」，以及想出来的东西放在哪里。

---

## 1. 可移植性：路径与依赖

| 项 | 说明 |
|---|---|
| 绝对个人路径 | 源码里没有写死的本机路径 |
| 数据目录 | `DSH_HOME/cortex-agency`（`DSH_HOME` 未设时回退 `~/.dsh/cortex-agency`）；可配 `dataRoot` / `dbFile` |
| 跨平台 | 用 `node:path` + `node:os` 推导 |
| 运行时依赖 | **0 个 npm 运行时依赖**；SQLite 走 `node:sqlite` |
| 环境 | Node ≥ 24；DSH `>=0.2.1-rc.2 <0.5.0`；desktop / web profile 都支持 |

---

## 2. 功能清单

| 能力 | 说明 |
|---|---|
| 四组驱力 | 好奇 / 联结 / 安定 / 表达，按空闲时长累积 |
| 空闲沉思 | 空闲超过 `idleMinutes` 后进入内在循环；由 cortex 心跳（`cortex.onTick()`）驱动；老宿主没有 tick 钩子时退回自带 `setInterval`（unref，dispose 时清掉） |
| 目标生成 | 越过阈值的驱力生成一条目标，模板生成、不花 token，24 小时过期 |
| 内心独白 | 挑压力最大的驱力：先只读地取几条最近真实记忆当素材（可选），再由 LLM 写 60–120 字独白 |
| 写入分区 | 走 `cortex.write({ scopeId: 'agency', facts: [] })`，`kind: reflection`、`source: agency:inner`；与用户记忆的 `global` 分开，不会变成「用户说过的话」 |
| 冷却与预算 | 每个驱力说过一次间隔翻倍（60 分钟起、上限 `maxGapHours`）；全局硬间隔 `globalGapMinutes`；日上限 `maxThoughtsPerDay`；相似度超限先重写 |
| 外部依赖缺省 | 没有 LLM 时直接跳过，不编造文本 |
| 查询 | 工具 `cortex_agency`（`status` / `thoughts` / `step` / `alignment`）；CLI `node bin/agency.mjs status\|thoughts` |
| 数据表 | `drives` / `thoughts` / `goals` / `meta`，与 cortex 的库完全分开，升级或恢复 cortex 不会碰到它 |

---

## 3. 面板

**没有侧栏面板**（本插件不提供 `client.js`）。查看入口：

- 对话里：`cortex_agency` 工具
- 命令行：`node bin/agency.mjs status` / `node bin/agency.mjs thoughts --limit 10`

---

## 4. 配置

在 profile 的 patch 里打开（默认 `enabled: false`）：

```yaml
- id: cortex-agency
  name: 'dsh-cortex-agency'
  config:
    enabled: true
    scope: agency
    idleMinutes: 30
    maxThoughtsPerDay: 12
    minGapMinutes: 60
    globalGapMinutes: 25
    maxTokens: 220
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关；关闭时 `apply` 不写任何东西、不调任何 LLM |
| `dataRoot` | `DSH_HOME/cortex-agency` | agency 数据目录 |
| `dbFile` | `dataRoot/agency.sqlite` | SQLite 文件 |
| `scope` | `agency` | 写入 cortex 的分区 |
| `idleMinutes` | `30` | 空闲多久才进入内在循环 |
| `maxThoughtsPerDay` | `12` | 每天条数上限（token 预算） |
| `minGapMinutes` | `60` | 每个驱力的基础间隔；每说一次翻倍 |
| `maxGapHours` | Schema 默认 `2` | 间隔翻倍后的上限（小时） |
| `globalGapMinutes` | `25` | 任意两条沉思之间的全局硬间隔 |
| `similarityThreshold` | `0.35` | 与最近几条的二gram相似度上限，超了先重写 |
| `maxAttempts` | `1` | 相似度超限后的重写次数 |
| `maxCatchUpMinutes` | `30` | 单次 tick 最多补算多少分钟驱力，防止空档一次灌满 |
| `maxTokens` | `220` | 单条上限 |
| `recallMemory` | `true` | 沉思前是否只读取记忆做素材 |
| `memoryScope` | `global` | 读记忆的 scope（只读） |
| `memoryLimit` | `3` | 每次读几条 |
| `selfName` | 取 cortex 的 `persona.selfName` | 内在声音的自称 |

> 注：`maxGapHours` 的 Schema 默认是 **2**，代码里 engine 的兜底是 6，README 也写 6；经 Schema 配置后实际生效的是 2。

---

## 5. 自检清单（安装后逐项打勾）

- [ ] `dsh plugin --profile <name> add dsh-cortex-agency@latest` 成功，且已装 `dsh-cortex-memory`
- [ ] 安装后重启 DSH，`cortex_agency` 工具出现
- [ ] 默认 `enabled: false` 时不产生写入、不调 LLM
- [ ] 打开 `enabled: true` 后，`cortex_agency action=status` 能看到驱力与预算
- [ ] `DSH_HOME` 设为自定义目录时，库落在 `<DSH_HOME>/cortex-agency/`
- [ ] 无 LLM 时 `action=step` 不编造独白（直接跳过）
- [ ] `node bin/agency.mjs status` 可用

---

## 6. 性能清单

没有公开基准数字；行为受预算硬约束：

- 每天最多 `maxThoughtsPerDay`（默认 12）条独白，每条 `maxTokens` ≤ 220
- 没有 LLM 时不调用；空闲不足 `idleMinutes` 时不运行
- 任何两条沉思之间至少隔 `globalGapMinutes`（默认 25 分钟）
- 与 cortex 共用同一个数据库? **不是** —— 自己的 SQLite，四张表

---

## 7. 能力偏向

**强在：**

- 默认关闭、可审计、独立分区——不会污染用户记忆
- 预算严格（日上限 / 全局间隔 / 单驱力冷却 / 相似度去重）
- 在宿主心跳上跑，不自己起线程；不发送消息，不改提示词

**不主打：**

- 不产生主观体验；「驱力」是一组数字，「沉思」是一段文本
- 没有侧栏面板，没有 UI
- 没有外部模型时保持沉默（这是设计，不是缺陷）

---

## 8. 代码体量

| 范围 | 文件数 | 字节 | 说明 |
|---|---|---|---|
| git 跟踪 | 18 | 188,428（约 184 KB） | 含 `index.js`、`src/`、`bin/`、`test/`、文档 |
| JS/MJS | 10 | 80,035 | ~1,852 行 |

主要文件：`index.js`（host 入口）、`src/`、`bin/agency.mjs`、`test/`。

---

## 9. 配置所需

| | 需要什么 |
|---|---|
| **最小** | `dsh-cortex-memory` + 本插件；`enabled: true`；一个可用的 LLM（cortex 已配置） |
| **数据** | 默认 `DSH_HOME/cortex-agency/agency.sqlite`；可改 `dataRoot` / `dbFile` |
| **环境** | Node ≥ 24 · DSH `>=0.2.1-rc.2 <0.5.0` |

---

## 附：安装

```powershell
dsh plugin --profile desktop add dsh-cortex-agency@latest
```

装完重启 DSH。默认关闭；在 profile 配置里把 `enabled` 打开后才开始工作。
