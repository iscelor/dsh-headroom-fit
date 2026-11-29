# dsh-headroom-fit

> 为 **DeepSeek Harness (dsh)** 按每条路由的真实模型能力推导压缩余量（`headroomTokens`），
> 派生一个带 `modelPolicies` 的预设，并在**设置页**展示每条路由实际生效的阈值。

`@deepseek-ai/dsh-compaction-basic` 的默认余量是写死的 **65536**，而压缩触发阈值是：

```
阈值 = floor(min(窗口 × thresholdRatio, 窗口 − 输出预留 − 余量))
```

窗口大到一定程度时，比例项永远更小，65536 完全无害；窗口小到一定程度时，
容量项反过来成为天花板，默认值会吃掉一大块可用上下文。而这个字段嵌在预设组合的
第三层里，profile 补丁的语义是「整份替换 config」——**改一个数字要重述整块预设**。

本插件不改普适的 profile 补丁，而是在运行时**克隆**预设组合、只往 `compaction-basic`
里补一条按 `provider`/`model` 精确匹配的 `modelPolicies`，注册成 `<id>+` 的新预设。
原预设一个字不动，卸载即恢复。

## 它不是什么

- **不是**工具输出压缩（那是 [giter00/dsh-headroom-fit](https://github.com/giter00/dsh-headroom-fit) 做的事）。
  本项目只调**压缩触发阈值**这一个参数。
- 不修改安装目录、不 patch 宿主、不写你的默认预设。

## 它读什么（没有任何写死的模型数值）

| 值 | 来源 |
|---|---|
| 有哪些 provider | `ctx.llm.listProviders()` |
| 每个 provider 有哪些模型 | `ctx.llm.listModels(provider)` |
| 上下文窗口 `W` | `ctx.llm.resolveModelInfo().context.contextWindow` |
| 输出预留 `O` | `resolveModelInfo().defaultMaxTokens ?? 0`，与 DSH 压缩逻辑同源 |
| `thresholdRatio` | 预设里现存 `compaction-basic` 的配置，读不到才用 `0.8` |
| 默认余量 | 同上配置里的 `headroomTokens`，读不到才用 `65536` |

所以改了模型配置或预设参数，重算出来的值会跟着变。插件监听 `llm/adapters-updated`
与 `loader/volatile-update`，多数情况不用重启。

## 它做什么判断

只对**默认值已经开始压缩阈值**的路由动手，判据就是公式本身：

```
W − O − 65536 < W × ratio
```

成立时容量项成了天花板，才注入推导值：

```
B* = round(W × (1 − ratio)) − O      （下限 0，且保证 W − O − B* > 0）
```

不成立时保持 DSH 默认，不制造无谓差异。面板「判据」列会写出这次比较的过程。

推导值会与 `maxTokens` **一起显式写入**：DSH 在只给 `headroomTokens` 时会让
`maxTokens` 也变成同一个值，那会顺带把摘要输出上限压小——属于隐式副作用，不要。

## 面板

设置页 → **压缩余量**，七列：

| 模型 | 上下文（来源） | maxtoken（来源） | headroom（来源） | 触发阈值 | 状态 | 判据 |
|---|---|---|---|---|---|---|
| qwen3.8-flash-next<br>`strata/local` | 131,072<br>适配器 | 16,384<br>适配器 | 9,830<br>推导 | 104,857<br>80.0% | 注入 | 容量项 49152 < 比例项 104857；默认 65536 会损失 55705 token，改用推导值 9830 |
| DeepSeek-V4.1-Flash<br>`workbuddy/deepseek-v4.1-flash` | 1,000,000<br>适配器 | 0<br>未配置 | 65,536<br>DSH 默认 | 800,000<br>80.0% | 默认（不改） | 容量项 934464 ≥ 比例项 800000；默认 65536 无影响，保持不动 |

每格下方的小字是**来源标记**：适配器 / 未配置 / 推导 / DSH 默认。

## 安装

本插件零第三方依赖，复制目录即可：

```powershell
# 1. 放进 profile 的 node_modules
Copy-Item -Recurse . "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-headroom-fit"

# 2. 在 profile 的 package.json 里，把 dsh-headroom-fit 加入 dsh.profile.bundles
#    （本仓库自带 cordis.patch.yml，会插入 headroom-fit 行）
```

3. 重启 DSH，设置页出现「压缩余量」分区。

或用 `plugin_manager` 以本地 bundle 安装（需要能解析到本目录）。

## 用法

- 面板只读展示，不改任何配置，也不写你的 `selectedDefault`。
- 想用某条路由的推导值：在模型选择器里选 `standard+`（或对应 `<预设>+`）。
  默认预设保持不变。
- 想恢复原样：选回 `standard`，或在插件列表里禁用本插件。

## 已知边界

- **已开会话不跟随。** DSH 的语义是已有 Agent 保留其启动时的预设版本，
  改了参数要开新会话才生效。
- 派生预设 id 固定为 `<源预设>+`，内容随每次同步重建（先注册新的再注销旧的）。
  同步是串行的：同一时刻只跑一个，期间到来的请求合并成一次补跑。
- 某些适配器不声明 `defaultMaxTokens`（例如 `dsh-connect-workbuddy`），
  此时输出预留显示「未配置」并取 0——这是与 DSH 一致的诚实结果，不是缺失猜算。
- `listModels` 在冷启动瞬间可能返回空（目录还没填充），此时该 provider 显示
  「模型清单读取失败」，下一次 `llm/adapters-updated` 会自动补上。

## 与其他压缩插件共存

`dsh-live-compact` 之类会接管压缩后端的插件，会在预设加载时把
`@deepseek-ai/dsh-compaction-basic` **就地换成自己的引擎**。本插件因此按**结构**
定位后端行（`isolate.compaction: true` 的 `cordis:group` 里的第一个插件行），
而不是只认 stock 包名；包名匹配只用于在同组多候选里优先挑 stock。

实测两者叠用的结果：`dsh-live-compact` 用浅合并写回引擎配置，
`modelPolicies` 作为未知字段被原样保留，而 DSH 的精确路由匹配优先级高于它补的
全局 `headroomTokens`，所以本地那条路由仍然拿到推导值。**不会互相覆盖。**

## 自检

```powershell
node --test
```

两套共 27 项：

- `test/plan.test.js`（17 项）：阈值公式与手算逐例对齐、推导值边界（负值归零、
  窗口过小）、判据在分界点两侧的翻转、「默认 65536 是否已生效」的边界用例。
- `test/integration.test.js`（10 项）：结构匹配（stock / live-compact / 任意第三方
  后端名）、并发同步不撞 Duplicate、连续触发收敛、禁用后注销、缺少压缩组时的
  明确报错，以及两条防回归断言（不再声明 `ui-slots`、不再有假开关）。

## 许可

MIT
