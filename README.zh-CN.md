# dsh-auto-archive-echo

> 按闲置时间自动归档 DeepSeek Harness 会话。默认三天没动静就收起来，绝不删除、绝不掐断正在跑的对话。
>
> [English](./README.md) · [更新日志](./CHANGELOG.md) · [配置](#配置)

---

## 为什么需要它

DeepSeek Harness 只提供**手动**归档：把鼠标移到侧边栏某个会话上，点归档按钮，确认。想做第二次，就再点一遍。

会话一多这件事就变成体力活。本机实测：`~/.dsh/sessions` 下 **1325 个会话、429.8 MB**，其中 **1200 个（91%）已经 72 小时以上没有任何活动**——全部靠在侧边栏里一个个点，没人会去点。

`dsh-auto-archive-echo` 把这件事交给插件：定期扫一遍，把闲置够久的会话归档掉，把你还想留着的一律放过。

```console
$ dsh-auto-archive-echo --idle-hours 72
session storage : C:\Users\me\.dsh\sessions
artifacts       : 1325 (429.8 MB on disk)
idle over 72h   : 1200 (91%)

oldest 6 idle sessions:

  idle(h)  size      workspace                   session
  -------  --------  --------------------------  --------
  930      34.1 KB   C-Users-me-Documents-d...   8686da47
  930      150.0 KB  C-Users-me-Documents-d...   5248205e
  930      469.3 KB  D-workspace-C               45b97372
```

## 它做什么，不做什么

| | |
|---|---|
| ✅ 归档闲置会话 | 调用官方 `WorkspaceRegistry.archiveSession()`，和手动点按钮是同一条链路 |
| ✅ 不删任何东西 | 会话文件、事件日志、用量记录原样保留；归档只把它们移出默认视图并拒绝新的模型步骤 |
| ✅ 不打断正在运行的任务 | 宿主报告会话有活动时，这一轮直接跳过它 |
| ✅ 不动置顶会话 | 置顶意味着"我还要用"，默认豁免 |
| ✅ 不动子代理会话 | `origin: 'subagent'` 的委派会话默认不碰，避免拆散一个多代理任务 |
| ✅ 可先观察再启用 | `dryRun: true` 只写日志，一个都不归档 |
| ❌ 不归档活跃期内的新会话 | `minSessionAgeHours` 给刚创建的会话一个保护窗 |
| ❌ 不会反复折磨同一个会话 | 归档过的会话有冷却期，你重新打开后不会被下一轮立刻再收起来 |

## 安装

### 从插件市场

在 DSH 的插件市场里搜索 `dsh-auto-archive-echo`，点安装，重启。

### 从 npm

```bash
dsh plugin add dsh-auto-archive-echo              # 默认 profile
dsh plugin --profile desktop add dsh-auto-archive-echo
```

### 本地开发

```bash
git clone <你的仓库地址> dsh-auto-archive-echo
dsh plugin add link:"$PWD/dsh-auto-archive-echo"
```

包内自带 `cordis.patch.yml`（通过 `package.json` 的 `dsh.bundle.patch` 声明），安装即挂载，不需要手工编辑 profile 的 patch 文件。改完配置或代码后需要重启 DSH 才生效。

## 配置

两种改法，二选一。

### 图形界面（推荐）

插件自带了配置页，有两个入口，随便点一个：

> 设置 → **自动归档**
>
> 插件市场 → 已安装 → `dsh-auto-archive-echo` 卡片 → **配置**

12 个参数都有中英双语说明、范围约束和开关控件。

页面顶部的四个按钮：

| 按钮 | 作用 |
|---|---|
| **保存** | 把本页的改动一次性写入配置补丁。改动先留在页面上，点到保存才落盘，所以半途的数字不会污染配置 |
| **撤销** | 丢弃未保存的改动，回到当前生效值 |
| **立即扫描一次** | 不等周期、马上跑一轮**预览**（强制 dry-run），结果显示在页面下方，同时写进日志 |
| **立即归档** | 马上跑一轮**真归档**（强制关掉 dry-run），带二次确认。适合「平时保持仅预览，偶尔手动清一次」 |

归档成功后还会多出一个 **撤销上一次归档（N）** 按钮，只在上一轮真的归档过东西时出现。点它会把那一轮收起来的会话全部恢复回列表，并顺手清掉它们的冷却记录——不然恢复出来的会话在 48 小时内没法再被归档，等于撤销半途而废。走的是 `POST /auto-archive-echo/api/undo`。

数字输入框的允许范围**来自宿主下发的 schema**，不是页面自己写死的：越界时不改写你已经输入的内容，而是当场标红并告诉你区间（比如「不能大于 86400（允许范围 90–86400）」），保存按钮也不会把非法值送上去。

12 个字段按 **基础 / 安全 / 高级** 三组折叠展示：日常要动的（闲置阈值、仅预览、总开关）在第一组，防止误伤的（新会话保护、冷却、上限、豁免策略、排除目录）在第二组，调周期和启动延迟的第三组。

任何一轮跑完，页面还会列出**具体是哪些会话**（闲置小时数 / 工作目录 / 会话 id 前 8 位，按闲置时间从长到短，最多 20 条）。只给一个数字的话，你没法判断阈值是调对了还是调错了。

写入的位置就是下面那个 `cordis.patch.yml`，所以两种方式永远指向同一份真值。保存后无需重启，下一轮扫描即用新值。

配置页通过 DSH 的 `configForms` 客户端服务读写，字段校验由宿主按插件声明的 schema 完成；插件只负责画控件，不自己维护一份配置副本。手动扫描走宿主侧注册的 `POST /auto-archive-echo/api/run`（带浏览器来源围栏），因为浏览器端拿不到 `workspaceRegistry`。

### 手写配置文件

所有键都可选，写在 profile 的 `cordis.patch.yml` 里覆盖默认值：

```yaml
- id: dsh-auto-archive-echo
  name: dsh-auto-archive-echo
  config:
    idleHours: 72
    dryRun: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。设为 `false` 时插件加载但不排任何扫描。 |
| `idleHours` | `72` | 会话闲置超过多少小时才归档。支持小数（`0.5` = 半小时）。 |
| `checkIntervalMinutes` | `30` | 扫描周期（分钟）。 |
| `startupDelaySeconds` | `90` | 启动后等多久跑第一轮，避免和 DSH 自身的启动 IO 抢带宽。 |
| `minSessionAgeHours` | `24` | 会话创建后至少存活多久才可能被归档。把它设得比 `idleHours` 大，就是给新会话一个保护窗。 |
| `rearchiveCooldownHours` | `48` | 同一个会话被自动归档后，多少小时内不再自动归档它。**你重新打开一个旧会话时靠这个键避免它下一轮又被收起来。** |
| `skipPinned` | `true` | 跳过置顶会话。 |
| `skipSubagentSessions` | `true` | 跳过 `origin: 'subagent'` 的委派会话。 |
| `dryRun` | `false` | 只记录"本来会归档哪些"，不实际归档。建议第一次开着跑一轮。 |
| `maxArchivesPerRun` | `100` | 单轮最多归档多少个，防止第一次启用时一口气归档上千个。`0` 表示**不设上限**（你确定要一次清空时才这么用）。 |
| `excludeCwds` | `[]` | 工作目录前缀黑名单，按路径分段匹配：`D:/work` 不会误伤 `D:/workshop`。 |
| `logEachArchive` | `false` | 每个归档都单独打一行日志，否则只打一条汇总。 |

配置写错不会被静默忽略：未知键、类型不对、超出取值范围都会在**插件加载时**直接抛错，附上允许的键名和范围。

## 工作原理

**怎么判断"闲置"。** DSH 的会话头（`SessionHeader`）只有 `createdAt`，没有 `updatedAt`。所以插件用 `ctx.sessionPersistence.list()` 枚举磁盘上的全部会话，然后对每个会话产物的绝对路径（`snapshot.location.path`）读 `mtime`——会话每追加一个事件都会写这个文件，因此文件 mtime 就是最后活动时间。读不到文件时才退回用 `createdAt`。

**怎么归档。** 走 `ctx.workspaceRegistry.archiveSession(id)`，不传 `stopActivity`。这意味着宿主会先通过 `workspace/session-activity` 事件询问"这个会话还有没有东西在跑"；有就抛 `WorkspaceActiveSessionError`，插件捕获后把它记进 `active` 跳过——**绝不用 `stopActivity: true` 强行掐断**。

**归档之后。** 归档是 registry 里的一个全局集合，只影响可见性和准入（被归档的会话会命中 `ArchivedSessionGate`，不再接受新的模型步骤）。会话文件仍在磁盘上，随时可以在界面上取消归档。

**状态放在哪。** 冷却表写在 `$DSH_HOME/storages/auto-archive-echo/state.json`（默认 `~/.dsh/storages/auto-archive-echo/state.json`），原子写入（临时文件 + rename）。这个文件丢了不影响功能，只会让冷却期失效。

## 日志

每条日志都带 `[auto-archive-echo]` 前缀，写进宿主日志文件（desktop profile 一般是 `$DSH_HOME/logs/desktop-next.log`）。一轮扫描只落一行摘要：

```
[info] [auto-archive-echo] armed: idleHours=10, interval=30m, minAge=24h, cooldown=48h, DRY RUN
[info] [auto-archive-echo] manual scan requested from the settings page
[info] [auto-archive-echo] scan (manual): 1325 sessions, would archive 20/1200 | cfg idle>=10h, keep>=24h, every 30m, cooldown 48h, max 20, dry-run=on | skipped: alreadyArchived=42, notIdle=1032, tooYoung=31
```

三个字段是排障的关键：

| 位置 | 回答什么问题 |
|---|---|
| `scan (manual)` / `scan (schedule)` / `scan (event)` | 这一轮是谁触发的——点按钮、定时器，还是 `ctx.emit('auto-archive-echo/run')` |
| `cfg idle>=10h, dry-run=on …` | **当前真正生效的**阈值。界面上保存后，这里立刻变，用来确认保存有没有落下去 |
| `skipped: notIdle=1032 …` | 每个会话被跳过的具体原因，而不是只有"跳过了" |

保存配置也会留痕——插件每轮读一次配置，一旦签名变化就打一条：

```
[info] [auto-archive-echo] configuration changed: idle>=72h, keep>=24h, ... -> idle>=10h, keep>=24h, ...
```

其余日志按严重程度分级：

- `info`：启动、配置变更、扫描摘要、手动请求、单条归档（`logEachArchive: true` 时）
- `warn`：归档失败、超时、状态写不进去、跨站请求被拒、手动扫描时宿主服务还没就绪
- `debug`：缺服务时的短暂跳过、冷却表清理条数、405/404 之类的无效请求

日志本身永远不会打断扫描：即使宿主的 logger 抛异常，插件也会吞掉继续跑。

## 命令行预览

包内带一个只读的 CLI，装插件之前先看清会发生什么：

```bash
dsh-auto-archive-echo                       # 默认 72 小时阈值
dsh-auto-archive-echo --idle-hours 24        # 换个阈值试试
dsh-auto-archive-echo --top 20 --json        # 机器可读
dsh-auto-archive-echo --dsh-home /path/.dsh  # 指定 DSH 目录
```

CLI 只读文件元数据，不解析会话内容，不修改、不移动、不删除任何文件。它看不到置顶状态和归档集合，所以真实归档数通常比它报的少一点。

## 常见问题

**归档等于删除吗？**
不是。文件全在，任何归档都能在界面上取消归档。

**会不会把我正在用的会话收起来？**
不会。有活动在跑的会话会被宿主拒绝归档；闲置不到 `idleHours` 的不会被选中；刚创建的有 `minSessionAgeHours` 保护。

**我重新打开了一个旧会话，它会被立刻再归档吗？**
不会。归档过的会话受 `rearchiveCooldownHours` 保护（默认 48 小时）。

**第一次启用怎么最稳？**
先把 `dryRun` 设成 `true` 跑一轮，看日志里"would archive"的数量和 id 是否合理，再关掉 `dryRun`。同时把 `maxArchivesPerRun` 留在 100 以下。

**日志在哪里？**
走 DSH 的 host 日志，前缀是 `[auto-archive-echo]`，每轮一条汇总：

```
[auto-archive-echo] scan: 1325 sessions, archived 100/1200 | skipped: notIdle=125, pinned=3
```

**怎么立刻触发一次？**
别的插件或控制台里 `ctx.emit('auto-archive-echo/run')` 即可。

## 兼容性

- DSH `>=0.2.0-rc.1 <0.4.0-0`
- Node `>=20`
- 平台：Windows / macOS / Linux

插件是纯 cordis 函数式插件（`name` + `apply`），**不 import cordis 或任何 `@deepseek-ai/*` 包**，只通过宿主注入的 `ctx` 访问服务。因此不会在进程里加载第二份运行时实例，也不会因 DSH 内部路径调整而失联。

## 开发

```bash
npm test        # 52 个用例，纯 node:test，无外部依赖
```

目录：

```
lib/config.js   配置默认值、键白名单与校验
lib/scan.js     纯函数的候选筛选策略（可单测，无 IO）
lib/state.js    冷却表持久化（原子写）
lib/index.js    cordis 插件：定时器、扫描、归档
lib/cli.js      只读预览 CLI
```

## 许可

[MIT](./LICENSE)
