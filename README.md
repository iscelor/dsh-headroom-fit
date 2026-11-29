# dsh-headroom-fit

给 **DeepSeek Harness** 用的压缩余量适配插件。

小窗口模型（比如本地跑的）会被 DSH 的默认值白白吃掉一半可用上下文。这个插件按每个模型
的真实窗口重新算这个值，让触发阈值回到应有的位置。

## 问题是什么

DSH 压缩的触发阈值是：

```
阈值 = min(窗口 × 0.8, 窗口 − 输出预留 − 余量)
```

`余量`（`headroomTokens`）默认写死 **65536**。

- 窗口大（如 100 万）→ `窗口 × 0.8` 更小，65536 不起作用，没问题。
- 窗口小（如 131072）→ 容量项变成天花板，阈值被压到 **49152（37.5%）**，一半窗口用不上。

## 插件做什么

只改**本地模型**的余量，云端不碰。

```
余量 = round(窗口 × 0.2) − 输出预留      （下限 0）
```

131072 窗口 + 16384 输出 → 余量 **9830**，阈值 **104857（80.0%）**。

云端为什么不管：窗口大到默认值本来就不影响，改它没有意义。判断依据是 provider 的
`baseURL`——回环、私网、`.local` 算本地。

## 怎么生效

**不生成新预设。** 在预设加载时直接改写压缩配置，你照常用原来的预设（`standard`、
`ptc`、`minimal`、`cordis` 都会被覆盖），不需要记任何新名字。

## 面板

设置 → **压缩余量**，显示每条路由的窗口、输出预留、余量、阈值和判定理由。

每格下方标注来源：`适配器`（模型自己报的）、`未配置`、`推导`（插件算的）、`DSH 默认`。

## 安装

```powershell
# 1. 放进 profile 的 node_modules
Copy-Item -Recurse . "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-headroom-fit"
```

2. 在 profile 的 `package.json` 里把 `dsh-headroom-fit` 加进 `dsh.profile.bundles`
3. 重启 DSH

零第三方依赖，不用跑包管理器。

## 用法

装好即生效，不需要选任何东西。想关掉就在插件列表里禁用。

## 诊断

插件启动后会在 profile 目录写一份 `dsh-headroom-fit.json`，内容就是面板的数据，可以直接打开核对：

```json
{
  "ok": true,
  "applied": [{ "preset": "standard", "backend": "...", "injected": 1 }],
  "rows": [
    { "provider": "strata", "model": "local", "isLocal": true,
      "headroom": 9830, "threshold": 104857, "status": "injected" }
  ]
}
```

`status` 有四种：`injected`（已改写）、`default`（本地但不需要改）、`cloud`（云端跳过）、
`unknown`（拿不到模型信息）。

## 已知限制

- **已开的会话不跟随。** 改了参数要开新会话才生效。
- 拿不到 provider 地址时按**云端**处理，不猜它是本地。
- 某些适配器不声明 `defaultMaxTokens`，此时输出预留按 0 算（与 DSH 一致）。
- 启动早期 loader 可能还没就绪，插件会自动重试几次。

## 自检

```bash
node --test
```

28 项，覆盖阈值公式、边界情况、本地/云端判定、预设改写、诊断文件。

## 许可

MIT
