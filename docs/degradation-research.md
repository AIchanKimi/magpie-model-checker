# GPT 降智 / 容量拒绝 / 账号标记：调研全集

整理日期：2026-12-17
整理人：女仆
用途：后续验证、监控方案设计、申诉材料的依据。标"本机实测"的是在这台机器上真正跑过的。

---

## 0. 一句话结论

现有证据指向：**遇到的很可能是「服务端准入拒绝 + 按账号/按窗口的模型路由」，不是封号**。
真封号会有 401/403，本机记录里一条都没有。降智可观测、可量化，但**必须用特定信号**，靠体感或模型自称判不出来。

---

## 1. 三种「降智」必须分清

全部调研里最重要的一条区分。三者机制、症状、应对完全不同。

| 类型                        | 触发原因          | 症状                            | 可见信号                                   |
| --------------------------- | ----------------- | ------------------------------- | ------------------------------------------ |
| **A. 额度降级（fallback）** | 触及套餐限额      | 静默换低配（Plus→mini）         | 额度接口、`rate_limits` 消息               |
| **B. 风控降级（真降智）**   | 账号/环境被判可疑 | 请求的旗舰被换成小模型          | `x-codex-safety-buffering-*`、流内 `model` |
| **C. 容量准入（拒绝）**     | 服务端过载        | "Selected model is at capacity" | HTTP 200 + 流内 `server_is_overloaded`     |

关键：B 和 C 常被混为一谈，方向相反。
B 是"让你进，但降级服务"；C 是"根本不让你进"。

来源：

- 官方网络安全通知说明 https://help.openai.com/en/articles/20001740-why-did-i-get-an-account-notice-about-cybersecurity
- community 讨论（Pro 20x 被降级）https://community.openai.com/t/requested-gpt-6-astra-but-possibly-routed-to-gpt-5-6-luna-paying-users-deserve-transparency-and-accountability/1399076

---

## 2. 可观测信号（按可信度排序）

### 2.1 第一优先：流内 `model` ≠ 请求的模型

权威判据。请求 astra，响应流 `response.created` 里 `root.response.model` 写 luna，就是换模。

实测数据（openai/codex#46632，14 小时 926 个 `response.created`）：

| 实际返回       | 数量 |  占比 |
| -------------- | ---: | ----: |
| `gpt-5.6-luna` |  764 | 82.5% |
| `gpt-5.6-sol`  |   92 |  9.9% |
| `gpt-6-sol`    |   14 |  1.5% |
| `gpt-6-astra`  |   56 |  6.0% |

同窗口对照：同一分钟请求 `gpt-6-sol` 正常返回 `gpt-6-sol`，请求 astra 被换成 luna。
结论：**model-specific，不是账号整体降级。**

来源 https://github.com/openai/codex/issues/46632

### 2.2 第二优先：`x-codex-safety-buffering-*` 响应头

**官方源码里真实存在**，不是逆向猜测。文件 `codex-rs/codex-api/src/safety_buffering.rs`

```
x-codex-safety-buffering-enabled: true
x-codex-safety-buffering-faster-model: gpt-6-luna
```

源码逻辑：只要响应里出现这两个头之一，就解析出"更快模型"。**这是设计好的换模路径，不是 bug。**

报告人实测：**57/57 条响应全是 `enabled: true`，从没见过 false。**

来源：

- 源码 https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/safety_buffering.rs
- 实例报告 https://github.com/openai/codex/issues/53291
- 实例报告 https://github.com/openai/codex/issues/50893

### 2.3 `x-codex-turn-state` 长度（2026-12-17 起作废，见 2.10）

> **结论先行：不再可用。** 现在的 turn-state 是加密 blob，长度统一，不能反映模型。以下保留历史记录，仅供理解判据来源。

官方源码 `codex-rs/core/src/client.rs:178`，注释写明 "sticky-routing token used for sticky routing"，同 turn 内回放、跨 turn 清空、**客户端不校验长度**。

社区逆向阈值（**启发式，非官方**）：

| 长度                | 判定         |
| ------------------- | ------------ |
| 个人 292 / Team 332 | 正常         |
| 个人 312 / Team 356 | 疑似风控降级 |

实测对应（#46632 两个完整打点窗口）：Astra 全部 292、Luna 全部 312（8/8 与 5/5），并抓到一次 292→312 实时翻转正好 Luna 接管。全量 16 次 292 vs 398 次 312。

**作者自己标注了例外**：另有 2 次 292 出现时那一小时并没有 Astra。→ **强相关，不是完美指标。**

20 字符差 = 多一个 16 字节 Fernet 密文块的 base64 膨胀。

来源：

- 细化 https://github.com/james-6-23/codex2api/releases/tag/v2.9.9
- 博客 2026-09-18 https://blog.caowo.de/posts/chatgpt-codex-292-state-anti-degradation-2026/
- 汇总工具 https://github.com/YueDongSun/codex_state_monitor

### 2.4 辅助：reasoning token 塌缩

被降级的账号，每轮 `reasoning_output_tokens` 明显偏低。

实测（#50893，同一账号）：

- 该账号 gpt-6.1-sol high：516 / 231 / 490 / 265
- 对照组（同客户端同模型名，18k 上下文，9 次）：579 / 602 / 623 / 724 / 744 / 826 / 1003 / 1162 / 1166

差 3–5 倍。注意：短工具调用轮次天然 token 少，必须控制任务类型才能比。

来源 https://github.com/openai/codex/issues/50893

### 2.5 网页 Chat 专用：`resolved_model_slug`

只对网页 Chat 有效，Codex 没有这个字段。

2026.12 的变化（扩展作者说明）：

- GPT 6 实时流**只在改派时出现** `resolved_model_slug`
- 2026-12 以来的 GPT 6 回答在会话记录里**不保留**该字段
- 所以「重载看不到」是正常；只有「实时请求里出现且不一致」才算降级

来源：

- https://github.com/Liu-Bot24/chatgpt-route-inspector
- https://chromewebstore.google.com/detail/fbbnebcnkekjjmenncangmdhojamjcli

### 2.6 专项探针：`effort=none` 能力探测

旗舰模型拒绝 `reasoning.effort="none"` 返回 400 `unsupported_value`，低阶模型接受返回 200。
**静默降级发生在参数校验之前**，所以被降级的账号拿旗舰名 + effort=none 会返回 200。

来源 https://github.com/Wei-Shaw/sub2api/pull/9291

### 2.7 `timing_metrics.engine_ids`：已被官方修复，不可再用

linux.do 帖《GPT-6-Astra 被降级为 Luna 时的 traceId 特征》第 30 楼给出的原始观测：

- 被降级到 Luna 的响应，`timing_metrics.engine_ids` 里会出现 `gpt56` 这类低阶引擎标识；
- 正常的 Astra 响应里没有。

**但同一个帖子里后续回复已确认：OpenAI 已修复，Astra 的 `engine_ids` 被清空/统一，该特征不再出现。**

本机验证（2026-12-17，28 条 Codex 响应）：`timing_metrics` 与 `engine_id` 出现次数均为 **0**，即当前客户端/服务端版本根本不返回这个字段。**不可作为判据。**

来源 https://linux.do/t/topic/2850418/30

### 2.8 流内 `safety_buffering` 布尔字段（比响应头更实时）

Codex 的 Responses 流里，`response.created`、`response.in_progress`、`output_text.delta` 等事件都带一个顶层布尔字段：

```
"safety_buffering": false
```

官方源码位置：

- `codex-rs/codex-api/src/sse/responses.rs`：`ResponsesStreamEvent` 有 `safety_buffering: Option<Value>`，注释说明它可出现在任何事件上，`response.metadata` 时会回落到 metadata。
  https://raw.githubusercontent.com/openai/codex/main/codex-rs/codex-api/src/sse/responses.rs
- `codex-rs/codex-api/src/safety_buffering.rs`：解析逻辑本体，从“响应头或流里的 safety_buffering 对象”取出 faster model。
  https://raw.githubusercontent.com/openai/codex/main/codex-rs/codex-api/src/safety_buffering.rs
- commit cb4c038「Hide the safety buffering UI when the server releases buffering (#66951)」：确认服务端存在“释放缓冲”的动作，且 UI 会随之隐藏。
  https://github.com/openai/codex/commit/cb4c03819925d045130ac72f33c550b905449154

与响应头的关系：

- `x-codex-safety-buffering-enabled: true` + `faster-model: gpt-6-luna` = **能力通告**，几乎每轮都带（社区 57/57，本机 20/25）。
- 流里的 `safety_buffering` 布尔值 = **这一轮是否真的进入了缓冲**。

本机实测（2026-12-17，28 条 Codex 响应，逐事件统计）：`"safety_buffering":true` 出现 0 次，`false` 出现 28 条请求全覆盖。→ 本轮没有一次触发换模。

社区实例：https://community.openai.com/t/websocket-x-codex-safety-anyone-else-noticed-this/1394117/4
第三方实现（优先读体、头部补充）：https://github.com/lidge-jun/opencodex/pull/3652

### 2.9 `codex.response.metadata` 事件：不开存档也能拿到头

Codex 的 WebSocket/SSE 响应开头会先发一条：

```
event: codex.response.metadata
data: {"type":"codex.response.metadata","headers":{
  "x-models-etag":"...",
  "x-codex-turn-state":"gAAAAAB...",
  "x-codex-safety-buffering-enabled":"true",
  "x-codex-safety-buffering-faster-model":"gpt-6-luna"}}
```

本机实测：28 条请求全部包含该事件，其中 8 条带 `x-codex-turn-state`。

意义：**不开请求存档也能从流里读到这些头**，改由读取 `codex.response.metadata` 事件即可。是否可靠取决于客户端是否保留该事件（旧版 #64479 曾有解析器丢弃问题）。

### 2.10 `x-codex-turn-state` 长度判据：已作废（重要更正）

**2026-09 的 292/312 阈值不再适用。**

本机实测（2026-12-17）：所有 turn-state 长度统一为 **780 字符**（base64url 解码后 585 字节），开头 `gAAAAAB` + 5 字节明文时间戳，后接 Fernet 密文。**astra 与 luna（含 memory_consolidation）长度完全相同**，无法区分。

社区同样结论：

- linux.do《GPT-6-Astra turn state 长度 780 什么情况？》回帖：「统一了，不给你用来判断了」「我也是 780，感觉 780 是没有被风控的」「现在好像已经没法判断了，被修复了」。Team 账号报告 868。
  https://linux.do/t/topic/2939698/4
- `codex_state_monitor` 自述 292/312 为「启发式、非官方」，并记录同一小时内 312→292→312 抖动。
  https://github.com/YueDongSun/codex_state_monitor
- 官方 `client.rs` 只把它定义为 per-turn sticky routing token，从头到尾没有长度校验。
  https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs
- `CLIProxyAPI #5985` 同样把它当作 turn 级 sticky routing 状态。
  https://github.com/router-for-me/CLIProxyAPI/issues/5985

现在它只适合两种用法：**同账号纵向比**（出现 20 字符量级跳动才可疑），或**作为同轮次连续性校验**（Codex 自己回放）。

---

## 3. 「什么才算真封号」对照表

来自 #64618 里一个跑自建网关、同时挂两个 Pro 号的人，记录了上游原始响应。

| 情况         | 网关看到什么                                                            |
| ------------ | ----------------------------------------------------------------------- |
| 过载         | HTTP 200 + 流内 `server_is_overloaded`，`retry-after` 301–375 s         |
| 真的额度用尽 | HTTP 429 `usage_limit_reached`，带 `plan_type` / `limit_window_minutes` |
| 账号级封禁   | 401/403 或 `account_deactivated`                                        |

他的窗口内 471 条错误只有三种：`server_is_overloaded` 1887 次、`usage_limit_reached` 2 次、`server_error` 2 次。**零认证错误。**
两个号同步波动、同步恢复，按小时拒绝率从 1% 涨到 32%，42/51 集中在 astra。

来源 https://github.com/openai/codex/issues/64618

### 过载的错误形态（原文）

```json
{
  "error": {
    "message": "Our servers are currently overloaded. Please try again later.",
    "type": "service_unavailable_error",
    "param": null,
    "code": "server_is_overloaded",
    "headers": { "retry-after": "344", "retry-after-ms": "344000" }
  },
  "sequence_number": 3
}
```

- `sequence_number` 97% 是 3 → 流刚开就失败，不是生成到一半
- 请求到失败中位数 6.5–8.3 秒
- 所有模型都会中招，不只旗舰

---

## 4. 账号级差异确实存在

**#66611**：同一台机器、同一个网络，**旧账号正常、新账号持续失败**，可用模型和推理档位也不同。后来「一直正常的号」也开始出问题。
→ 池子会波动，但不同账号被分到不同池。

**#45925**：`stream disconnected` 是 **account-scoped**，换账号失败率差约 7 倍。

来源：

- https://github.com/openai/codex/issues/66611
- https://github.com/openai/codex/issues/45925

### 官方对「能不能查路由」的态度

#50893 报告人拿完整证据找客服，客服原话：**「逐轮的 backend 路由无法从这个渠道确认或覆盖，模型可用性会随 surface 和 rollout 变化」**。
= 承认存在按账号/按 rollout 的差异，但拒绝提供查询。

---

## 5. 本地可用数据源（本机实测）

### 5.1 `~/.codex/logs_2.sqlite` —— 有响应头，但只留两天

最有价值的发现：Codex Desktop 会把完整响应头写进本地日志库，不需要抓包。

查询方法（来自 #53291）：

```sql
SELECT ts, feedback_log_body FROM logs
WHERE feedback_log_body LIKE '%safety-buffering-enabled%' ORDER BY id ASC;
```

每行同时包含：

- 发出去的模型 `model=gpt-6-astra`
- 响应头 `"x-codex-safety-buffering-faster-model": "gpt-6-luna"`
- `x-oai-request-id`，可直接给客服核对

**本机实测**：

- 表可用，45,546 行，**时间范围只有 2026-12-15 ～ 2026-12-16**
- `safety-buffering` 命中 **0** 条
- `x-codex-turn-state` 命中 **0** 条
- 原因：只保留约两天，11 月的已被轮转

结论：这个方法只能查最近，查不了历史。

### 5.2 `~/.codex/sessions/` —— 有模型名和 token，没有服务端模型

本机 11 月有 65 个 `.jsonl`（另有 11 个 `.zst`）。

可读字段：

- `turn_context.payload.model`（是 magpie 的组名，如 `group/sol`）
- `turn_context.payload.effort`
- `token_count.payload.info.last_token_usage.reasoning_output_tokens`

**没有** `resolved_model_slug` / 服务端实际模型。
session 只能看「我请求了什么」和「用了多少 reasoning token」，看不到「服务端给了什么」。

### 5.3 `~/.codex/turn_metadata_1.sqlite` —— 无模型信息

表 `turns` / `facts`，`facts.payload` 为空，不提供路由信息。

### 5.4 `~/.config/magpie/usage.jsonl` —— 唯一能看官方渠道的日志

**本机最有价值的降智数据源**，因为 `provider=codex` 的记录才走官方订阅。

相关字段：
`t, provider, model, served, reasoning, out, effort, status, tier_served, err, route_id, providerAccount`

**本机实测**：

- 总记录 105,625 条，时间范围 2026-11-05 ～ 2026-12-17
- `provider=codex` 共 **3,908 条**，全部集中在 11-05 ～ 11-20
- 有 `served` 的 3,824 条：**`served` 与 `model` 完全一致，0 条换模**
- 出现 3 条 `server_is_overloaded`，`retry-after` 分别 **323 / 316 / 7 秒**，与 #64618 的 301–375 秒分布吻合

按天统计（仅 status=200 且有 reasoning 值，2,763 条）：

| 日期  | 模型          | 条数 | 中位数 | p90 | 最大 |
| ----- | ------------- | ---: | -----: | --: | ---: |
| 11-05 | gpt-6.1-sol   |  118 |     53 | 341 |  709 |
| 11-05 | gpt-6.1-terra |  110 |   21.5 |  77 |  329 |
| 11-06 | gpt-6.1-sol   |  236 |    152 | 516 | 1219 |
| 11-06 | gpt-6.1-terra |   80 |   44.5 | 208 |  506 |
| 11-09 | gpt-6.1-sol   |  162 |   85.5 | 364 | 2210 |
| 11-18 | gpt-6.2-sol   |  409 |     72 | 302 | 1153 |
| 11-19 | gpt-6.1-sol   |   50 |     49 | 631 | 1180 |
| 11-19 | gpt-6.2-sol   | 1293 |     55 | 447 | 2269 |
| 11-20 | gpt-6.2-sol   |  287 |     95 | 667 | 6166 |

解读边界（重要）：

- 11-19 中位 55 是低点，但 11-20 回到 95，且 p90/最大值全期最高 → 不是单调下降
- **不能和 #50893 的 579–1166 基线比**：那是单轮长推理，这些是 agent 连续工具调用轮次
- 日期与模型同时变化（11-05 是 6.1、11-18 起是 6.2），变量不可控
- `served` 是模型自称，换模不一定改它

### 5.5 关键结构性问题：走 magpie 时信号会丢

本机实测 magpie 返回给 Codex 的响应头只有：

```
headers={"content-type": "text/event-stream", ...,
 "x-magpie-model": "opendesign/deepseek-v4.1-flash",
 "x-magpie-provider": "opendesign", "x-magpie-session": "..."}
```

**没有 `x-codex-turn-state`，没有 `x-codex-safety-buffering-*`。**

→ 只要经 magpie 转发，Codex 客户端就收不到 OpenAI 的降智信号。
→ **这套检测只在「直连 chatgpt.com」时有效。**

**2026-12-17 更正：这一条只对“客户端侧”成立，对“magpie 侧”不成立。**

magpie 确实不回传 `x-codex-*` 头给 Codex，但它**自己完整收到并记下了上游响应头**。开启请求存档后，`~/.config/magpie/request-archive/<date>/<id>.json` 里每条调用都有 `upstream[].response`，包含：

```
x-codex-safety-buffering-enabled / -faster-model
x-codex-turn-state
x-codex-plan-type / credits-* / primary-*
x-oai-request-id / cf-ray
```

也就是说：**走 magpie 时，观测点从客户端移到网关**，信号没丢，只是换了地方。这是本次排查最重要的方法转变。

代价：存档默认关闭，会把请求/响应正文（含提示词）明文写入本地磁盘，上限 1 GiB。

### 5.6 magpie `usage.jsonl` 的 `served` 不能用来判断换模

`served` 取自响应体里的 `model` 字段，而该字段是把请求的模型名原样回显。因此历史上「served == model」的记录（3968 条中 3881 条相等）**几乎没有证明力**。

真正能判定的只有响应头 `openai-model` / `x-openai-model`（换模时才出现）和流内 `model` / `safety_buffering`。

### 5.7 2026-12-17 首轮实测结论（新 Pro / prolite 账号）

数据：请求存档 25 条 Codex 调用（12:44–12:51），原始响应头 + 完整响应体。

| 判据                          | 结果                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------ |
| 流内 `response.created.model` | 20 条 astra、4 条 luna（均为 Codex 自己发的 memory_consolidation），与请求一致 |
| `openai-model` 头             | 25 条全部缺失 = 未换模                                                         |
| 流内 `safety_buffering`       | 28 条全 `false`                                                                |
| `x-codex-turn-state`          | 8 条带，长度全 780                                                             |
| `timing_metrics.engine_ids`   | 0 条（字段已不存在）                                                           |
| reasoning tokens              | 0–335，随任务波动，鹈鹕轮 332，无塌缩                                          |
| 额度头                        | `prolite`、used 0%、credits 0                                                  |

**结论：未降智。**

行为侧旁证：鹈鹕题输出完整单文件 HTML + 动画 SVG，轮子对齐、腿在踏板上；astra 解码速度中位 70.7 tok/s，与 11 月 gpt-6.1-sol 的 65.8 tok/s 相当。

---

## 6. 检测工具与方案对比

| 方案                      | 原理                         | 消耗额度   | 能查历史       | 局限                                            |
| ------------------------- | ---------------------------- | ---------- | -------------- | ----------------------------------------------- |
| codex_state_monitor       | 发探测请求读响应头           | 是（极少） | **否**         | 只能实时；默认 3 分钟一次，频率本身可能触发风控 |
| 手动 SQL 查 logs_2.sqlite | 读本地日志库                 | 否         | 仅约 2 天      | 本机已验证无历史                                |
| magpie usage.jsonl        | 读网关日志                   | 否         | 是（11-05 起） | 无上游响应头；`served` 是自称                   |
| session 文件              | 读 reasoning token           | 否         | 是             | 无服务端模型；无同任务对照                      |
| sub2api effort=none 探针  | 参数校验前置                 | 极小       | 否             | 社区逆向，非官方                                |
| Route Inspector 扩展      | 读网页 `resolved_model_slug` | 否         | 重载受限       | **仅网页 Chat，不含 Codex**                     |

工具链接：

- https://github.com/YueDongSun/codex_state_monitor （16 star，0 fork，2026-09-20 建仓后再未更新；唯一 issue 无人回复）
- https://github.com/Liu-Bot24/chatgpt-route-inspector

### 明确不要做的事

**不要用 turn-state 注入类工具。**
#46632 复现者做了约 70 组 A/B 对照：CONTROL 组拿到 Astra，INJECT 组照样 Luna。
turn-state 是路由状态的**标记**，不是**杠杆**。且违反客户端契约（源码注释明确 "must not be sent between different turns"），有封号风险。

---

## 7. 已知技术坑

1. **WebSocket 路径抓不到 turn-state**
   - `#30536` 101 升级响应不带该头
   - `#64479` `codex.response.metadata` 事件里的 turn-state 被解析器丢弃（只认 `response.metadata`）
   - → 要抓必须走 HTTP

2. **客户端会改写错误信息**
   - `server_is_overloaded` 被包装成 "Selected model is at capacity"
   - `codex.exe` 里该字符串出现 1 次，`server_is_overloaded` 出现 0 次 → 没有针对该错误码的分支

3. **请求体大小是放大器**
   - 同账号同模型同窗口：125 KB 请求 83% 成功，2790 KB 请求 40% 成功
   - ~700 条历史：<200 KB 52.6%，>2 MB 23.0%

4. **`effort=low` 可能返回空回复**
   - `gpt-6-astra` + `effort=low` 返回 0 内容但计 token，约 20 次可复现，`medium`/`xhigh` 正常
   - 来源 #46632 第 6 条

5. **`server_ste_metadata.model_slug` 和回答标签在改派时不变**
   - 只有 `resolved_model_slug` 反映真实路由

---

## 8. magpie 侧的风险（与降智直接相关）

### 8.1 502 连撞 —— 已修复，注意版本

**#10216**（8 分钟事故复盘）：

- 嵌套实例底层 Claude 号吃了 **29 次** `502 safeguards flagged`
- 本地直连号 12 次，另一渠道 8 次

放大链条：

1. `safeguards flagged` 被错误包成 502 → 网关当普通抖动，**同一账号原地连撞 7 次**
2. 路由组当可切换错误 → **把池里每个号都扫一遍**

修复 **v0.1.6489**：

- 改判为不可重试
- 命中后跳过所有同厂商（Anthropic）渠道
- 纯 Claude 组首次命中即停

本机版本 **0.1.6632，已包含修复**（线上最新 v0.1.6632，2026-12-16）。

来源 https://github.com/yetone/magpie/issues/10216

### 8.2 「一个会话扫遍所有账号」= 批量封号特征

**#5502** 贡献者原话：

> 同一个会话在一个出口上把路由里每个号都过一遍，就是批量封号的特征。

同 issue 指出的关键区分（**magpie 尚未解决**）：

- 额度用完了 → 该换号
- 账号被风控 → **绝不能换号**

两者都是 400，magpie 默认都按「换号」处理。
**对策：`refusalRetries` 设为 0。**

来源 https://github.com/yetone/magpie/issues/5502

### 8.3 多账号 / 同出口 / 高频 = 风控必然

**#2152**（维护者亲自归因）：4 个 WorkBuddy 账号、半小时 200 次请求、出口日本 → 账号被限制，但**官方 App 里同一号正常**。

**#8440**：43 个账号同一出口，有账号一天被打 7 次，同号 3 秒内连打 3 次。

**#5306**：Trae/Qoder/WorkBuddy 这类账号与登录 IP 强绑定，同一账号两台机器（家里 IP + 云 IP）同时用，**「风控是必然事件，不是概率事件」**。

来源：

- https://github.com/yetone/magpie/issues/2152
- https://github.com/yetone/magpie/issues/8440
- https://github.com/yetone/magpie/issues/5306

### 8.4 magpie 与 Codex 抢刷新令牌

**#4660** 贡献者读完全部代码的结论：

- 开 Codex provider 时，magpie 和 Codex 共享同一份 OAuth 刷新令牌
- OpenAI 每次换令牌作废旧令牌，两进程可能同时去换
- 输的一方拿 `refresh_token_reused` → OpenAI 结束会话 → 强制重登
- **没有跨进程锁，magpie 这侧无法排除**

规避三选一：

1. magpie 用的号 与 Codex 登录的号分开
2. 关掉 Codex provider
3. `magpie accounts discovery off`（完全不读凭据文件）

来源 https://github.com/yetone/magpie/issues/4660

### 8.5 magpie 看不见降智

- **#9435**「希望能增加降智检测功能」：**零评论、无人接手**
- **#10042** 抱怨「没有直接关掉降智号的路由能力」
- magpie 能读 `chatgpt_plan_type`（Plus/Pro），但**看不到 `resolved_model_slug`，也看不到 safety-buffering 头**

来源：

- https://github.com/yetone/magpie/issues/9435
- https://github.com/yetone/magpie/issues/10042

### 8.6 各渠道风险等级（magpie 自己的判定）

订阅表里带 `risk: true` 的：Claude、WorkBuddy、Command Code、Qoder、Zed、Factory、MiMo、Antigravity。
**`codex`（ChatGPT Plus/Pro）没有标 risk。**

→ magpie 作者认为 Codex 是它经手的订阅里风险最低的。

来源 `internal/gui/assets/app.js:12703` 起、`internal/gui/assets/riskmark.js`

### 8.7 本机 magpie 当前配置（实测）

- 版本 `0.1.6632`
- 两个 codex 账号：main / sub，均 plus
- `codex` provider 当前 **`off: true`（关闭）**
- `keepLogin: true`，固定在 main，自动切换已关
- `refusalRetries` **未设置**（= 默认把所有剩余候选都试一遍）

### 8.8 并发上限：magpie 原生就有，是最便宜的风控保护

**结论先行**：magpie 的 provider 级并发限制是**为 Codex 账号风控专门做的功能**，不是你猜的“可能有点用”——源码注释直接点名了。

`internal/provider/provider.go:254-259`：

```
// MaxConcurrency is how many requests may be out at the vendor at once
// on each of its keys or accounts (Discord, Lemon: a Codex account is
// risk-controlled past five or six at once); the rest wait their turn,
// in the order they came (see Concurrency). nil follows what a
// plugin's provider says it takes, else none; 0 is no limit.
```

即：**原作者从 Discord 用户 Lemon 处得到的经验值是「一个 Codex 账号同时超过 5–6 个请求就会被风控」**，因此做了这个参数。默认 `nil` = 不限。

相关参数（都在 provider 编辑页）：

| 参数                                | 含义                                                    | 默认 |
| ----------------------------------- | ------------------------------------------------------- | ---- |
| `maxConcurrency` / 界面「并发 {n}」 | 每个 key/账号同时在途的请求数，超出的按到达顺序排队     | 不限 |
| `accountConcurrency`                | 给单个账号/key 单独设上限，覆盖 provider 级             | 无   |
| `queueLimit`                        | 排队最多等多少条，超了直接拒绝                          | 不限 |
| `queueWait`                         | 排队最多等几秒，超了拒绝                                | 不限 |
| `noQueue`                           | 槽位满了立刻拒绝（转下一个 key/账号，否则 429），不排队 | 关   |
| `maxAccounts`                       | 同时只用几个账号，其余作为备用                          | 不限 |

其他支撑证据：

- **magpie #2152**（维护者亲自回复）：4 个账号、半小时 200 次请求 → 被限；同号在官方 App 里正常。原文强调的是**账号+出口+频率**三者叠加。
  https://github.com/yetone/magpie/issues/2152
- **magpie #8440**：43 个账号同一出口，有账号一天被打 7 次，同号 3 秒内连打 3 次。
  https://github.com/yetone/magpie/issues/8440
- **magpie #892**：`accountConcurrency` / `queueLimit` / `queueWait` / `noQueue` 这一组参数就是在这个 issue 里加的，动机是“别把一个账号打爆”。
- 本机实测：`providers.json` 里 `codex` 的 `maxConcurrency`、`accountConcurrency`、`queueLimit`、`queueWait` 全部为 `null`，**当前没有任何并发保护**。

**本机实测并发峰值（重要）**：从 `usage.jsonl` 按请求起止时间做区间扫描，单账号同时在途请求数：

| 日期       | 峰值 | 当时状态           |
| ---------- | ---: | ------------------ |
| 2026-11-05 |    5 | 正常               |
| 2026-11-09 |    7 | 正常               |
| 2026-11-18 |    7 | 正常               |
| 2026-11-19 |    6 | 正常               |
| 2026-11-20 |    5 | 正常               |
| 2026-12-17 |    6 | 未降智（本轮实测） |

**结论：正常使用（含多 agent 并行）本身就会打到 5–7 并发，且并未因此降智。** 所以源码注释里的「5–6 就风控」应理解为叠加了其他因素（多账号、异常出口、高频短时总量）后的经验值，不能单独当成硬阈值。

**最终设置（2026-12-17 已应用）**：`accountConcurrency = 8`（每账号），`queueLimit = 8`，`queueWait = 120`。

取 8 而不是 2 的理由：比实测峰值（7）高一档，只拦「失控循环 / 批量脚本」那种几十并发的异常，不干扰正常的多 agent 使用。

**注意**：并发限制只解决“同一时刻打太多”，不解决“短时间总量太多”。后者要靠 `refusalRetries = 0` 和不用 model-checker 频繁探测。

---

## 9. 账号侧：设备上限与新规

- ChatGPT 设备数上限 2026-11 上线，覆盖 Go/Plus/Pro
- **Free 和 Business/Enterprise/Edu 不计入**
- 官方明确：**登出不释放名额**，买 Credits 也不解锁
- 触发提示 `Device limit reached`
- 官方无任何页面可查「我是否被标记」

来源：

- https://help.openai.com/en/articles/20001559-understanding-card-and-device-limits-in-chatgpt
- https://onthewire.ai/article/chatgpt-s-device-limit-reached-message-what-it-means-and-what-to-do

### 已有经验观察（本机）

- 静置一段时间后**恢复了**（能用高级模型）
- 之后疑似被连续请求打中，**再次触发降智**
  → 不是永久标记，是**会衰减的风险分**：静止回落，活跃累积
  → 与 #46632 的「窗口放量」观察一致：降级更像路由抽签/限时窗口，不是一次性开关

---

## 10. 网络层（已完成部分，作为上下文）

- 链路：机场节点（前端）→ IPFoxy 韩国静态 IP（末端）
- 末端 `203.243.134.93:45001`，SOCKS5 带认证
- 归属：首尔，AS9848 SEJONG NETWORKS，ISP 段，Asia/Seoul
- 信誉：Scamalytics 0 分；有 Spamhaus PBL / Barracuda 收录（住宅段常规，非滥用）
- 稳定性：8/8 次出口同一 IP，无 `X-Forwarded-For` / `Via` 泄露
- 设计：fail-closed，前端断则 OpenAI/Claude 全断，不回退
- IPFoxy「加速中继」不覆盖韩国 → 前端必须有境外节点
- 实现：一份覆写脚本对所有 profile 生效（Clash Party global override）

注意：OpenAI 只看**最后一跳**。前端不参与身份判定，但必须不泄露头、不回退。

---

## 11. 下一步计划（2026-12-17 决定）

1. **给日常账号购买 Pro**，赌账号本身没问题
2. 新账号到手后：
   - 先把 `refusalRetries` 设为 0
   - 单账号使用，不轮换，不扩散
   - 用统一标准题做基线（建议社区「鹈鹕骑自行车」：单文件 HTML + 动画 SVG）
3. 监控方案（待验证可行性）：
   - 优先：直连抓 `x-codex-safety-buffering-*` 与流内 `model`
   - 次选：magpie `usage.jsonl` 的 `served` + `reasoning` 趋势
   - 明确不做：turn-state 注入、高频例行探测
4. model-checker 插件改造方向已写入项目 TODO：
   - 被动读 `response.model` + turn-state
   - 按窗口比例判定，不做单次判定
   - 明确不实现注入
   - 对官方订阅默认跳过，或只在手动触发时探一次

---

## 12. 尚未解决的问题

1. `x-codex-safety-buffering-enabled: true` 到底是「已启用」还是「仅广告可用」？**OpenAI 至今未答**（#53291 提了 4 个具体问题）
2. 存在服务端请求体积阈值吗？（#56346 追问，未答）
3. 客户端能否区分 `server_is_overloaded` 与真实容量决策？目前没有分支
4. magpie 能否把 `x-codex-*` 上游响应头透传给下游？未向上游提需求
5. 降级窗口是否有规律（时间、账号属性、地区）？目前只有零散观察
6. 官方是否会把 marked 账号的信息给客服？#50893 的答复是「无法确认或覆盖」

---

## 13. 来源清单

### OpenAI 官方

- Codex 仓库 https://github.com/openai/codex
- `safety_buffering.rs` https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/safety_buffering.rs
- `client.rs`（turn-state 定义）https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs
- 网络安全通知说明 https://help.openai.com/en/articles/20001740-why-did-i-get-an-account-notice-about-cybersecurity
- 设备与卡上限 https://help.openai.com/en/articles/20001559-understanding-card-and-device-limits-in-chatgpt

### openai/codex issues

- #46632 Astra→Luna 换模，926 响应统计 https://github.com/openai/codex/issues/46632
- #53291 safety-buffering 头常驻 + logs_2.sqlite 查法 https://github.com/openai/codex/issues/53291
- #50893 reasoning token 塌缩 3–5 倍 https://github.com/openai/codex/issues/50893
- #64618 自建网关原始数据 + 封号对照表 https://github.com/openai/codex/issues/64618
- #66611 账号级差异（同设备同网络）https://github.com/openai/codex/issues/66611
- #65927 capacity 错误 163 次/4 天 https://github.com/openai/codex/issues/65927
- #56346 server_is_overloaded 30% https://github.com/openai/codex/issues/56346
- #46747 质量回归 https://github.com/openai/codex/issues/46747
- #45925 stream disconnected 账号级差异 7 倍 https://github.com/openai/codex/issues/45925
- #64479 WebSocket 丢弃 turn-state https://github.com/openai/codex/issues/64479
- #30536 101 响应无该头 https://github.com/openai/codex/issues/30536

### 社区

- community（Pro 20x 被降级）https://community.openai.com/t/requested-gpt-6-astra-but-possibly-routed-to-gpt-5-6-luna-paying-users-deserve-transparency-and-accountability/1399076
- community（312 出现 343 次 / luna 100%）https://community.openai.com/t/openai-serves-gpt-5-6-luna-for-gpt-6-astra-requests-on-pro-20x/1399403
- community（WebSocket 里看到 `safety_buffering:false`）https://community.openai.com/t/websocket-x-codex-safety-anyone-else-noticed-this/1394117/4
- 292/312 博客 https://blog.caowo.de/posts/chatgpt-codex-292-state-anti-degradation-2026/
- turn-state 780 讨论 https://linux.do/t/topic/2939698/4
- engine_ids 原始观测（已修复）https://linux.do/t/topic/2850418/30
- codex2api v2.9.9 https://github.com/james-6-23/codex2api/releases/tag/v2.9.9
- effort=none 探针 https://github.com/Wei-Shaw/sub2api/pull/9291
- opencodex 读 safety_buffering 的实现 https://github.com/lidge-jun/opencodex/pull/3652

### OpenAI 官方（补充）

- `sse/responses.rs` 的 `safety_buffering` 字段 https://raw.githubusercontent.com/openai/codex/main/codex-rs/codex-api/src/sse/responses.rs
- commit cb4c038 服务端释放缓冲时隐藏 UI https://github.com/openai/codex/commit/cb4c03819925d045130ac72f33c550b905449154
- CLIProxyAPI turn-state 处理 https://github.com/router-for-me/CLIProxyAPI/issues/5985

### 工具

- codex_state_monitor https://github.com/YueDongSun/codex_state_monitor
- ChatGPT Route Inspector https://github.com/Liu-Bot24/chatgpt-route-inspector

### yetone/magpie

- #10216 502 连撞（修复 v0.1.6489）https://github.com/yetone/magpie/issues/10216
- #5502 批量封号特征 https://github.com/yetone/magpie/issues/5502
- #2152 高频 + 同出口被限 https://github.com/yetone/magpie/issues/2152
- #8440 43 账号同出口 https://github.com/yetone/magpie/issues/8440
- #5306 IP 强绑定 https://github.com/yetone/magpie/issues/5306
- #4660 刷新令牌竞争 https://github.com/yetone/magpie/issues/4660
- #5241 多账号导致桌面端换号 https://github.com/yetone/magpie/issues/5241
- #10182 接管未写 model_provider https://github.com/yetone/magpie/issues/10182
- #9435 降智检测请求（无人接手）https://github.com/yetone/magpie/issues/9435
- #10042 无「关掉降智号」能力 https://github.com/yetone/magpie/issues/10042
- #9171 插件声明封号风险 https://github.com/yetone/magpie/issues/9171

### 本机路径

- magpie 用量日志 `~/.config/magpie/usage.jsonl`
- magpie 配置 `~/.config/magpie/providers.json`、`settings.json`
- Codex 日志库 `~/.codex/logs_2.sqlite`
- Codex 会话 `~/.codex/sessions/YYYY/MM/DD/*.jsonl`
- Clash Party 覆写 `~/Library/Application Support/mihomo-party/override/`
- 备份 `~/Library/Application Support/mihomo-party/backup-20261216-180436/`
