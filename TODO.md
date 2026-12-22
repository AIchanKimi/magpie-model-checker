# TODO

> 完整的调研、来源与实测数据见 [`docs/degradation-research.md`](docs/degradation-research.md)。
> 本文件只保留结论和待办。

## 降智（静默换模）检测：被动读取，不做注入

官方订阅线路被降级时，界面上什么都看不出来：选中的模型名不变、HTTP 200、没有 429。
真相只在**响应本身**里。只做观测，不实现任何绕过。

### 判据（2026-12-17 实测后重排，可靠性从高到低）

1. **流内 `response.created.model` ≠ 请求的模型**。服务端实际服务的模型写在这里，不等就是换模。
   这是唯一权威判据，优先级高于任何长度类启发式。`served.ts` 现在用的"模型自称"在降级后不会变，
   只能作为补充，不能作为主判据。
2. **流内 `safety_buffering` 布尔字段**。`response.created`、`output_text.delta` 等事件都带，
   表示这一轮是否真的进入了安全缓冲。官方源码 `codex-rs/codex-api/src/sse/responses.rs` 有定义。
   注意区分：响应头里的 `x-codex-safety-buffering-enabled: true` 只是**能力通告**（几乎每轮都有），
   流里的布尔值才是这一轮的实际状态。
3. **`openai-model` / `x-openai-model` 响应头**。只有服务端真的换了模型才出现，不出现即未换。
   需要请求存档（magpie Settings → 用量 → 请求存档），或从 `codex.response.metadata` 流事件里读。
4. **`reasoning_output_tokens` 同比**。同任务类型纵向比，塌 3–5 倍可疑（codex#50893）。
5. **行为题**：鹈鹕图（结构判据）、算术、格式题。只能兜底，不能量化。

### 已作废的判据（重要，勿再实现）

- **`x-codex-turn-state` 绝对长度**：2026-12-17 实测全部为 780 字符（base64url 解码后 585 字节），
  Astra 与 Luna 完全相同，无法区分。社区 292/312 是 2026-09 那版的短 token，现已修复。
  仍可用的是**同账号纵向比**：出现 20 字符量级跳动才可疑。
- **`timing_metrics.engine_ids`**：曾用于识别被降级的 Luna 引擎，**OpenAI 已修复**，字段被清空/不再返回。
  本机 28 条响应里 0 次出现。来源 linux.do/t/topic/2850418/30。

### 关键结构：走网关时信号在哪

- magpie **不会**把 `x-codex-*` 头透传给 Codex 客户端——客户端侧看不到。
- 但 magpie **自己完整收到并记下了上游响应头**。开启请求存档后，
  `~/.config/magpie/request-archive/<date>/<id>.json` 的 `upstream[].response` 里全都有。
- 另外，Codex 的流开头有一条 `codex.response.metadata` 事件，`data.headers` 里带
  `x-codex-turn-state`、`x-codex-safety-buffering-*`、`x-models-etag`，不开存档也能从流里拿到。
- 结论：**观测点在网关，不在客户端**。插件读网关侧数据即可，无需客户端配合。

### 判定策略：按窗口比例，不按单次

- 降级不是账号级开关，而是 **model-specific 的限时放量窗口**：14 小时里 Astra 只在 9 个
  90–230 秒的短窗口内被真正服务，占 6.0%；其余 82.5% 是 Luna。
- 同一分钟里请求别的模型能正常拿到，所以**不能用"我这个号不行了"这种账号级结论**。
- 因此：单次探测无意义，必须在时间窗口内打多次、看比例。建议一轮 ≥ 8 次、
  间隔 ≥ 30 秒，再给结论；低于这个量级只记"未判定"。

### 明确不做

- 不做 turn-state 注入/回放。第三方实测做了约 70 组 A/B：CONTROL 组拿到 Astra、
  INJECT 组照样 Luna，turn-state 是**标记**不是**杠杆**；且违反客户端契约，有封号风险。
- 不对官方订阅跑高频例行探测。降级是窗口制，几秒一次的轮询既测不出比例，
  又是在发"用户不会发的请求"。

### 请求存档：被动证据的唯一来源

magpie 的 Settings → 用量 → 请求存档（`requestArchiveLocal`）打开后，每条调用落成一个 JSON，
含完整请求/响应头和正文（密钥已遮）。实测配置：

```json
"requestArchiveLocal": true,
"requestArchiveMaxMB": 1,
"requestArchiveLocalMB": 4096
```

- `requestArchiveMaxMB = 1`：单条正文最多 1 MiB，**头部完全不受影响**。
- 实测 Codex 关键判据位置：`codex.response.metadata` 结束于 629–1457 B，`response.created`
  结束于 2165–2802 B，首个 `safety_buffering` 在 2138–2775 B。全部远小于 1 MiB，截断不丢判据。
- 体积：不截断时 218 条占 988 MB；设 1 MiB 后同样 218 条占 217 MB（省 78%）。
- `requestArchiveLocalMB = 4096`：4 GiB，按上面比例约能存 4000 条请求。
- 注意：这两个键**只能直接写 `settings.json`**，magpie 的 `settings` 命令和界面都不管它们；
  界面点"请求存档"开关时可能把 `requestArchiveMaxMB` 重置回默认 32。

### 并发与队列：不要设

- magpie 的 `accountConcurrency` / `maxConcurrency` / `queueLimit` 注释里写「Codex 账号超过 5–6 并发会被风控」。
- **本机实测反驳了这个阈值**：正常多 agent 使用时单账号峰值就在 5–7（11-05=5、11-09=7、11-18=7、
  11-19=6、11-20=5、12-17=6），这些时期账号均正常。
- 结论：正常使用本来就会到 5–7，设成 2 会卡住正常流程。要么不设，要么设在 8 以上只拦失控循环。

### 另一条独立现象（先记下）

- `gpt-6-astra` + `effort=low` 会返回空回复（0 内容、token 照算），约 20 次可复现；
  `medium`/`xhigh` 同账号几分钟内正常。可能是与换模无关的另一条路径，做检测时要排除掉，
  否则会被误判成"降级到不输出"。

## 新的检测手段

目前指纹是唯一判定，入口是 `src/probe.ts` 的 `fingerprint()`。新增检测手段前，先抽出检测器接口
（输入：线路与目标；输出：结论、预测、证据），`monitor.ts` 只依赖接口；每条线路用哪些检测器、
结论怎么合并，另行设计。

### 零请求检测：读请求存档（首选方向）

对官方订阅（codex / ChatGPT 账号）这条线，最合适的做法**不是发探针，而是读 magpie 的请求存档**：

- 数据源：`~/.config/magpie/request-archive/<date>/*.json`，每条调用一个文件。
- 每个文件里 `call.model` 是请求的模型，`call.agent` 是哪个 agent，`upstream[].response`
  是上游完整响应头，`response.body` 是响应流（前 1 MiB）。
- 判定：
  - `upstream[].response` 里有 `openai-model` / `x-openai-model` → 换模；
  - `response.body` 里 `response.created` 的 `model` 与 `call.model` 不等 → 换模；
  - `response.body` 里 `"safety_buffering":true` → 这一轮进了安全缓冲。
- 优点：**零请求、零额度消耗、不会触发风控**，且能回看历史。
- 缺点：需要用户事先打开请求存档；文件会滚动删除（4 GiB 上限）。
- 实现要点：
  - 只读新文件（按 mtime 或已处理 offset），不要每次全量扫；
  - 只解析到 `response.created` 结束处即可（实测 ≤ 2.8 KB），不要整文件 JSON.parse；
  - 对官方订阅默认走这条，不再跑指纹探针。

### 需要更新的现有代码

- `src/served.ts`：目前判定依据是"模型自称"，对官方订阅必然漏判。接入上面两条判据。
- `src/usage-metrics.ts` / `src/usage-tail.ts`：`usage.jsonl` 的 `served` 字段取自响应体
  `model`，是对请求名的回显，**没有证明力**，不能用来判换模。
- `src/monitor.ts`：官方订阅的线路应改为"读存档"，而不是"发探针"。

### 参考：Magpie 的 relay check（`internal/gateway/relay_check.go`）

Magpie 官方给这个功能起的名字就是 relay check。它挂在用量页「速度」卡片上，界面叫「在 {provider} 上检查 {model}」，
前端是 `internal/gui/assets/relaycheck.js`。它的来由是有用户手上有十几个中转站，想知道哪个掺水、哪个换了模型。

- **调用方式**：只在用户手动点击时运行，每次检查一个 provider 上的一个模型。
  - 通过网关发 12 次流式 Chat Completions，每次 `max_tokens` 400，最多同时 3 个。
  - 同时 3 个是为了让限制并发的中转站像对待 agent 一样对待检查。
- **题目**（答案事先已知）：
  - 从 1 数到 40：顺带测速度，并检查输入 token 数。短提示被算成过多 token，说明中转往提示里加了东西。阈值见 `RELAY_PADDED = 300`。
  - 3 道四位数乘法、2 道多步计算。
  - 3 道严格格式题：数字母、列质数、排序拼接。注释说较弱或被裁剪的模型容易在这类题上出错。
  - 2 道工具调用题：同时给两个工具，看能不能选对，参数是否正确。
- **每次调用记录**：答对与否、实际返回、回复自称的模型（`usage.Swapped`）、实际由哪个 provider 回答、
  首字时间、速度、输入和输出 token、重试次数。
  - 数据来自网关自己的用量记录（`relayTap`），不解析各协议的回复。
- **不下判定**：只列出发现，并保存每个 provider 最近一次的答对数，用来横向比较。
  - 原话是「一次算错不能证明被换了」。
- **插件能否调用**：入口是 GUI 内部接口 `POST /api/relay-check`，不在管理 API 里，插件没有正规途径调用。
  要用就得自己实现同类检查。
- **和指纹的关系**：
  - relay check 测的是能力：答得对不对、会不会用工具、有没有偷加提示。
  - 指纹测的是身份：到底是哪个模型。
  - 两者互补，不能互相替代。能力题适合当辅助信号或触发指纹检测的条件，不适合直接用来隔离。

## 命名、简介、README

- 已完成名称、简介、页面标题与中英文 README 重写（偏技术、适配 Magpie 插件卡片与详情页长度）。
- 截图要重做：造数据，覆盖各种颜色（绿、黄、红、黑、灰）和不同可用率，不要用现在这份几乎全是隔离的真实数据。
  - 脚本是 `scripts/screenshots.ts`，现在拦截的是运行中服务的真实数据，需要改成注入造的数据。

## 其他

- **探针 3 采样容错（部分样本失败）**：目前一轮 3 个采样请求里只要有 1 个失败（例如 `#1` 返回 200 但 `0/313` 个数字、`#2/#3` 完整且预测吻合，结果为 `样本不完整 / partial`），就直接判定不符并触发隔离，过于严苛。需要评估给 3 采样留冗余（如 2/3 完整且高置信度命中时如何判定或补采）。
- **微周期自称换模匹配（思考/档位后缀）**：如请求 `gemini-4-neon` 时回复自称 `gemini-4-neon-medium` 仍被误判为换模。`src/served.ts` 里 `-low` / `-medium` / `-high` 等思考/档位后缀的截断或归一化未覆盖到这类场景，后续排查修复。
- **多语言**：页面有中英文。服务端文案写死为中文，英文界面里仍是中文。涉及隔离原因、永久隔离说明、错误和通知（`src/monitor.ts`）。
- **max_tokens 截断**：调查探针样本被截断（`truncated`）对评分的影响，以及上游是否故意压低输出长度。
- **余额显示**：管理 API `POST provider/balance` `{id, balanceURL, balancePath}` 返回 `{amount, ok}`。
  - 必须把已保存的 URL 和路径原样传回；传空 URL 会让 Magpie 重新探测并改写状态。
- **订阅额度**：`gateway-keys/account-windows` 可以拿到订阅账号的 5 小时 / 7 天窗口。
- **管理 API 其他可用数据**：`budgets`、`routing-groups`、`gateway-keys` 的 `accountNames`、
  `provider/test|detect|models`。
- **名字归一化合并**：`src/served.ts`（自称模型是否换了）和 `src/lines.ts` 的 `claimedModel`（自动匹配指纹）
  是同一类事，可以合成一个模块。两个文件都已脱离上游。
- **只有单元测试、没有实测的路径**：
  - 关闭 key、关闭 provider、`login/off`；
  - 真实断网；
  - 永久隔离。
  - 另外，复测时模型要临时加回这把 key，有约 30 秒暴露窗口。
