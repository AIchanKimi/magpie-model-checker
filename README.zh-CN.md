# Magpie Model Checker

[English](README.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

盯住 Magpie 实际在用的模型线路，检查中转站有没有掺水。插件跟踪各个 agent 正在使用的
provider/模型，按回复的数字指纹复测；指纹与声称的模型不符时，通过 Magpie 管理 API
让这条线路停止服务，路由组随之切到下一个成员。

指纹判定完全沿用 [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)
（`lmfpd-sdk`），本插件在此之上增加线路监控、隔离与恢复。

![按 provider 分组的线路页，图中为示例数据](docs/preview.png)

**线路监控**

- 增量读取 `usage.jsonl`，只关注最近十分钟用过的线路，不做全局全量轮询。
- 延迟、速度或失败率异动触发指纹检测；无异动的线路每 15 分钟复测。指标本身不做判定。
- 严格判定：只有得分完整且预测为声称的模型才通过。
- 不符的模型从该 provider 各账号、各 Key 的模型列表中移除，任何路由组和客户端都请求不到；
  只有移除后什么都不剩才关闭整个 provider。原列表会保存并原样恢复。
- 隔离、恢复、路由组全部成员失效时发 macOS 桌面通知。
- 冷却从 30 分钟起指数退避，最长 6 小时；页面可手动解除隔离。

**线路页**

- 首页按 provider 列出模型，可切换为按宣称模型或按指纹分组。
- 每个分组和模型都有近 7 天的状态条与可用率。
- 每个模型可以指定要匹配的指纹、开启常态监测、选择不符时隔离还是只通知，并直接检测。
- 检测历史由插件自己记录，可在模型行和页面底部查看。

## 安装

在 Magpie 的 **Plugins** 中安装此 GitHub 仓库，也可执行：

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

需要支持 `page.service` 的当前 Magpie 版本和 Bun 1.4.2+。启用后，从侧栏「模型线路检查」或
provider 菜单「检查线路」进入。每次检测为该线路发送三条采样请求，消耗对应通道的额度。

## 配置

监控默认不启用。隔离写入走 `/v1/magpie/admin/`，所以需要一个带 Magpie `Admin` 权限的网关密钥：

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
```

在 Magpie 的插件选项中填写三项，或在线路页右上角的设置里填写：

| 选项       | 说明                                                                      |
| ---------- | ------------------------------------------------------------------------- |
| `apiKey`   | 探针请求网关用的密钥，必须有权请求被检测的 provider/model                 |
| `adminKey` | 带 `Admin` 权限的网关密钥，用于读取 provider 并写入隔离；同一把可两处都填 |
| `port`     | 插件页面服务的端口，默认 `47388`                                          |

插件由 Magpie 的 Bun host 启动，读不到终端里的环境变量，所以密钥写进插件选项。在页面里保存后
Magpie 会按新选项重启插件服务。独立运行 `bun start` 时也可以用 `MAGPIE_FINGERPRINT_ADMIN_KEY` /
`MAGPIE_FINGERPRINT_API_KEY` / `MAGPIE_FINGERPRINT_PORT`。插件在本机运行时保持 `local`。
默认共享密钥不能开管理 API，需要新建一把。

## 线路页

首页就是全部线路。每个 provider 是一个可折叠的分组，展开后是它的模型；顶部可以切换为
**按宣称模型**（同名模型在不同 provider 的情况）或**按指纹**（判定为同一个参考模型的线路）分组。
默认隐藏已关闭的 provider，被隔离的线路始终显示。

每个模型行显示：

- 状态：指纹相符、已隔离、不符（未隔离）、检测出错、未检测、无对应指纹、排队/检测中；
- 首字延迟、输出速度、失败率、缓存命中率，最近使用与上次检测的结果。输出速度与 Magpie 用量页同一算法：
  输出 token ÷ 解码窗口（从第一个输出或推理开始到结束，不含首字前的等待），整段憋住后一次吐出的回复不计速度；
- 近 7 天的状态条和可用率；
- 右侧设置：
  - **匹配指纹**：默认「自动」，按模型名去掉档位或日期后缀后在参考库中查找；可输入筛选、手动指定参考库中的任一模型。
    改动后立即按新指纹重新检测一次；
  - **常态监测**：即使最近没有 agent 使用，也按周期复测；
  - **不符即隔离**：关闭后不符只发通知，不改 Magpie 设置；
- **检测**、**解除隔离**和该线路的检测历史。历史中每条记录写明当时按哪个指纹判定，以及预测概率和排名第二的
  参考模型，便于看出相近版本之间的抖动（如 `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1017`）。

Magpie 内部用于路由决策、只有 decide 接口的 provider（如百炼决策模型）不是 agent 对话用的线路，不在页面中显示。

分组头上的「全部检测」会把组内所有能判定的线路加入检测队列。

### 状态条

状态条覆盖最近 7 天，每格 2 小时，按上海时间整点对齐，最右一格是当前时段：

| 颜色 | 含义                                                         |
| ---- | ------------------------------------------------------------ |
| 绿   | 有数据，未被隔离，也没有失败的检测                           |
| 黄   | 这段时间内有检测出错、不符但未隔离，或被短暂隔离（不到一半） |
| 红   | 这段时间一半以上处于隔离                                     |
| 灰   | 该线路首次得出判定之前，没有数据                             |

右侧百分比是自首次判定起、最近 7 天中未被隔离的时间占比。分组的状态条把组内各线路合并：
所有有数据的线路都为红才显示红，任一线路有问题显示黄。探针本身报错、参考库没有该模型等
情况不算判定，不会开始计算可用率。

## 判定与隔离

监控增量读取 `~/.config/magpie/usage.jsonl`（可用 `MAGPIE_FINGERPRINT_USAGE` 改路径），按
provider/model 保存五分钟桶，只关注最近十分钟出现过的线路。首字延迟、输出速度或失败率出现异动时触发一次指纹复测（距上次检测至少五分钟）。同一段异动只触发一次：
复测后异动仍在，就回到定期复测；异动消失超过十分钟后再出现，才算新的一段。活跃线路和开启常态监测的线路按
`MAGPIE_FINGERPRINT_CHECK_MINUTES`（默认 15 分钟）定期复测。指标只决定何时检测，指纹是唯一判定：
`scored` 且预测为声称的模型才通过；`partial`、`unscorable`、`not_model`、预测不符或路由不符都算失败。

「预测为声称的模型」按标点归一化后精确比较（`claude-opus-5.5` 等于 `claude-opus-5-5`，但
`deepseek-v4.1-flash` 不等于 `deepseek-v4.1-flash-1017`）。自动匹配时，中转站的模型名不在参考库，
就依次去掉末尾的档位或日期后缀（`-max`、`-xhigh`、`-high`、`-medium`、`-low`、`-minimal`、`-thinking`、
八位日期）再找，例如 `claude-opus-5-5-max` 按 `claude-opus-5-5` 判定。名字对不上时在线路页手动指定。
探针请求在 usage 里记为 agent `magpie`，监控按探针运行的线路和时间段把这些行排除在指标之外。

失败时按管理 API 能做到的最细粒度隔离。供应商有多个账号或 Key 时，逐个把启用中的 Key、以及
Magpie 报告的订阅登录账号的允许列表收窄到排除该模型，避免请求落到另一个账号继续被服务；如果
排除后什么都不剩，就整体关闭该供应商，时长为当前冷却再加 15 分钟，避免 Magpie 在复测前自动重新
打开。原允许列表保存在 `monitor/incidents.json`，复测通过或点击「解除隔离」时原样写回。插件
自己写入的隔离会在复测前临时放开；用户原本就关闭的供应商不会被接管或恢复。

Magpie 的 provider 设置页显示的是用户勾选的模型列表，账号级的允许列表不在那里显示，所以隔离中的
模型在 Magpie 界面里看起来仍是勾选状态；以线路页的「已隔离」为准。管理 API 报不出名字的账号或
Key 不在自动隔离范围内；插件只写 `providers` 返回的 ref。

首次隔离会发一条 `osascript` 桌面通知。若包含该线路的路由组所有成员都被隔离，再发一条
「路由组已无可用线路」。设置 `MAGPIE_FINGERPRINT_NOTIFY=off` 可关闭通知。冷却从
`MAGPIE_FINGERPRINT_QUARANTINE_MINUTES`（默认 30 分钟）开始，连续失败最长退避到六小时。探针
本身报错不算判定：线路维持原状，只把下次重试推后。

插件不会在管理调用之外改写 Magpie 的供应商设置，也不检测参考库里没有对应指纹的线路；这类线路
会列出，并标记为「无对应指纹」。

## 参考库

插件服务启动时及之后每 24 小时检查一次指纹参考库，发现新版后在后台下载并安装，没有缓存时自动
下载初始快照；失败时继续使用旧缓存，也可以在页面点击「检查更新」。主源为
`https://lm.ikale.io/data/`，备用源为 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`。这些
站点会看到客户端 IP，请求均不携带提供商凭证、模型标识、提示词或回答。

## 开发

在仓库根目录运行以下命令。源码、测试和可安装的 `dist/` 均纳入版本控制；MIT SDK 0.2.0 固定在
`vendor/lmfpd-sdk/`。安装插件及运行离线测试无需下载包，仅重建 UI、执行类型检查需要开发依赖。
构建使用 Bun 1.4.5；源码更新后重建并提交 `dist/`。

```sh
bun run check     # 类型检查、测试、构建
bun run rebuild   # 在隔离副本中按锁文件安装并完成上述步骤
bun start
```

网关认证、`magpie web`、数据文件与多宿主共享见 [integration.md](integration.md)。

## 致谢

- [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)：指纹检测与页面框架的来源，本项目由其 fork 而来。
- [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector)：数字指纹方法与参考库。
- [mu-zi-lee/magpie-intelligence-check](https://github.com/mu-zi-lee/magpie-intelligence-check)：线路监测思路参考。
- [yetone/magpie](https://github.com/yetone/magpie)：网关与插件系统。

采用 MIT 许可证。第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
