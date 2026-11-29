# dsh-headroom-fit 交接文档

> 本文记录旧实现的排查过程。当前实现、安装方式和实测结果见 [README](README.md)。


> 给 codex：这个插件解决什么问题、已经做到哪、还差什么、踩过哪些坑。

## 一、项目是什么

**仓库**：https://github.com/iscelor/dsh-headroom-fit
**当前版本**：0.4.0
**最新提交**：`73e883a`
**已安装位置**：`C:\Users\FDD\.dsh\profiles\desktop\node_modules\dsh-headroom-fit`

一个 DeepSeek Harness（DSH）插件。解决的问题：

DSH 压缩的触发阈值公式是

```
阈值 = min(窗口 × thresholdRatio, 窗口 − 输出预留 − headroomTokens)
```

`headroomTokens` 默认写死 **65536**。对 1M 上下文的大模型没影响（比例项更小），
但对 131072 的小模型（本地部署）会让容量项成为天花板：

```
min(131072 × 0.8, 131072 − 16384 − 65536) = min(104857, 49152) = 49152
```

**一半窗口用不上。** 插件的目标：按每条路由的真实窗口重算这个值，让阈值回到 80%。

```
headroomTokens = round(窗口 × (1 − ratio)) − 输出预留
131072 窗口 + 16384 输出 → 9830，阈值 104857（80.0%）
```

## 二、设计决策（已定，不要推翻）

| 决策 | 理由 |
|---|---|
| **逐模型勾选框**，默认本地勾、云端不勾 | 用户明确要求「云端本地交给用户选」 |
| **不生成新预设**，改现有预设 | 用户明确要求「不要生成新预设，直接 patch 现有预设」 |
| **勾选持久化**到 `<profile>/dsh-headroom-fit.selection.json` | 重启后要保留 |
| 策略缓存到 `<profile>/dsh-headroom-fit.policies.json` | 冷启动时预设会在算完前构造，需同步读回 |
| `maxTokens` 按**每条路由自己的输出预留**写 | 统一写大会生成超长摘要，导致压缩失败 |
| 拿不到 provider 地址 → 按**云端**处理（不勾） | 账号型适配器（workbuddy）不暴露 baseURL 但确是云端 |
| 清单读取失败**不清空**勾选 | 「读不到」≠「模型消失」 |
| 界面**不要**「说明」列 | 用户明确要求删除 |

## 三、当前代码结构

```
dsh-headroom-fit/
├── package.json          54 行   元数据，dsh.bundle.patch + dsh.client
├── cordis.patch.yml       8 行   bundle 补丁，插入 headroom-fit 行
├── README.md             46 行
├── LICENSE
└── lib/
    ├── plan.js           91 行   纯计算：阈值/推导/本地判定
    ├── index.js         354 行   服务端：扫描/勾选/应用到预设
    └── client.js        120 行   设置页面板（React，无构建）
└── test/
    ├── plan.test.js      82 行   10 项：公式与边界
    └── integration.test.js 211 行  13 项：端到端
```

合计约 700 行（含测试）。**不要引入第三方依赖**，当前零依赖。

## 四、核心机制

### 4.1 数据流

```
apply(ctx)
  ├─ 同步读 policies.json → rt.policies（第一秒就有值）
  ├─ 异步 sync():
  │    ├─ 从 loader 读预设声明 + 从预设读 ratio/默认余量
  │    ├─ 问 llm 要每条路由的真实窗口和输出预留
  │    ├─ 按勾选状态算 planRoute()
  │    ├─ 写 policies.json
  │    ├─ reapply()            ← 注销+重注册 registry 里的预设
  │    └─ patchDeclarations()  ← 原地改 loader 里的 options.config.plugins
  └─ 监听 llm/adapters-updated / loader/volatile-update / settings/document-updated
```

### 4.2 两个「应用」通道（都必须有）

| 通道 | 函数 | 覆盖谁 |
|---|---|---|
| registry 重注册 | `reapply()` | 已在 registry 的预设（standard/ptc/minimal/cordis） |
| 原地改 loader 声明 | `patchDeclarations()` | **之后**从 loader 克隆的预设（inject-companion 等） |

**顺序**：先 `reapply()` 再 `patchDeclarations()`。反了会导致 sig 判重失效。

### 4.3 HTTP 接口

`/dsh-headroom-fit/report`

- `GET` → 触发 resync 后返回完整报告（模型列表/勾选/策略）
- `POST {key, selected}` 或 `{selection:{...}}` → 写勾选并立即重算
- 都要过 `connection.admit()` 鉴权，拒绝返回 403，admit 抛错返回 500

## 五、已修复的历史 bug（别再踩）

| # | bug | 教训 |
|---|---|---|
| 1 | `internal/config` 钩子拿到的 config 是 `undefined` | 实测 calls=349 全 undefined。DSH 内置监听器在上游断链时把 undefined 往下传。**这条路径走不通，已放弃** |
| 2 | 启动竞态：预设在我算完前就构造了 | 策略落盘，apply 时同步读回 |
| 3 | `isLocalEndpoint` 把 `fdic.gov`、`10.example.com` 判成本地 | 先解析成 IP 字面量再判网段，域名只看后缀 |
| 4 | 空地址返回 true → 账号型云端被默认勾选 | 改成返回 false |
| 5 | 输出预留 ≥ 窗口时返回负数阈值 | 单独标 `invalid` |
| 6 | 多预设共享同一 modelPolicies 数组引用 | 逐条拷贝 |
| 7 | 兜底 `maxTokens` 统一用 65536 | 按每条路由自己的输出预留写 |
| 8 | 并发 sync 撞 `Duplicate agent preset` | 串行化 + sig 判重 |
| 9 | 清单读取失败清空勾选 | 区分「读不到」和「消失」 |
| 10 | `inject` 没声明 `agentPresets` 就访问它 | 运行时直接报错 `cannot get property "agentPresets" without inject` |
| 11 | 面板「说明」列 | 用户要求删掉 |

## 六、⚠️ 核心未解问题

**插件的计算全部正确，但改动是否真正影响压缩，尚未验证成功。**

### 最新观测（关键）

用户会话 `0849977d-c209-4e03-af72-dd66ed1bf491`：

```
会话 preset       = standard
实际选中 preset   = inject-companion     ← 关键
压缩触发于        = 52,089（阈值仍是 49,152，说明改写没生效）
```

### 已排除的怀疑

- ✅ 计算逻辑（面板显示 9830/104857，与手算一致）
- ✅ `schemastery` 不剥字段（实测 `z.array(z.any())` 原样保留 `modelPolicies`）
- ✅ hook 注册代码正确（`{global:true}`）
- ✅ 改 loader 原始声明后，`dsh-inject` 克隆能读到（已验证 `patchDeclarations` 生效）

### 下一步要查的（按优先级）

**1. `mountPreset()` 是否持有快照**

`dsh-agent-preset-registry/src/mount.ts:204`

```js
export async function mountPreset(ctx, id, plugins) {
  const tree = new PresetTree(ctx)
  await tree.root.update(prepareProfileEntries(ctx, plugins as EntryOptions[], ctx.baseUrl))
  ...
}
```

它用 `record.config.plugins` 建树。如果 `activate()` 在 `register()` 时就跑了，
而我之后才改 `record.config.plugins`，那棵树可能还是旧的。

**要验证**：在 `reapply()` 之后，检查 `registry` 里那个 definition 的
`record.generation.mount.tree` 的行是否含 `modelPolicies`。

**2. 确认改动真的走到了 runtime**

`registry.compositionInventory()` 会返回每个 preset 的 `rows`（mounted 后的行）。
可以调它看 `compaction-basic` 那行的 config 里有没有 `modelPolicies`。

**3. 如果上述都失败：考虑放弃改写，改用 DSH 原生的 `modelPolicies` 配置**

即改回最初的 profile patch 方案（`# >>> local-headroom` 块），
虽然要重述预设，但**那是官方支持的路径，一定生效**。

代价：预设升级后要重跑脚本；`inject-companion` 因为是运行时克隆，仍然拿不到
（除非 `dsh-inject` 从 loader 读时能读到 patch 后的声明——这个需要再验证）。

**4. 备选：在 `apply()` 里主动触发一次预设重建**

如果能拿到 `agentPresets.select()` 或 `recompose()`，让当前会话重新挂载预设，
可能会用上新配置。但会影响已开会话，需谨慎。

## 七、验证方法（怎么判断成功）

**唯一可靠的判据：看真实会话的压缩触发点。**

```bash
# 会话日志位置
C:\Users\FDD\.dsh\sessions\<workspace>-/session-<id>/session.v4.jsonl.zstd

# 是 zstd 多帧压缩，需按 magic 0x28B52FFD 切帧逐个解压
# 事件流里找 compaction/start，看它前一条 assistant/message 的 data.usage.totalTokens
```

判定：

- 触发于 **~50,000** → 失败（阈值 49152）
- 触发于 **~104,000** → 成功（阈值 104857）

**辅助判据**：`<profile>/dsh-headroom-fit.json` 里的 `ok`、`policies`、`rows`。
但注意——**这份文件只证明「算得对」，不证明「改得生效」**。这一点被误导过多次。

## 八、Todo

### 必须做（阻塞发布）
- [ ] **解决第 6 节的未解问题**：让改写真正影响压缩阈值
- [ ] 重启 DSH 后用真实会话验证：压缩是否推迟到 ~104,000
- [ ] 把验证结果写进 README（成功或失败的结论）

### 应该做
- [ ] `reapply()` 目前每次 sync 都遍历所有预设；若预设多会很慢，可加缓存
- [ ] 面板显示 `inject-companion` 这类运行时预设的状态（现在完全不显示）
- [ ] 错误信息上屏：`rt.panel.error` 目前只在面板顶部显示，用户容易漏
- [ ] `README.md` 里的「问题是什么」章节可以加一张前后对比表

### 可做（不阻塞）
- [ ] `cordis.patch.yml` 里 `derivedSuffix` 已无用，可删
- [ ] `package.json` 版本升到 0.5.0（当前 0.4.0）
- [ ] 加 CI（GitHub Actions 跑 `node --test`）

## 九、环境信息

```
DSH 版本        0.2.2-rc.5
profile         C:\Users\FDD\.dsh\profiles\desktop
安装目录        D:\Programs\DeepSeek Harness\resources\app.asar\dsh
Node            Electron 内置（ELECTRON_RUN_AS_NODE=1 可用）
本地模型        strata/local = qwen3.8-flash-next，窗口 131072，输出 16384
启动器          http://127.0.0.1:8080/v1
```

**跑测试**：

```powershell
# 用 Electron 的 node
$env:ELECTRON_RUN_AS_NODE=1
& "D:\Programs\DeepSeek Harness\DeepSeek Harness.exe" --test
# 工作目录设为仓库根
```

**部署**：改完 `lib/` 后复制到安装副本：

```powershell
Copy-Item lib\*.js "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-headroom-fit\lib\" -Force
```

然后重启 DSH。

## 十、重要提醒

1. **不要用 PowerShell 的 `-replace` 处理含中文的文件**——会写坏编码，
   还会把 `\n` 当成字面量写进 JSON（把 package.json 写成非法 JSON 过）。
   用 write/edit 工具。

2. **测试里的 `loader.entries()` 必须返回稳定对象**（真实 loader 的
   `Entry.options` 是稳定引用），否则原地改声明会被下次调用覆盖。

3. **判断生效与否只看真实会话的压缩触发点**，不要相信诊断文件里的
   `policies`/`threshold`——那只证明计算对。

4. **`inject-companion` 是 dsh-inject 动态注册的**，不在 loader 声明里，
   也不在我的 `applied` 列表里。处理它必须靠 `patchDeclarations`。
