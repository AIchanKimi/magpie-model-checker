# 维护与路线图

本文件记录外部依赖的更新方式、管理 API 还能用到的数据，以及尚未动工的待办。

## 外部依赖与更新

| 依赖                   | 来源                                                                                    | 怎么更新                                                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 指纹参考库             | `lm.ikale.io/data/`，备用 jsDelivr 镜像                                                 | **自动**：服务启动时及之后每 24 小时检查一次，有新版就在后台下载；页面「检查更新」可立即检查。无需更新插件                                                   |
| 指纹 SDK               | npm `lmfpd-sdk`（当前 0.2.2，MIT，[Ikaleio/dubias](https://github.com/Ikaleio/dubias)） | 普通 npm 依赖：`bun update lmfpd-sdk` → `bun run check` → 提交 `dist/`。构建时打包进 `dist/`，所以**用户要更新插件**才拿到新 SDK。可接 Renovate / Dependabot |
| 名称归一与用量统计口径 | 最初取自 `yetone/magpie` `77d425a`                                                      | 已脱离上游，自己维护，不再对比                                                                                                                               |
| Magpie 管理 API        | 运行中的 Magpie                                                                         | 运行时直接读取；字段变化时改 `src/magpie-admin.ts`                                                                                                           |

### 自己维护的规则（最初取自 Magpie）

原则：**能从 Magpie 直接读的就不自己算。** 例如 Key 的暂停原因（余额不足、额度、限流）直接读
管理 API 的 `keyList[].rest`。Magpie 不对外提供的，就自己维护，不跟踪上游：

| 插件文件               | 内容                                                             | 来源（仅作出处）                                     |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------------------------- |
| `src/served.ts`        | 回复自称的模型是否被换（忽略日期、档位、标点、别名、中转前缀等） | `internal/usage/served.go` 等，`77d425a`             |
| `src/usage-metrics.ts` | 失败 / 取消判定、首字、输出速度、缓存命中、探针识别              | `internal/usage/{usage,ledger,probes,speed_rank}.go` |

运行时仍依赖 Magpie 的行为：`src/probe.ts`（带网关密钥时剥离路由头，探针用 Magpie UA）、
`src/magpie-admin.ts`（管理 API 的路由与字段）。这两处 Magpie 改了接口才需要跟着改。

### 以后增加其他检测方式

目前指纹是唯一判定，检测入口集中在 `src/probe.ts` 的 `fingerprint()`（发三次样本、交给 SDK 评分、
得出 `decision`）。新增检测方式时，建议抽出一个检测器接口（输入线路与目标，输出 `decision`、
预测和证据），`monitor.ts` 只依赖接口；每条线路可选用哪些检测器、如何合并结论，再另行设计。

## 管理 API 可用数据（调研结论，未接入）

均在 `http://127.0.0.1:3425/v1/magpie/admin/`，Bearer 管理密钥。

- **余额**：`GET providers` 只给余额查询的配置（`balanceURL`、`balancePath`、`balanceToken`、
  `keyBalanceAuth`、`balanceFound`/`balanceFoundField`），不给金额。`POST provider/balance`
  `{id, balanceURL, balancePath}` 会实时查询并返回 `{amount, ok}`（实测 kele520 返回 `¥8.18`）。
  必须把已保存的 URL 和路径原样传回；传空 URL 会让 Magpie 重新探测查询方式并改写它的状态。
  `keyList[].balance` 只有手动填过余额时才有值。
- **Key 状态**：`keyList[].rest` / `rests`（暂停原因 `credit`、`quota`、`rate`… 与到期时间）、
  `offUntil`。已接入：暂停期间不发探针，并在线路上标注。
- **预算**：provider 的 `budgets`。
- **订阅窗口**：`gateway-keys/account-windows`（订阅账号的 5 小时 / 7 天用量窗口）、`login/usage`。
- **路由组**：`routing-groups`（已用于「路由组全部失效」通知）。
- **账号名**：`gateway-keys` 的 `accountNames`。
- **主动操作**：`provider/test`、`provider/detect`、`provider/models`。
- **刻意不用**：已保存的 Key 明文、网关密钥的密文、修改管理密钥。

## 待办

- **max_tokens 截断**：调查探针样本被 `max_tokens` 截断（`truncated`）对评分的影响，以及上游是否
  故意压低输出长度。
- **服务端文案多语言**：`src/monitor.ts` 里的隔离原因、永久隔离说明、错误与通知文案目前写死为
  中文，英文界面里仍显示中文。
- **余额显示**：用 `provider/balance` 在 provider 头部显示余额（注意上面的原样传参要求）。
- **订阅额度**：用 `account-windows` 区分「5 小时额度用完」和真正的失败。

## 重新生成 README 截图

```sh
bun scripts/screenshots.ts
```

需要本机运行中的插件服务和 Chrome。脚本通过 CDP 拦截 `/api/*`，把非知名供应商改名为
`Relay A/B/…`、邮箱改为 `user@example.com`、Key 改为 `sk-…demo`，输出到
`docs/screenshots/{zh,en}/`。
