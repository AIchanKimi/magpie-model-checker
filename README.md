# Magpie Model Checker

[简体中文](README.zh-CN.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

Keep an eye on the model lines Magpie actually serves and catch relays that water
them down. The plugin follows the provider/model lines your agents use, re-checks
them by numeric response fingerprint, and takes a line out of service through
Magpie's management API when the fingerprint does not match the model it claims
to be. Routing groups then move on to their next member.

The verdict is the fingerprint detector (`lmfpd-sdk`) of
[KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint),
unchanged; this plugin adds the monitoring, quarantine and recovery around it.

![Lines grouped by provider (illustrative data)](docs/preview.png)

**Line monitoring**

- Tails Magpie's `usage.jsonl`, counts every request, and keeps per-line (provider/model)
  totals for each two-hour slot on disk.
- Time to first token, output speed, failures and cache hits follow the rules of
  Magpie's own usage page.
- A reply naming another model, a long-prompt cache that collapses, or TTFT or speed far
  off the seven-day baseline is an anomaly and triggers a fingerprint check; lines in use
  without anomalies are rechecked once a slot. Metrics only decide when to check; the
  fingerprint is the only verdict.
- A failing model is removed from the provider's account and key model lists, so no
  routing group or client reaches it; the provider is switched off only when nothing
  else would be left. Original lists are saved and restored exactly.
- A quarantined line is retested once a slot and restored when it passes; it can also be
  released by hand.
- macOS desktop notification on quarantine, on recovery, and when every member of a
  routing group is out.

**Lines page**

- The home page lists models by provider, or grouped by claimed model or by fingerprint.
- Every group and model has a seven-day status strip: normal, metric shift, API errors,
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
`/v1/magpie/admin/`, so it needs a gateway key with Magpie's `Admin` permission:

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
```

Fill these in under the settings button at the top right of the page:

| Field     | Meaning                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------- |
| API key   | The key probes use on the gateway; it must be allowed to call the checked provider/model              |
| Admin key | A gateway key with `Admin` permission, to read providers and write quarantines; one key may fill both |
| Port      | The page service port, `47388` by default                                                             |

Magpie's Bun host starts the plugin without your shell environment. The page saves
through Magpie's page API into the plugin's options (`plugins.json`) and Magpie restarts
the service with them, so the plugin declares no options for the JSON editor. When
running `bun start` on its own, `MAGPIE_FINGERPRINT_ADMIN_KEY`,
`MAGPIE_FINGERPRINT_API_KEY` and `MAGPIE_FINGERPRINT_PORT` work too. Keep the key
`local` when the plugin runs on the same machine. The shared default key cannot be
given management access; create a new one.

## Lines page

Four tabs sit at the top:

- **By provider**: each provider is a collapsible group of its models;
- **By target fingerprint**: lines grouped by the fingerprint they are judged against,
  each group opening to that line at every provider. Tier and date suffixes (`-max`,
  `-1017`, …) differ between vendors, so grouping by name would split one model; a line
  with several target fingerprints shows in each group;
- **Hidden**: see below;
- **Checks**: every line's check records, page by page.

Each model row has its name, state and actions on top, and below them:

- requests, failures, TTFT, output speed and cache hits over seven days and the two
  quarter hours last judged, last use and last check;
- the full-width seven-day status strip and uptime;
- the current slot's anomalies, quarantine and version suggestion.

Actions:

- **Fingerprint**: searchable, multi-select. The first time a line appears, the plugin
  looks its name up in the bank with tier and date suffixes removed and writes the result
  into its settings, exactly as a manual pick; from then on it is yours, and a newer bank
  does not move it. Clearing it matches again. A change rechecks at once;
- **Always watch**: recheck every slot even when no agent used it for seven days, and
  never hide it as inactive;
- **Quarantine on mismatch**: off means a mismatch only notifies;
- **Check**, **Release**, check records;
- **Hide**, set apart at the far right: one click turns it into **Hide line**, a second
  one hides; five seconds without it, or Esc, puts it back.

Check records are a table: time, line, trigger (anomaly / periodic / retest / manual /
settings), result, detected model with probability and runner-up, target fingerprint,
samples and duration, note. Twenty to a page with numbered pages; past page 1 the list is
pinned where page 1 was left, so new checks do not shift it, and the footer says how many
are newer, with a link back to page 1.

**Check all** on a group header queues every line in it that can be judged.

### Hidden lines

These lines sit in the **Hidden** tab, still viewable and usable, with the reason. In the
main list the hide button is a struck-out eye and asks first; in **Hidden** it is always
an open eye that shows at once:

| Reason            | Meaning                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| Hidden by hand    | Hidden from the model row or the provider header                                     |
| Provider off      | The provider is off in Magpie (not one the plugin switched off)                      |
| Undetectable      | A provider with only a decide endpoint and no chat/responses/anthropic one           |
| Gone from Magpie  | Seen in usage but no longer listed by the management API, such as routing-group rows |
| Unused for 7 days | No request or check for seven days, and not always watched                           |

Quarantined lines are never hidden.

Showing a line hidden by hand unhides it. Showing one hidden by itself (provider off,
unused for a week, …) marks it shown by hand, and it stays in the main list until hidden
again. Showing a provider group unhides the provider and shows all its lines; showing a
line hidden with its provider unhides the provider.

### Status strip

The strip covers seven days in two-hour slots aligned to even Shanghai hours; the
rightmost is the current slot. A slot shows its worst case:

| Color  | Meaning                                                                            |
| ------ | ---------------------------------------------------------------------------------- |
| Black  | Fingerprint mismatch, or quarantined during the slot                               |
| Red    | API errors: at least 3 failures and half of the requests or more (probes included) |
| Yellow | Metric shift: an anomaly recorded in the slot, or at least 2 failures and 10%      |
| Green  | Requests or a passing check, none of the above                                     |
| Gray   | No requests                                                                        |

The percentage is the share of green and yellow among slots with data. A group's
strip takes the worst line per slot and sums the counts. Hovering a slot shows its
span, requests and failures, probe requests, TTFT/speed/cache, checks and results,
anomalies and quarantine.

## Metrics

Metrics follow Magpie's usage page exactly (ported from `internal/usage` and
`speed_rank.go`):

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
them; the "last judged" figures are the two quarter hours the last anomaly check read, and
count agent traffic only (a
probe is a short prompt that never reads a cache, and would pull an idle line's cache
hits to nearly zero).

## Anomalies, checks and quarantine

**Anomalies**: the log is read every 2 seconds. A reply naming another model is judged
as soon as it is logged; the other figures once a quarter hour (:00, :15, :30, :45, 30
seconds after it so the requests that just ended are logged), on the quarter just past,
never twice. A request counts in the quarter it ended in, so one across the edge falls
in the next. The baseline is the seven days before, less the last three quarters and the
slots that had an anomaly, a quarantine or a mismatch. Any of these is an anomaly event
of the current two-hour slot:

- replies name another model than requested, and Magpie's usage ledger counts it as a
  swap too (aliases and relay renames are not);
- long-prompt (≥4096 tokens) cache hits: a baseline of 30% or more drops in the quarter
  under a quarter of it (and under 5%); needs 3 in the quarter and 10 baseline long prompts;
- median TTFT above 3× the baseline **two quarters running**;
- median output speed off the same way **two quarters running**: both under 0.6× or both
  above 1.6× the baseline;
- the last two need 10 samples a quarter and 30 in the baseline. A quarter short of 10
  reads the half hour ending with it; still short, that figure is not judged that quarter.

These numbers come from replaying all of this machine's usage (2026-11-05 to 12-12,
63,000 requests):

| Way                                                      | Evaluations | Anomaly slots (TTFT / speed / cache) |
| -------------------------------------------------------- | ----------- | ------------------------------------ |
| Old: last 30 minutes every 15 s, TTFT 2× once            | about 40k   | 62 / 30 / 72                         |
| New: once a quarter, TTFT 3× and speed both two in a row | 2951        | 15 / 19 / 32                         |

- No shorter window: on the busiest line (opendesign/deepseek-v4.1-flash) only half of
  5-minute windows have 10 TTFT samples, and on vxvxvx/gpt-6.2-sol-max only 5% have 10
  speed samples; at 15 minutes 62% and 27%, and a short quarter widens to the half hour;
- TTFT is noisy: at 2× with 10 samples a steady line crosses in about 10% of quarters,
  hence 3× two quarters running;
- a single quarter's speed crosses for 1–2% of quarters, two the same way about 0.3%;
  the real change on vxvxvx/gpt-6.2-sol-max around 12-08 (about 50–100 tok/s to
  240–580 tok/s) is still caught;
- a cache collapse misfires in about 0.3% of quarters and is the most direct sign of a
  new upstream, so one quarter is enough;
- failures only color the strip and never trigger a check.

**When to check**: each line gets at most one round per need per two-hour slot:

- an anomaly in the slot: one check after it;
- in use (a request in the last 10 minutes) or always watched: one recheck per slot;
- quarantined: one retest per slot, restored when it passes.

A round is three sampled requests. A probe error, a routing mismatch or a top
probability under 60% is no verdict and is retried at once, up to three rounds a slot;
after that it is recorded and waits for the next slot. Probe requests count in the
strip, so repeated failures turn the slot red.

**Verdict**: only a `scored` prediction that is one of the line's fingerprints passes;
`partial`, `unscorable`, `not_model` and a different prediction fail. Names compare
exactly after punctuation is normalized (`claude-opus-5.5` equals `claude-opus-5-5`, but
`deepseek-v4.1-flash` does not equal `deepseek-v4.1-flash-1017`). When the prediction is
another version of the same model, the page suggests adding it to the fingerprints but
never does so by itself.

**Quarantine** uses the finest grain the management API allows. For a provider with
several accounts or keys, every enabled key and every subscription account Magpie
reports gets its allow list narrowed to exclude the model; when nothing would be left,
the provider is switched off until 15 minutes past the next slot, so Magpie does not
turn it back on before the retest. Original allow lists are kept in
`monitor/incidents.json` and written back on a passing retest or **Release**. The
plugin lifts its own quarantine for the retest; a provider you had switched off is
never taken over or turned on.

Magpie's provider settings show the models you ticked, not per-account allow lists,
so a quarantined model still looks ticked there; the lines page is the authority.
Accounts or keys the management API cannot name are outside automatic quarantine.

**Notifications**: an `osascript` desktop notification on first quarantine, recovery,
manual release and an unquarantined mismatch; another when every member of a routing
group containing the line is out. `MAGPIE_FINGERPRINT_NOTIFY=off` turns them off.

## Data

Everything lives in `~/.config/magpie/fingerprint/monitor/` and is never pruned:

| File                   | Contents                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `slots/YYYY-MM.json`   | Per line and two-hour slot: requests, failures, probes, TTFT, speed, cache, anomalies |
| `checks/YYYY-MM.jsonl` | Every check in full                                                                   |
| `settings.json`        | Fingerprints, always watch, quarantine on mismatch, hidden or shown by hand           |
| `incidents.json`       | Current and past quarantines with the allow lists before them                         |

Per-request samples stay in memory for eight days as the baseline; slot totals are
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
are tracked; MIT SDK 0.2.0 is pinned under `vendor/lmfpd-sdk/`. Installing the
plugin and running the offline tests need no downloads; only rebuilding the UI
and type checking need the development dependencies. Builds use Bun 1.4.5;
rebuild and commit `dist/` after source changes.

```sh
bun run check     # typecheck, test, build
bun run rebuild   # the same from a lockfile install in an isolated copy
bun start
```

See [integration.md](integration.md) for gateway authentication, `magpie web`,
data files and shared listeners.

## Acknowledgements

- [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint): the fingerprint detection and page scaffolding this project was forked from.
- [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector): the numeric fingerprint method and reference bank.
- [mu-zi-lee/magpie-intelligence-check](https://github.com/mu-zi-lee/magpie-intelligence-check): ideas for line monitoring.
- [yetone/magpie](https://github.com/yetone/magpie): the gateway and plugin system.

MIT licensed. Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
