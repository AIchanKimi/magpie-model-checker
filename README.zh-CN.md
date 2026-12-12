# Magpie Model Checker

[English](README.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

盯住 Magpie 实际在用的模型。插件跟踪各个 agent 正在使用的 provider/模型线路，
按回复的数字指纹复测；指纹与声称的模型不符时，通过 Magpie 管理 API 让这条线路停止服务，
路由组随之切到下一个成员。

本项目 fork 自 [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint)，
判定完全沿用其指纹检测（`lmfpd-sdk`），在此之上增加监控与隔离。

![检测界面，图中为明确标识的示例数据](docs/preview.png)

**线路监控**

- 增量读取 `usage.jsonl`，只关注最近十分钟用过的线路。
- 延迟、速度或失败率异动触发指纹检测；无异动的线路每 15 分钟复测。指标本身不做判定。
- 严格判定：只有得分完整且预测为声称的模型才通过。
- 不符的模型从该 provider 各账号、各 Key 的模型列表中移除，任何路由组和客户端都请求不到；
  只有移除后什么都不剩才关闭整个 provider。原列表会保存并原样恢复。
- 隔离、恢复、路由组全部成员失效时发 macOS 桌面通知。
- 冷却从 30 分钟起指数退避，最长 6 小时；页面可手动解除隔离。

**手动指纹检测**（来自上游）

- 一批最多选择 24 个模型，共用三个挑战，便于横向比较。
- 复用 Magpie 登录与网关配置，可固定账号。
- 高级设置提供 Codex CLI、Claude Code、OpenCode、Cline、Roo Code 的可编辑请求头预设。
- 候选排名、实时采样、本地历史与 JSON 导出。

## 安装

在 Magpie 的 **Plugins** 中安装此 GitHub 仓库，也可执行：

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

需要支持 `page.service` 的当前 Magpie 版本和 Bun 1.4.2+。启用后，从侧栏「模型线路检查」或 provider 菜单「检测指纹」进入。点击开始会为每个模型发送三条采样请求，消耗对应通道的额度。

## 线路监控

监控默认不启用。隔离写入走 `/v1/magpie/admin/`，所以需要一个带 Magpie `Admin` 权限的网关密钥：

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
magpie plugin options <插件名或路径> '{"port":4388,"adminKey":"<该密钥>","apiKey":"<该密钥>"}'
```

插件由 Magpie 的 Bun host 启动，读不到终端里的环境变量，所以密钥写进插件选项（`adminKey`、`apiKey`）。独立运行 `bun start` 时也可以用 `MAGPIE_FINGERPRINT_ADMIN_KEY` / `MAGPIE_FINGERPRINT_API_KEY`。同一把带 `Admin` 的密钥可以两处都填。插件在本机运行时保持 `local`。默认共享密钥不能开管理 API，需要新建一把。此插件与上游 `page-fingerprint` 默认端口相同，同时启用会冲突。

监控增量读取 `~/.config/magpie/usage.jsonl`（可用 `MAGPIE_FINGERPRINT_USAGE` 改路径），按 provider/model 保存五分钟桶，只关注最近十分钟出现过的线路。首字延迟、输出速度或失败率异动会经过五分钟防抖后触发指纹复测；没有异动的活跃线路按 `MAGPIE_FINGERPRINT_CHECK_MINUTES`（默认 15 分钟）定期复测。指标只决定何时检测，指纹是唯一判定：`scored` 且预测为声称的模型才通过；`partial`、`unscorable`、`not_model`、预测不符或路由不符都算失败。

「预测为声称的模型」按标点归一化后精确比较（`claude-opus-5.5` 等于 `claude-opus-5-5`，但 `deepseek-v4.1-flash` 不等于 `deepseek-v4.1-flash-1017`）。中转站的模型名不在参考库时，依次去掉末尾的档位或日期后缀（`-max`、`-xhigh`、`-high`、`-medium`、`-low`、`-minimal`、`-thinking`、八位日期）再找，例如 `claude-opus-5-5-max` 按 `claude-opus-5-5` 判定；页面会标出「按 … 判定」。探针请求在 usage 里记为 agent `magpie`，监控按探针运行的线路和时间段把这些行排除在指标之外。探针使用的网关密钥必须有权请求这些 provider/model；否则探针只会报错，不会给出判定。

失败时按管理 API 能做到的最细粒度隔离。供应商有多个账号或 Key 时，逐个把启用中的 Key、以及 Magpie 报告的全部订阅登录账号（`account.logins`）的允许列表收窄到排除该模型，避免请求落到另一个账号继续被服务；如果排除后什么都不剩，就整体关闭该供应商，时长为当前冷却再加 15 分钟，避免 Magpie 在复测前自动重新打开。原允许列表保存在 `monitor/incidents.json`，复测通过或页面点击「解除隔离」时原样写回。插件自己写入的隔离会在复测前临时放开；用户原本就关闭的供应商不会被接管或恢复。

管理 API 报不出名字的账号或 Key 不在自动隔离范围内；插件只写 `providers` 返回的 ref。

首次隔离会发一条 `osascript` 桌面通知。若包含该线路的路由组所有成员都被隔离，再发一条「路由组已无可用线路」。设置 `MAGPIE_FINGERPRINT_NOTIFY=off` 可关闭通知。冷却从 `MAGPIE_FINGERPRINT_QUARANTINE_MINUTES`（默认 30 分钟）开始，连续失败最长退避到六小时。探针本身报错不算判定：线路维持原状，只把下次重试推后。

插件不会自动安装、不会在管理调用之外改写 Magpie 的供应商设置，也不监控参考库里没有的模型；这类线路会列出，但标记为不可判定。

## 开发

在仓库根目录运行以下命令。源码、测试和可安装的 `dist/` 均纳入版本控制；MIT SDK 0.2.0 固定在 `vendor/lmfpd-sdk/`。安装插件及运行离线测试无需下载包，仅重建 UI、执行类型检查需要开发依赖。直接构建依赖在 `package.json` 中固定为精确版本，`bun.lock` 锁定完整依赖树并使用 `registry.npmjs.org`，构建使用 Bun 1.4.5；源码更新后重建并提交 `dist/`。准备 npm 包时，`prepack` 脚本会重新构建。

此版本同步了社区插件截至 [`529929f`](https://github.com/magpie-community/plugins/commit/529929fd93432cbaf1e5e2d9a5cafb540383a733) 的改动。

```sh
bun run rebuild
bun start
```

`rebuild` 在隔离副本中使用 `--frozen-lockfile --ignore-scripts` 安装，完成类型检查、测试和构建，再复制 `dist/` 回来并清理临时目录，避免 Bun 使用父级 monorepo 的 workspace 配置。

页面服务默认监听 `4388`，通过 `http://127.0.0.1:3425` 使用 Magpie 网关。打开页面时自动检查指纹参考库，页面持续打开时每 24 小时检查一次。发现新版后在后台下载并安装，没有缓存时自动下载初始快照。检查或下载失败时继续使用可用的旧缓存，也可以点击「检查更新」立即重试。

主源为 `https://lm.ikale.io/data/`，备用源为 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`。这些站点会看到客户端 IP，检查和下载请求均不携带提供商凭证、模型标识、提示词或回答。仅主动开始任务才会通过网关发送采样提示。网关认证、`magpie web`、环境变量和离线数据源见 [integration.md](integration.md)。

## 范围与限制

首版实现数字指纹，分词器探测留待后续。每批任务保留其已加载的数据快照并记录 `builtAt`；远程参考库没有固定发布版本，也没有本地预置的哈希校验，备用源使用 `@latest`。概率只在参考库候选中分配，不能当成模型身份的证明。Magpie 的 middleware 和协议适配仍会生效；检测到实际 provider/model 变化时，该目标停止评分。固定账号可选，支持填写账号标识；已缓存的订阅账号可供补全。

`bun start --demo` 提供独立的示例模式，不调用真实模型。任务被宿主重启打断后会标为「已中断」，保留已收到的回答。

采用 MIT 许可证。第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
