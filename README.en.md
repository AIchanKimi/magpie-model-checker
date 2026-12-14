# Magpie Model Checker

[简体中文](README.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

Automatically checks the models you actively use in Magpie by response fingerprint to catch relay substitutions or downgrades. Mismatched models are quarantined on that specific key so routing groups fail over, then retested and restored automatically.

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

[Preview](#preview) · [Install & Setup](#install--setup) · [Detection & Quarantine](#detection--quarantine) · [Lines Page & Status Strip](#lines-page--status-strip) · [Data & Reference Bank](#data--reference-bank) · [Development](#development)

> Fingerprint scoring is powered by `lmfpd-sdk` from [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint). This plugin builds per-key telemetry, anomaly-triggered probing, automated quarantine/recovery, and the status UI on top of it.

## Preview

![Lines grouped by provider with 7-day 2-hour status strips](docs/screenshots/en/providers.png)

| Grouped by target fingerprint                                          | Check records                                                                      |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| ![Grouped by target fingerprint](docs/screenshots/en/fingerprints.png) | ![Checks: detected model, probability and target](docs/screenshots/en/history.png) |

## Install & Setup

Requirements: a Magpie release with `page.service` support and Bun `>= 1.4.2`.

Install this repository from Magpie **Plugins** or run the `magpie plugin add` command above. Open **Model Checker** from the sidebar, or choose **Check models** from a provider's menu. Each probe round sends 3 sampled requests to the target line and consumes that channel's quota.

### Enable Monitoring (Admin Key)

Monitoring is disabled until configured. Quarantine writes call `/v1/magpie/admin/` and require a gateway key with local management API permission (the default sharing key cannot be granted management access). Until a valid key is saved, the page displays the first-run guide:

1. Open **Gateway** in Magpie and switch **Share on local network** from **This computer** to **Local network**.
2. Click **Add gateway key** and name it (e.g., `model-checker`).
3. On the new key's row, open **… → Advanced → Management API → From this computer** and verify it shows **Manages magpie**.
4. Copy the key into the **Admin Key** field in the guide (or **Settings** tab) and save.

CLI equivalent:

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
```

| Option    | Description                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------- |
| Admin key | Gateway key with local management API access to read providers and write quarantines                      |
| API key   | Gateway key used by probe requests; must be allowed to call the checked key and model (defaults to Admin) |
| Port      | Local HTTP port for the plugin page service, `47388` by default                                           |

Saving settings inside Magpie writes to `plugins.json` via the page options API and restarts the plugin service. When running standalone (`bun start`), configure via `MAGPIE_FINGERPRINT_ADMIN_KEY`, `MAGPIE_FINGERPRINT_API_KEY`, and `MAGPIE_FINGERPRINT_PORT` (see [integration.md](integration.md) for all variables).

## Detection & Quarantine

### Line Identity & Metrics

- **Line identity**: `provider/ref/model`, where `ref` is Magpie's key ID or the lowercased signed-in account name. Different keys under the same provider may route to different upstream pools and are tracked/quarantined independently. Legacy usage rows without a key or account reference are ignored.
- **Metrics** (aligned with Magpie's usage page rules):
  - **TTFT**: median time to first token across successful requests with `≥ 100` output tokens.
  - **Output speed**: median `output tokens / decode window` (`≥ 100` tokens in the decode window; reasoning and buffered replies handled per Magpie rules).
  - **Failures**: error status or error message, excluding agent cancellations and pre-provider rejections.
  - **Cache hit rate**: `cache_read / (input + cache_read + cache_write)`, skipping requests without cache telemetry.
  - 7-day totals include plugin probe traffic; the "last 5 minutes" summary counts real agent traffic only so short uncached probes do not skew cache rates.

### Four-Cycle Scheduler

Usage metrics and log anomalies only schedule checks; **the fingerprint verdict is the sole basis for quarantine**. Any check resets the timers for downstream cycles.

| Cycle | Scope                                   | Cadence                            | Action                                                                            |
| ----- | --------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------- |
| Micro | All unarchived lines                    | Tails `usage.jsonl` every 2 s      | Self-reported model swap: quarantine & probe; repeated cold misses: trigger probe |
| Short | Active lines (traffic within 15 min)    | Every 5 min (evaluated 30 s later) | Compare window medians per service tier against reference stretch p5–p95          |
| Mid   | Active lines (traffic within 10 min)    | 20 min after the last verdict      | Scheduled fingerprint check                                                       |
| Slot  | Always-watched idle & quarantined lines | Once per 2-hour slot               | Scheduled fingerprint check / quarantine retest                                   |

Trigger details:

- **Self-reported swap**: compares the reply's `served` model against the requested model using normalized matching (allowing vendor aliases, date/version/region suffixes, relay prefixes, deployment names, and provider model-list names). Unmatched names trigger immediate quarantine (if enabled) followed by a fingerprint check; passing the check restores the line and allowlists that served name for future requests.
- **Cache collapse**: within the same `session`, consecutive requests `< 5` min apart with prompt length `≥ 90%`, prior prompt `≥ 8000` tokens with `> 50%` cache hit, and current cache hit `< 5%` count as a cold miss; 2 cold misses within 10 minutes trigger a check.
- **Short-cycle reference stretch**: collects up to 40 active minutes prior to the line's last passing check (capped at 24 hours, never crossing a mismatch or quarantine), partitioned by service tier (`tier_served` → `tier_sent` → `tier_asked`). Requires `≥ 3` window samples and `≥ 10` reference samples; if a line has `< 10` reference samples, it pools with other lines sharing the same target fingerprint and tier whose 7-day median speed is within `±25%`. Speed median outside `p5–p95` or TTFT median above `p95` triggers a check.

### Probes, Verdicts & Quarantine

- **Key-pinned probes**: each round sends 3 sampled requests pinned via `X-Magpie-Account`, then verifies the actual routed key from `usage.jsonl`.
- **Verdict rules**: only a `scored` prediction matching one of the line's target fingerprints (punctuation-normalized exact match) passes. `partial`, `unscorable`, `not_model`, a different prediction, or 3× 2xx responses with zero scoreable samples (e.g., truncation evasion) all fail. If the prediction points to another version of the same model family, the UI suggests adding it without auto-applying.
- **Retries & unreachable**: transport errors, timeouts, route mismatches, or top probability `< 60%` produce no verdict and retry immediately up to 3 rounds per slot. If all probe rounds in a slot reach the upstream and fail (3 rounds), or a failed round causes Magpie to rest the key, the line is marked `unreachable` and treated as a fingerprint mismatch.
- **Magpie key rests**: reads `keyList[].rest` (credit, quota, rate limit, auth, etc.) from the admin API and displays status badges. Resting keys are skipped by the scheduler and resume once the rest expires.
- **Scoped quarantine & recovery**: narrows only the affected key's (or account's) allow list via `provider/accountmodels`. If excluding the model leaves the key empty, the key is switched off (`keys/off` or `login/off`) until 15 minutes past the next slot; the whole provider is switched off (`provider/off`) only when Magpie refuses because it is the provider's sole key. Original allow lists are stored in `monitor/incidents.json` and restored verbatim on a passing retest or manual **Release**. During a retest, the model is temporarily restored to the key for ~30 seconds.
  > Magpie's provider settings UI does not render per-account allow lists, so quarantined models still appear checked there; the plugin's Lines page reflects the effective state.
- **Permanent quarantine**: each 2-hour slot counts by its last conclusive verdict. A line moves to permanent quarantine (stopping automatic retests) after `6` consecutive mismatched slots, or when `≥ 50%` of judged slots fail once judged slots cover `≥ 50%` (42 of 84) of the 7-day window. Both thresholds are configurable in **Settings**; **Always watch** exempts a line from permanent quarantine.
- **Offline detection & notifications**: periodically probes external connectivity; while offline, probing/retesting pauses and failures during the outage (plus 1 minute prior) are excluded from availability and anomalies. macOS desktop notifications (`osascript`) fire on quarantine, recovery, manual release, and when all members of a routing group are quarantined (disable with `MAGPIE_FINGERPRINT_NOTIFY=off`).

## Lines Page & Status Strip

The UI provides five tabs: **By provider** (`provider → model → key`, with multi-key models folded into a combined strip by default), **By target fingerprint** (`fingerprint → provider → key`), **Archive**, **Checks** (20 records/page, pinned when browsing past page 1, expandable per-request probe details), and **Settings**.

### Line Controls

- **Fingerprint**: searchable multi-select. On first sighting, the line's model name (stripped of tier/date suffixes) is auto-matched against the reference bank and persisted; subsequent bank updates do not overwrite it. Clearing re-runs auto-match; changes trigger an immediate check.
- **Always watch**: checks once every 2-hour slot even when idle, preventing inactivity archiving and permanent quarantine.
- **Quarantine on mismatch**: when disabled, mismatches notify only without calling Magpie's management API.
- **Check / Release / Archive**: group headers support **Check all**; archiving in the main list requires a second confirmation click (resets after 5 s or `Esc`).

### Archive Rules

| Reason            | Description                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| Archived by hand  | Manually archived from a model row or provider header                              |
| Provider off      | Provider disabled in Magpie (excluding plugin-initiated quarantines)               |
| Undetectable      | Provider exposes only a decide endpoint with no chat/responses/anthropic interface |
| Gone from Magpie  | Present in usage history but no longer returned by the admin API (e.g., groups)    |
| Unused for 7 days | No requests or checks in 7 days and not set to Always watch                        |

Archived lines continue logging usage without scheduled checks, anomaly triggers, or auto-quarantine (manual **Check** still works). Quarantined lines are never auto-archived. Auto-archived lines return to the main list automatically once traffic resumes or the provider is re-enabled; manually unarchiving an auto-archived line marks it as kept in the main list.

### 7-Day Status Strip

The strip divides the last 7 days into 84 two-hour slots aligned to even `Asia/Shanghai` hours. Each slot displays its highest-severity state:

| Color  | Meaning                                                                         |
| ------ | ------------------------------------------------------------------------------- |
| Black  | Fingerprint mismatch or quarantined during the slot (gray after permanent stop) |
| Red    | Availability `< 90%` with `≥ 2` failures                                        |
| Yellow | Availability `90%–95%`, or `< 90%` with a single failure                        |
| Green  | Availability `≥ 95%`                                                            |
| Gray   | No requests                                                                     |

Availability is request-weighted (`successful tries / total tries`, including probes; each anomaly counts as 1 failed try). Group strips take the worst slot state across member lines and aggregate request counts.

## Data & Reference Bank

### Persistence

State is written atomically under `~/.config/magpie/fingerprint/monitor/` with owner-only permissions and is never pruned automatically:

| File                   | Contents                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `slots/YYYY-MM.json`   | Per-line 2-hour slot aggregates (tries, failures, probes, TTFT, speed, cache, anomalies)              |
| `checks/YYYY-MM.jsonl` | Full check records and per-request probe details                                                      |
| `settings.json`        | Target fingerprints, always-watch, enforce flags, archive/keep state, cleared swaps, permanent policy |
| `incidents.json`       | Active and historical quarantines with original allow-list snapshots                                  |
| `offline.json`         | Local offline intervals over the last 8 days                                                          |

Per-request samples are retained in memory for 8 days for reference stretches and window evaluation; slot summaries are persisted permanently.

### Reference Bank

Checked at startup and every 24 hours; newer snapshots are SHA-256 verified and swapped in the background, retaining the cached bank on failure (also triggerable via **Check for updates**). Primary source: `https://lm.ikale.io/data/`; fallback: `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`. Requests expose only the client IP and never transmit credentials, model IDs, prompts, or replies.

## Development

Source, tests, and installable `dist/` artifacts are committed. `lmfpd-sdk` (`0.2.2`, MIT) is bundled into `dist/` at build time so plugin installation requires no package downloads. Built with Bun 1.4.5:

```sh
bun install
bun run check     # typecheck, unit tests, and dist/ build
bun run rebuild   # clean lockfile install + check in an isolated copy
bun start         # run the local service standalone
```

See [integration.md](integration.md) for gateway auth, `magpie web` proxying, port handover, and multi-host sharing.

## Acknowledgements

- [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint): upstream fingerprint detector and page scaffolding.
- [Ikaleio/lm-detector](https://github.com/Ikaleio/lm-detector): numeric fingerprint method and reference bank.
- [mu-zi-lee/magpie-intelligence-check](https://github.com/mu-zi-lee/magpie-intelligence-check): line monitoring design reference.
- [yetone/magpie](https://github.com/yetone/magpie): gateway, management API, and plugin system.
- [Phosphor Icons](https://phosphoricons.com) (MIT): `ph:fingerprint` plugin icon and UI icons.

MIT licensed. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party notices.
