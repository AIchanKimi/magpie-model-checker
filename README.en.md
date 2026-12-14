# Magpie Model Checker

[简体中文](README.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

Worried that your relay is **watering down** or **nerfing** your models, quietly
swapping an expensive model for a cheaper one, an older version or a quantized
build? This Magpie plugin keeps watch.

Keep an eye on the model lines Magpie actually serves and catch relays that water
them down. The plugin follows the lines your agents use (one model on one key or signed-in
account of a provider), re-checks them by numeric response fingerprint, and has
that key stop serving the model through Magpie's management API when the
fingerprint does not match the model it claims to be. Routing groups then move on to their next member.

The verdict is the fingerprint detector (`lmfpd-sdk`) of
[KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint),
unchanged; this plugin adds the monitoring, quarantine and recovery around it.

![Lines grouped by provider: a 7-day status bar per model; black means a fingerprint mismatch or quarantine](docs/screenshots/en/providers.png)

| Grouped by target fingerprint                                          | Checks                                                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| ![Grouped by target fingerprint](docs/screenshots/en/fingerprints.png) | ![Checks: detected model, probability and target](docs/screenshots/en/history.png) |

Screenshots show real local data with provider names, keys and emails anonymized.
Some reason texts still appear in Chinese in the English UI; see
[docs/maintenance.md](docs/maintenance.md).

**Line monitoring**

- Tails Magpie's `usage.jsonl`, counts every request, and keeps per-line (provider / key / model)
  totals for each two-hour slot on disk. Keys of one relay can sit in different upstream
  groups, so each key is its own line; old rows that name no key are not counted.
- Time to first token, output speed, failures and cache hits follow the rules of
  Magpie's own usage page.
- A reply naming another model, a long-prompt cache that collapses, or TTFT or speed far
  off the seven-day baseline is an anomaly and triggers a fingerprint check; lines in use
  without anomalies are rechecked once a slot. Metrics only decide when to check; the
  fingerprint is the only verdict.
- A failing model is removed from **that key's (or account's)** model list alone; the
  provider's other keys are untouched. A key left with nothing is switched off, and the
  provider only when it is its only key. Original lists are saved and restored exactly.
- Probes and retests are pinned to the checked key with `X-Magpie-Account`, so they never
  drift to another key.
- A line whose probes never get through in a slot counts as a fingerprint mismatch
  (suspected evasion): quarantined, black on the strip. Magpie's rests (out of credit,
  quota, rate limit) show on the row; a key Magpie rests is not probed.
- Off for good: a line mismatched in 6 checked slots in a row, or in half of its judged
  slots once those cover half the week, is no longer retested (adjustable, or off, in Settings).
- Offline, probes and retests wait and the span's failures count nowhere; back online,
  missed checks run at once.
- A quarantined line is retested once a slot and restored when it passes; it can also be
  released by hand.
- macOS desktop notification on quarantine, on recovery, and when every member of a
  routing group is out.

**Lines page**

- The home page lists provider → model → key: a model served by several keys folds them
  into one row with a combined strip and opens to one row per key. It can also group by
  target fingerprint: the same levels, the fingerprint outside and the provider second.
  Multi-key models start folded; clicking the name opens them.
- Every group and model has a seven-day status strip: availability bands (95% / 90%),
  fingerprint mismatch, no requests. Hovering a slot shows its figures.
- Per model: pick one or more acceptable fingerprints, watch it always, choose quarantine
  or notify-only, and check it on the spot.
- The plugin keeps its own check records, paged per model and at the bottom of the page.

## Install

Install this repository from **Plugins**, or use the CLI. Requires a current
Magpie release with `page.service` support and Bun 1.4.2+:

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

Open **Model Checker** in the sidebar, or choose **Check lines** from a provider's
menu. A check sends three requests to the line and uses that provider's quota.

## Settings

Monitoring stays off until configured. Quarantine writes go through
`/v1/magpie/admin/`, so it needs a gateway key with the management API on. Without
one the page shows no lines, only a first-run guide:

1. In Magpie, click **Gateway** on the left and switch **Share on local network** from **This computer**
   to **Local network**.
2. Click **Add gateway key** and name it (for example model-checker). The default
   sharing key cannot get the management API.
3. On that key's row click **…** → **Advanced** → **Management API** → **From this
   computer**; the row then shows **Manages magpie**.
4. Copy the key, paste it as the Admin Key under the guide (or in the Settings
   tab) and save.

From a terminal: `magpie gateway-key add model-checker`, then
`magpie gateway-key admin <id> local`. Magpie gives plugin pages no way to open its
other pages, so the guide cannot jump to Gateway.

| Field     | Meaning                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| Admin key | A gateway key with the management API on, to read providers and write quarantines; refused keys bring the guide back |
| API key   | The key probes use on the gateway; it must be allowed to call the checked key and model. Empty: the Admin key        |
| Port      | The page service port, `47388` by default                                                                            |

Magpie's Bun host starts the plugin without your shell environment. The page saves
through Magpie's page API into the plugin's options (`plugins.json`) and Magpie restarts
the service with them, so the plugin declares no options for the JSON editor. When
running `bun start` on its own, `MAGPIE_FINGERPRINT_ADMIN_KEY`,
`MAGPIE_FINGERPRINT_API_KEY` and `MAGPIE_FINGERPRINT_PORT` work too. Keep the key
`local` when the plugin runs on the same machine. The shared default key cannot be
given management access; create a new one.

## Lines page

Five tabs sit at the top:

- **By provider**: each provider is a collapsible group of its models; a model served by
  several keys is one row with a combined strip and folds open to a row per key;
- **By target fingerprint**: lines grouped by the fingerprint they are judged against,
  laid out as the provider tab: fingerprint → provider (its model as the subtitle) → key,
  the group strip over that fingerprint's lines. Multi-key rows start folded. Tier and date suffixes (`-max`,
  `-1017`, …) differ between vendors, so grouping by name would split one model; a line
  with several target fingerprints shows in each group;
- **Archive**: see below;
- **Checks**: every line's check records, page by page;
- **Settings**: the connection (Admin key, API key, port) and the off-for-good policy.

Each model row has its name, state and actions on top, and below them:

- requests, failures, TTFT, output speed and cache hits over seven days and the last
  five minutes judged, the reference stretch's speed p5–p95 and TTFT p95, last use and
  last check;
- the full-width seven-day status strip and uptime;
- the current slot's anomalies, quarantine and version suggestion.

Actions:

- **Fingerprint**: searchable, multi-select. The first time a line appears, the plugin
  looks its name up in the bank with tier and date suffixes removed and writes the result
  into its settings, exactly as a manual pick; from then on it is yours, and a newer bank
  does not move it. Clearing it matches again. A change rechecks at once;
- **Always watch**: check once every two-hour slot even while no agent uses it (a line
  in use is checked every 20 minutes anyway), and never archive it as inactive;
- **Quarantine on mismatch**: off means a mismatch only notifies;
- **Check**, **Release**, check records;
- **Archive**, set apart at the far right: one click turns it into **Archive line**, a
  second one archives; five seconds without it, or Esc, puts it back.

Check records are a table: time, line, trigger (anomaly / periodic / retest / manual /
settings), result, detected model with probability and runner-up, target fingerprint,
samples and duration, note. Twenty to a page with numbered pages; past page 1 the list is
pinned where page 1 was left, so new checks do not shift it, and the footer says how many
are newer, with a link back to page 1. Click a row to expand that round's requests:
HTTP status, stop reason (a `max_tokens` cut, say), each reply's state and number
progress, candidate models and the full error. Checks from older versions kept no
request detail.

**Check all** on a group header queues every line in it that can be judged.

### Archive

These lines sit in the **Archive** tab, with their status strips and actions as in the
main list, and the reason; only a group whose provider is off or gone is dimmed. In the
main list the archive button asks first; in **Archive** unarchiving is one click:

| Reason            | Meaning                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| Archived by hand  | Archived from the model row or the provider header                                   |
| Provider off      | The provider is off in Magpie (not one the plugin switched off)                      |
| Undetectable      | A provider with only a decide endpoint and no chat/responses/anthropic one           |
| Gone from Magpie  | Seen in usage but no longer listed by the management API, such as routing-group rows |
| Unused for 7 days | No request or check for seven days, and not always watched                           |

An archived line gets nothing of its own accord: no scheduled check, no anomaly check,
and a reply naming another model neither quarantines it nor notifies. Its usage is still
read, and a check by hand still runs. A quarantined line is archived only by hand, so the
plugin's own quarantines go on being retested. A line archived by itself (provider off,
unused for a week, …) comes back to the main list once it is used again or its provider
is on again.

Unarchiving a line archived by hand just unarchives it. Unarchiving one archived by itself
marks it kept by hand, and it stays in the main list until archived again. Unarchiving a
provider group unarchives the provider and all its lines; unarchiving a line archived
with its provider unarchives the provider.

Each tab asks for its own data and only the open tab refreshes: the main list fetches the
lines not archived, **Archive** the archived ones, and **Checks** the header alone.

### Status strip

The strip covers seven days in two-hour slots aligned to even Shanghai hours; the
rightmost is the current slot. A slot shows its worst case:

| Color  | Meaning                                                  |
| ------ | -------------------------------------------------------- |
| Black  | Fingerprint mismatch, or quarantined during the slot     |
| Red    | Availability below 90% and at least two failed tries     |
| Yellow | Availability 90%–95%, or below 90% with a single failure |
| Green  | Availability 95% or better                               |
| Gray   | No requests                                              |

Availability is weighted by tries: successful tries over all tries, probe tries
included. Each anomaly (swap, cache, speed, TTFT) counts as one failed try. The
percentage on the right is the seven-day availability, banded at 95% and 90%. One
failed try is only yellow: Magpie backs a failing line off, so a short slot with a
single failure is not enough to call it down. A group's strip takes the worst line
per slot, sums the counts and weights its percentage the same way. Hovering a slot
shows its span, availability, requests and failures, probe requests,
TTFT/speed/cache, checks and results, anomalies and quarantine.

## Metrics

Metrics follow Magpie's usage page (first taken from `internal/usage` and
`speed_rank.go`, now kept on their own):

- **TTFT** (time to first token): from sending the request to the first token, over
  answered requests of at least 100 output tokens;
- **Output speed**: output tokens over the decode window (first output or reasoning
  token to the end); reasoning models and replies held back then dumped at once are
  handled or left out by Magpie's rules; at least 100 tokens in the window;
- both are medians, so one stall or burst does not move them;
- **Failures**: an error status or message, not an agent cancel; a request refused
  before reaching a provider is not a try;
- **Cache hits**: cache reads over input + cache reads + cache writes, skipping requests
  whose vendor reports no cache data.

The seven-day figures include the plugin's own probes, as Magpie's usage page counts
them; the "last five minutes" are the window last judged, and count agent traffic only
(a probe is a short prompt that never reads a cache, and would pull an idle line's cache
hits to nearly zero).

Each request also carries its conversation (`session`, on 98% of them) and its service
tier: the reply's `tier_served`, else `tier_sent`, else the client's `tier_asked`. Most
relays return no tier; those requests are of an unknown tier.

## Anomalies, checks and quarantine

Four cycles, fastest first:

| Cycle | Lines                                  | When                                  | What                                                         |
| ----- | -------------------------------------- | ------------------------------------- | ------------------------------------------------------------ |
| Micro | all                                    | the log is read every 2 s, row by row | another model named: quarantine, then check; cold run: check |
| Short | in use (a request in 15 minutes)       | every 5 minutes (:00, :05, …)         | figures against the reference stretch; an anomaly checks     |
| Mid   | in use (a request in 10 minutes)       | 20 minutes after the last verdict     | scheduled check                                              |
| Slot  | always watched but unused; quarantined | once a two-hour slot                  | scheduled check / retest                                     |

Any check renews the later ones: only a 5-minute window that began after it is judged,
the mid cycle counts 20 minutes from the last verdict, and a slot that had a check gets
no other.

**Micro cycle**:

- **A reply naming another model**: the reply's `served` is held against the model asked
  for by rules kept in the plugin (first taken from `Swapped` in `internal/usage/served.go`): dates,
  versions, vendor prefixes, context and window tails off, punctuation normalized, and
  vendor aliases (`deepseek-flash` = `deepseek-v4.1-flash`), a relay's word in front
  (`claude-deepseek-v4.1-flash`), region tails (`-sg`), Gemini/Grok/ClinePass deployment
  names, a remote Magpie's routing groups and the names in the provider's own model list
  forgiven. What is left is another model: the line is **quarantined at once** (with
  "Quarantine on mismatch" on), you are notified, and it is fingerprinted right away. A
  pass restores it and remembers the name, which no longer counts as a swap on that line;
  a mismatch keeps it quarantined on the fingerprint. A line with no fingerprint has to
  be released by hand. The signal costs nothing; this machine's log has it once
  (koozhan/gpt-6.1-sol answering as `gpt-5.6-luna` 4 times on 11-16);
- **Cache collapse**: two requests in a row in one conversation, under 5 minutes apart,
  the prompt no shorter (≥ 90% of the last), the last one at least 8000 tokens with over
  half read from the cache, this one reading almost none (< 5%): a cold miss. Two within
  10 minutes check the line. A conversation's first request is cold by nature and does
  not count. Replayed: Claude, deepseek and official codex go cold on 0–0.45% of such
  pairs and almost never trigger; koozhan/gpt-6.1-sol and vxvxvx/gpt-6.2-sol-max do on
  about 4%, with 37 and 26 runs of two or more in 37 days, about one check an hour in use.

**Short cycle**: each 5-minute window (requests by the time they ended, judged 30
seconds after) is held, tier by tier, against the **reference stretch**:

- the requests before the line's last passing check, back through 40 minutes that had
  requests, not past an earlier mismatch or quarantine, at most a day back. Between two
  passes the data is verified at both ends;
- a stretch short of 10 samples for a figure takes in the stretches of the lines with
  the **same target fingerprint and tier**, unless their 7-day median speed is more than
  25% off this line's. Replayed, Claude Opus 5.5 runs at 156–168 tok/s at three relays and
  pools; GPT relays run more than twice as fast as official (codex/gpt-6.2-sol about
  38 tok/s, relays 73–120, likely a fast tier the log does not name), so they do not;
- **speed**: the window's median under the stretch's p5 or over its p95;
- **TTFT**: the window's median over the stretch's p95;
- 3 samples in the window and 10 in the stretch at least.

Percentiles rather than ratios, because each line's own spread differs a lot. Replaying
37 days, each 5-minute window in use against the 40 minutes in use before it:

| Rule                                 | Windows | Per hour in use |
| ------------------------------------ | ------- | --------------- |
| Speed median under 0.6× or over 1.6× | 3.6%    | 0.43            |
| Speed median outside p5–p95          | 1.4%    | 0.17            |
| TTFT median over 3×                  | 2.7%    | 0.32            |
| TTFT median over p95                 | 3.0%    | 0.36            |

On the noisiest line, vxvxvx/gpt-6.2-sol-max, ratios misfire on 12.6% of windows and
percentiles on 2.7%. TTFT grows with the context (opendesign: about 1.7 s under 8k,
7.4 s past 256k), but the stretch comes from the same conversations, and bucketing by
length misfired more, so it is not bucketed. Failures only color the strip and never
trigger a check.

**Mid cycle**: 20 minutes. Replayed, about 3.7 rounds an hour on a line in use (a line
used again after a pause is checked at once); a round is three requests, about 6–8k
output tokens and 20–37 seconds.

Every anomaly (swap, cache, speed, TTFT) is noted in the current two-hour slot and
counts as one failed try in that slot's availability.

A round is three sampled requests, pinned to the checked key. After it the plugin
reads the round's own requests back from the usage log: one that went through another
key is a routing mismatch, and failed ones put their status and error (repeats merged,
with a count) into the check's note. A request that did not succeed (network error,
timeout, 4xx/5xx), a routing mismatch or a top probability under 60% is no verdict and
is retried at once, up to three rounds; after that it is recorded and waits for the
next cycle. Probe requests count in the strip, so failures lower the slot's
availability. When all three requests answered 2xx but none produced a scoreable
sample (a truncated reply, say), it is treated as a fingerprint mismatch: quarantine
and notify, because that is the line evading fingerprint checks.

**Unreachable**: when every probe request of every round in the slot reached the upstream
and failed (three rounds), or a round failed that way and Magpie then rested the key, the
line is judged `unreachable` and treated as a fingerprint mismatch (suspected evasion):
quarantined, notified, black on the strip, and a bad slot for the off-for-good policy.

**Magpie's rests**: the admin API says when Magpie rests a key (`keyList[].rest`: credit,
quota, rate, auth, other, until when, the upstream's words). Rows show it as a badge
(out of credit, quota used up, rate limited…), so a run of failures reads as money, not
the line. While Magpie rests a key it answers pinned requests itself (429) without
sending them upstream, so no probe is sent: the scheduler skips the key, a check by hand
says why, and nothing is recorded; checks resume once the rest is over. The exception is
a round that just failed upstream and got the key rested: that line is unreachable at
once. Usage rows are counted as they are.

**Verdict**: only a `scored` prediction that is one of the line's fingerprints passes;
`partial`, `unscorable`, `not_model`, a different prediction, and a 2xx reply with no
scoreable sample all fail. Names compare
exactly after punctuation is normalized (`claude-opus-5.5` equals `claude-opus-5-5`, but
`deepseek-v4.1-flash` does not equal `deepseek-v4.1-flash-1017`). When the prediction is
another version of the same model, the page suggests adding it to the fingerprints but
never does so by itself.

**Quarantine** touches the line's own key (or signed-in account) alone. Its allow list
is narrowed to exclude the model; when nothing would be left the key is switched off
(`login/off` for an account), and the whole provider only when Magpie refuses because
it is the only key, which then served just this model anyway. Switch-offs last until 15
minutes past the next slot, so Magpie does not turn them back on before the retest.
Original allow lists are kept in `monitor/incidents.json` and written back on a passing
retest or **Release**. For a retest the model goes back on the key for about half a
minute, then is restored or narrowed again by the verdict; a routing group may send a
real request to it meanwhile. A key that was already off is never taken over.

**Off for good**: a quarantined line is retested once a slot. Each two-hour slot counts by
its last conclusive check (probe errors do not count; unreachable counts as a mismatch). When the line is mismatched in 6
checked slots in a row (a pass resets the run), or in 50% or more of its judged slots
over seven days (once judged slots cover 50% of the week's 84), it is off for good: the key stays off until turned
on by hand and is not retested. Lines that alternate are left to the share rule. Both rules can be switched and tuned in
Settings. A line set to always watch is never off for good; turning always watch on, or
releasing it by hand, retests it again.

**Offline**: the plugin reads the internet on a timer (Baidu and Apple's captive-portal
page; any HTTP answer is online). Offline, nothing is probed or retested, and failed
requests of the span (from a minute before it) count neither in the strip nor as
anomalies; back online, the lines are scheduled again and missed checks run at once.
Spans are kept in `monitor/offline.json`.

Magpie's provider settings show the models you ticked, not per-account allow lists,
so a quarantined model still looks ticked there; the lines page is the authority.
Accounts or keys the management API cannot name are outside automatic quarantine.

**Notifications**: an `osascript` desktop notification on first quarantine, recovery,
manual release and an unquarantined mismatch; another when every member of a routing
group containing the line is out. `MAGPIE_FINGERPRINT_NOTIFY=off` turns them off.

## Data

Everything lives in `~/.config/magpie/fingerprint/monitor/` and is never pruned:

| File                   | Contents                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `slots/YYYY-MM.json`   | Per line and two-hour slot: requests, failures, probes, TTFT, speed, cache, anomalies                            |
| `checks/YYYY-MM.jsonl` | Every check in full                                                                                              |
| `settings.json`        | Fingerprints, always watch, quarantine on mismatch, archived or kept by hand, self-names a passing check cleared |
| `incidents.json`       | Current and past quarantines with the allow lists before them                                                    |
| `offline.json`         | This machine's offline spans, eight days                                                                         |

`settings.json` also keeps the off-for-good policy. A line is named
`provider/key-or-account/model`: Magpie's key id for a key, the login lowercased for an
account.

Per-request samples stay in memory for eight days for the reference stretches and windows; slot totals are
kept for good, for future charts.

## Reference bank

The service checks the fingerprint reference bank at start and every 24 hours,
downloads and installs a newer snapshot in the background, and fetches an initial
one when nothing is cached. A failed check keeps the cached bank; **Check for
updates** retries at once. The primary source is `https://lm.ikale.io/data/`, the
fallback `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`. These hosts see the
client IP but receive no provider credentials, model ids, prompts or replies.

## Development

Run these from the repository root. Sources, tests and the installable `dist/`
are tracked. The fingerprint SDK is the npm dependency
[`lmfpd-sdk`](https://www.npmjs.com/package/lmfpd-sdk) (0.2.2, MIT), bundled into
`dist/` at build time, so installing the plugin downloads nothing; run
`bun install` before developing, testing or building. Builds use Bun 1.4.5;
rebuild and commit `dist/` after source changes.

```sh
bun run check     # typecheck, test, build
bun run rebuild   # the same from a lockfile install in an isolated copy
bun start
bun scripts/screenshots.ts   # regenerate the README screenshots from the running service, anonymized
```

How external dependencies are updated, what else the management API exposes (in Chinese),
and what is planned: [docs/maintenance.md](docs/maintenance.md).
See [integration.md](integration.md) for gateway authentication, `magpie web`,
data files and shared listeners.

## Acknowledgements

- [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint): the fingerprint detection and page scaffolding this project was forked from.
- [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector): the numeric fingerprint method and reference bank.
- [mu-zi-lee/magpie-intelligence-check](https://github.com/mu-zi-lee/magpie-intelligence-check): ideas for line monitoring.
- [yetone/magpie](https://github.com/yetone/magpie): the gateway and plugin system.
- [Phosphor Icons](https://phosphoricons.com) (MIT): the plugin icon `ph:fingerprint` and the page icons.

MIT licensed. Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
