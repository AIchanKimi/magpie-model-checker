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

- Tails `usage.jsonl` and watches only lines used in the last ten minutes; there is no
  global sweep.
- Latency, speed or failure-rate shifts trigger a fingerprint check; quiet lines are
  rechecked every 15 minutes. Metrics never decide anything on their own.
- Strict verdict: only a scored prediction of the claimed model passes.
- A failing model is removed from the provider's account and key model lists, so no
  routing group or client reaches it; the provider is switched off only when nothing
  else would be left. Original lists are saved and restored exactly.
- macOS desktop notification on quarantine, on recovery, and when every member of a
  routing group is out.
- Exponential-backoff retests from 30 minutes up to 6 hours; manual release on the page.

**Lines page**

- The home page lists models by provider, or grouped by claimed model or by fingerprint.
- Every group and model has a seven-day status strip and an uptime percentage.
- Per model: pick the fingerprint it must match, watch it always, choose quarantine or
  notify-only, and check it on the spot.
- The plugin keeps its own check history, shown per model and at the bottom of the page.

## Install

Install this repository from **Plugins**, or use the CLI. Requires a current
Magpie release with `page.service` support and Bun 1.4.2+:

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

Open **Model Checker** in the sidebar, or choose **Check lines** from a provider's
menu. A check sends three requests to the line and uses that provider's quota.

## Settings

The monitor is opt-in. It needs a gateway key with Magpie's `Admin` scope, because
quarantine writes go through `/v1/magpie/admin/`:

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
```

Fill in three fields in Magpie's plugin options, or in **Settings** at the top
right of the lines page:

| Option     | Meaning                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `apiKey`   | Gateway key the probes use; it must be allowed to request the checked provider/model           |
| `adminKey` | Gateway key with `Admin`, used to read providers and write quarantines; it can be the same key |
| `port`     | Port of the plugin's page service, `47388` by default                                          |

Magpie's Bun host starts the plugin without your shell's environment, so the keys
go in the plugin options. Saving from the page makes Magpie restart the service
with the new options. A standalone `bun start` also reads
`MAGPIE_FINGERPRINT_ADMIN_KEY`, `MAGPIE_FINGERPRINT_API_KEY` and
`MAGPIE_FINGERPRINT_PORT`. Keep the admin scope `local` while the plugin runs on
the same computer. The default shared key cannot be granted the management API;
create a new one.

## Lines page

The home page is every line. Each provider is a collapsible group of its models.
Switch to **By claimed model** (one model name across providers) or **By
fingerprint** (lines judged against the same reference model). Providers that are
off are hidden unless asked for; quarantined lines are always shown.

Each model row shows:

- its state: matches, quarantined, mismatch (kept on), check failed, not checked,
  no reference, queued or checking;
- time to first token, output speed, failure rate and cache hit rate, last use and
  the last check. Speed is counted as on Magpie's usage page: output tokens over the
  decode window, from the first output or reasoning to the end, without the wait
  before the first token; a reply held back and let go in one burst tells none;
- the seven-day status strip and uptime;
- settings on the right:
  - **Fingerprint**: _Auto_ strips tier or date suffixes from the model name and looks
    it up in the reference bank; type to filter and pick any reference model by hand
    instead. A change rechecks the line against the new fingerprint at once;
  - **Always watch**: recheck on schedule even when no agent uses it;
  - **Quarantine on mismatch**: off means a mismatch only notifies and Magpie is not
    changed;
- **Check**, **Release** and the line's check history. Each check records the
  fingerprint it was judged against, the prediction's probability and the
  runner-up, so jitter between close versions shows (such as
  `deepseek-v4.1-flash` and `deepseek-v4.1-flash-1017`).

Decision-only providers, the ones Magpie uses internally to judge routing and that
have no conversation endpoint, are not agent lines and are left off the page.

**Check all** on a group header queues every line in it that has a reference.

### Status strip

The strip covers the last seven days in two-hour slots aligned to Shanghai
time; the rightmost slot is the current one:

| Colour | Meaning                                                                                 |
| ------ | --------------------------------------------------------------------------------------- |
| Green  | Data, no quarantine, no failed check                                                    |
| Amber  | A check failed, a mismatch was kept on, or a quarantine covered less than half the slot |
| Red    | Quarantined for at least half the slot                                                  |
| Grey   | Before the line's first verdict; no data                                                |

The percentage is the share of the last seven days, since the first verdict, the
line was not quarantined. A group's strip merges its lines: red only when every
line with data was red, amber when any of them had trouble. Probe errors and
models missing from the reference bank are not verdicts and do not start uptime.

## Verdict and quarantine

The monitor tails `~/.config/magpie/usage.jsonl` (`MAGPIE_FINGERPRINT_USAGE` to
override), keeps five-minute buckets per provider/model line, and watches only
lines seen in the last ten minutes. A shift in time to first token, output speed
or failure rate triggers one fingerprint check, at least five minutes after the
previous one. One episode triggers one check: if the shift persists after it, the
line returns to the periodic schedule; only a shift that returns after more than
ten minutes away counts as new. Active lines, and lines set to always watch, are
rechecked every `MAGPIE_FINGERPRINT_CHECK_MINUTES` (15 by default). Metrics only schedule checks;
the fingerprint is the sole verdict. Only `scored` with a prediction of the claimed
model passes. `partial`, `unscorable`, `not_model`, a different prediction, or a
route mismatch fail.

Predictions are compared to the claimed model after punctuation normalisation,
otherwise exactly: `claude-opus-5.5` equals `claude-opus-5-5`, but
`deepseek-v4.1-flash` is not `deepseek-v4.1-flash-1017`. In _Auto_, a relay name
missing from the bank is retried without its trailing tier or date suffix
(`-max`, `-xhigh`, `-high`, `-medium`, `-low`, `-minimal`, `-thinking`, or an
eight-digit date), so `claude-opus-5-5-max` is judged as `claude-opus-5-5`. Pick a
reference by hand when the name does not match. Magpie logs probes as agent
`magpie`; the monitor excludes those rows of the probed line while the probe ran.

A failure is enforced at the finest grain the management API offers. For a
provider with several accounts or keys, every enabled key and every subscription
account Magpie reports has its allow list narrowed to exclude the model, so the
request cannot fall through to another seat. Only if nothing would be left is the
whole provider switched off, for the current cooldown plus 15 minutes, so Magpie
does not re-enable it before the retest. The original allow lists are stored in
`monitor/incidents.json` and written back verbatim on a passing retest or a manual
**Release**. Quarantines this plugin wrote are lifted for the retest; a provider
that was already off is never taken over or restored.

Magpie's provider settings show the models you ticked, not per-account allow
lists, so a quarantined model still looks ticked there; the lines page is the
source of truth. Accounts or keys the management API cannot name are out of scope
for automatic quarantine; the plugin only writes refs returned by `providers`.

The first quarantine raises an `osascript` desktop notification. If every member of
a routing group that contains the line is quarantined, a second notification
says the group has no usable line. `MAGPIE_FINGERPRINT_NOTIFY=off` disables
notifications. Cooldown starts at `MAGPIE_FINGERPRINT_QUARANTINE_MINUTES` (30 by
default) and backs off to six hours on repeated failures. A probe that fails to
run is not a verdict: the line keeps its state and only the retry moves.

The plugin changes no provider setting outside these management calls, and does
not check lines without a matching reference; those are listed as **No reference**.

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
