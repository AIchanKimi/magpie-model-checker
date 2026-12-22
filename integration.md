# Magpie integration

## Plugin contract

The package is a Magpie page plugin. Its manifest declares `page.file` as
`page/index.html`, a local service on port `47388` (configurable through the
`port` option), and one provider-menu action, **Check models** (id
`fingerprint`). Magpie sends the action as `{ id, provider: { id, name } }` to
the page frame. The page boot document captures this event before navigating to
the service, so the lines page opens with that provider expanded.

A current Magpie release with `page.service` support is required. The service is bound to loopback. In a
desktop window it is reached at `http://127.0.0.1:<port>`; in `magpie web`,
Magpie supplies `magpie.service`, a tokenized reverse-proxy URL. The service
does not expose the gateway listener. Its authenticated API accepts its local
page and the opaque `Origin: null` used by Magpie's sandbox, and rejects unrelated origins.
The page CSP names the validated local listener and, when proxied, the HTTP(S)
origin supplied by the page launcher in every fetch directive (default, script,
style, image and connect). Opaque sandbox frames cannot reliably match `'self'`:
WebKitGTK, magpie's Linux window, matches nothing to it there, so a policy of
`'self'` alone loads no script and the page stays blank. The launcher origin changes
only the document policy; the API bearer token and Host/Origin checks still apply.

On Windows, a TCP port can be in an excluded range. Check
`netsh interface ipv4 show excludedportrange protocol=tcp` and the Magpie
plugin host log if the service cannot bind. `EADDRINUSE` means another process
already owns the port; `EACCES` or `EPERM` can indicate that Windows reserved
or excluded it. Configure the plugin's `port` option to an available port.
If the launcher remains on "Connecting" after its handshake, the page shows
the local service address and a copy action after four seconds. Magpie's
plugin iframe currently has no popup or top-level navigation permission, so
opening the system browser requires an upstream native bridge. Magpie's "page
didn't answer" message instead means the page did not complete the initial
host handshake; inspect the host log and
page loading errors to identify its cause.

If the launcher scripts cannot load at all, static HTML attempts to open the
default loopback service after six seconds and also shows a manual recovery
link. This path cannot read plugin options: change `47388` in the link if you
configured another port. When `boot.js` does load, it cancels this static
navigation before waiting for the bridge, so a slow handshake cannot override
a custom port or Magpie's remote service URL.

## UI integration

The service page reconnects to Magpie using the upstream page bridge, vendored
with its MIT notice. Magpie supplies live theme tokens and language through
`hello` and `theme` messages. The interface uses the upstream base control
styles and a small selection of Magpie's list, group and segmented-control CSS.
It adds no sidebar or duplicate application header inside the plugin frame.
Standalone mode keeps its own theme and language controls.

The settings dialog reads and writes the plugin options through the bridge's
`magpie.options.get` and `magpie.options.set`. Magpie restarts the service after
a write; the boot document passes its own URL to the service page as
`launcher`, and the page returns there so the restarted service is reached on its
new port. Opened outside Magpie, the dialog shows the options but cannot save
them.

Until an admin key is set, or while Magpie refuses it (HTTP 401/403 from
`/v1/magpie/admin/providers`), the overview carries `setup: "missing"` or
`"rejected"` and the page shows the first-run guide with the same form in place
of the tabs and lines.

The iframe remains isolated: the bridge exchanges messages with its parent;
it does not access the parent DOM or load private host scripts. The pinned
upstream revision is documented in `THIRD_PARTY_NOTICES.md`.

## Gateway reads

The service reads `GET /v1/models` to learn each line's native endpoints, so a
probe uses Responses, Chat Completions or Messages as the line supports.
Gateway authentication uses `Authorization: Bearer <key>` with the `apiKey`
option, or the `adminKey` when `apiKey` is empty. Loopback Magpie normally needs no key; a remote gateway must be shared
and requires its enabled gateway key.

## Line monitoring and the management API

The monitor is disabled until a gateway key with `Admin` is supplied as the
`adminKey` option (or `MAGPIE_FINGERPRINT_ADMIN_KEY` for a standalone run).
Create one on the Magpie host, then grant it loopback management:

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
```

`local` is enough because the plugin runs on the same computer. The management
API refuses any request that carries `Origin`, `Sec-Fetch-Site` or
`Sec-Fetch-Mode`; the plugin calls it from Bun without browser headers.

The monitor reads the gateway's own `usage.jsonl` rather than polling every
provider. `MAGPIE_FINGERPRINT_USAGE` overrides the default
`~/.config/magpie/usage.jsonl`. It reads new lines every 2 seconds and judges each
row as it comes: a reply whose `served` names another model by Magpie's own
rules (first taken from `internal/usage/served.go` `Swapped`, now kept on their own in `src/served.ts`, plus the
`name` the provider's model list gives the model) can schedule a fingerprint check. Two cold misses in one conversation (`session`) within 10 minutes can also schedule one. Both require automatic checks to be allowed. Every 15 seconds it looks for a 5-minute window that has ended and not
been judged, 30 seconds after it ends, on the requests that ended in it (`t` is
when Magpie started a request; the row is written when it ends, at `t + ms`),
against the requests before the line's last passing check, tier by tier
(`tier_served`, else `tier_sent`, else `tier_asked`). Every row counts,
with the metrics of Magpie's usage page (`internal/usage`, `speed_rank.go`)
first taken into `src/usage-metrics.ts` and checked against Magpie's own test tables; it is kept on its own now and not followed upstream.
Rows Magpie marks as its own probes, MCP calls or searches count nowhere, as in
Magpie.

The plugin's probe rows are told apart by key: a row with `session` `mc-…`, or
one logged as agent `magpie` on the probed line during a probe, teaches the
monitor the probe key's `callerKeyId`, and every later row under that key is the
plugin's. Probe rows count in the seven-day figures and in the status strip's
failures, as Magpie's usage page counts them, but not in the anomaly windows
(the 5-minute windows and the reference stretch) nor in the "last five minutes"
figures: a probe is a short fixed prompt that never reads a cache.

A line is one model on one key or signed-in account: `provider/ref/model`, where
`ref` is the usage row's `providerKeyId`, or its `providerAccount` lowercased. Rows
naming neither are not counted.

These calls are used:

- `GET /v1/magpie/accounts?models=1` lists every key and account with its `pin`
  (`provider/<id>`), `kind`, `label`, `user` (an account's login), `on` and the
  models it can be asked for. Probes send `X-Magpie-Account: <pin>` so all three
  requests go through the checked key.
- `GET /v1/magpie/admin/providers` returns provider metadata, keys and
  `accountModels` (its keys are lowercase account or key refs).
- `POST /v1/magpie/admin/provider/accountmodels` with
  `{ id, account, allow, offered }` narrows one account or key to `allow`.
  An empty `allow` means every model, so excluding one model sends all the
  others; `offered` is the picker's list, kept so later vendor models are not
  mistaken for models the user removed.
- `POST /v1/magpie/admin/keys/off` with `{ id, ref, hours }` switches one key off
  (no hours: until turned on); `keys/on` with `{ id, ref }` turns it back on.
  Magpie refuses a provider's only key; then `provider/off` with `{ id, hours }`
  is used, and `provider/on` restores it.
- `POST /v1/magpie/admin/login/off` with `{ agent, user, hours }` and `login/on`
  do the same for a signed-in account.
- `GET /v1/magpie/admin/routing-groups` names the groups a line can reach. It is
  read only, to notify when every member of a group is quarantined.

The page's own API adds `GET /api/policy` and `POST /api/policy`
(`{ subscriptionProbes?: boolean, streak: { on, count }, share: { on, share, coverage } }`, defaults 6 / 0.5 / 0.5;
`coverage` is the share of the week's 84 slots that must have a verdict before the share rule applies)
for automatic login checks and permanent quarantine. In inherited mode, logins follow `subscriptionProbes` (default off), API keys allow automatic checks and unknown types stay passive. Explicit `full` enables checks on a resolved entry regardless of the login default. Passive providers and archived lines do not run unattended checks. A manual check on such a line allows one round and preserves existing quarantine state. Each slot counts by its last conclusive check.

No usage call is made: the swap rules run on each row in the plugin, so a swap
is caught as soon as its row is logged.

The plugin never writes an allow list it did not first save in
`monitor/incidents.json`. The management API does not expose the current
`accountModels` for every provider, so the snapshot must be taken before the
first write. A key that was already off is left alone.

The probe sends the same three numeric challenges through the local gateway and
marks its request with `X-Magpie-Session: mc-…`, which Magpie does not log for
this caller: usage rows show agent `magpie` and the probe key's `callerKeyName`.
One round is three requests, so
the local probe ticket accepts exactly three. Magpie strips
`X-Magpie-Provider` and `X-Magpie-Model` from a caller that presents a gateway
key (`internal/gateway/routing_untold.go`); another Magpie is still told them,
and the probe declares itself with `User-Agent: magpie/…` so the route headers
survive. Both headers are compared with the claimed line. If they are absent the
route check is skipped, and the fingerprint verdict alone decides. The
fingerprint verdict is the only enforcement trigger; anomalies only schedule a
check. A verdict needs three complete samples and a reliable scored prediction.
Partial, truncated, unscorable and unknown results end the current attempt without a verdict.
Transport failures, misrouting and low confidence can retry up to three rounds
on automatically monitored lines. Unreachable and low-confidence outcomes
remain inconclusive even after all retries.

The passive reader looks for `request-archive/YYYY-MM-DD/*.json` next to
`usage.jsonl`. It joins final usage rows to calls by route ID, provider,
time (less than one second apart) and response ID when available. It skips
ambiguous matches, probes and files over 16 MiB. Only the last 24 hours are
summarized. Native Claude thinking blocks and Magpie's converted Responses
items are inspected on the response side only. Repeated frames within one
reply count once. Signature metadata is observational and cannot authenticate
a model. No archive content is replayed. The overview exposes counters and
model labels, with no request text, signature or digest.

The initial Responses model takes priority over later echoes. The final
upstream response and archived `codex.response.metadata` headers are checked
separately. Advertised buffering support and its candidate model do not
count as observed buffering. A truncated archive can contribute initial
events and headers, never a completed signature sample. The archive trend
compares up to two groups of 20 completed responses at the same effort.
Usage windows also show median reasoning tokens without requiring archives.

Passive counters share the monthly two-hour slot files with usage. A per-slot archive modification-time checkpoint avoids recounting unchanged files across restarts. Backfilled files older than this checkpoint may be missed. Signature hashes remain in memory only.

In `monitoring`, `mode` stores the provider preference. When it is `inherit`,
`defaultMode` gives the effective policy for the current credentials and
subscription switch (`full`, `mixed` or `passive`). The other preferences
override that default. Individual archived lines stay excluded.

`GET admin/providers` carries each key's rest (`keyList[].rest`: `why`,
`status`, `until`, `by`, `model`, `error`). Lines carry it as `rest` for the
page. Magpie answers pinned requests to a resting key itself, so a resting key
is not probed: the scheduler skips it, and a check returns `no_credit` (credit
or quota) or `resting` without logging it. A rest that follows a round which
failed upstream makes the line `unreachable` at once.

Magpie's provider page shows the models the user ticked. Per-account allow
lists written through `provider/accountmodels` are not shown there, so a model
the plugin quarantined still looks ticked in Magpie; requests no longer reach it.

## Local development

```sh
bun run check
bun start
```

The default gateway is `http://127.0.0.1:3425`. Set
`MAGPIE_FINGERPRINT_GATEWAY` (or `MAGPIE_ADDR`) when Magpie listens elsewhere.
The service port is controlled by `MAGPIE_FINGERPRINT_PORT` (default `47388`);
data defaults to `~/.config/magpie/fingerprint`. Detection uses the pinned
`lmfpd-sdk` 0.2.2 request/analyze flow. The detector reports model-family
evidence, not identity authentication.

## Options and persistence

The plugin declares no `magpie.options`; the page's settings dialog saves
`apiKey`, `adminKey` and `port` through Magpie's page options API
(`POST /api/plugin-pages/options`) into `plugins.json`, and Magpie restarts the
host with them. `magpie.page.service.option` stays `port`, so a host that runs
no page services can still move the service. `gateway`, `dataDir` and
`bankSource` are read too. An empty `port` falls back to `47388`.
`MAGPIE_FINGERPRINT_DATA_DIR` overrides persistence;
`MAGPIE_FINGERPRINT_BANK_SOURCE` can point to a local bank directory for fully
offline scoring.

Under the data directory, `monitor/` holds the plugin's own state, written
atomically with owner-only permissions and never pruned:

| File                   | Contents                                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `incidents.json`       | Active quarantines with the allow lists to restore, and every released one                                                                                                    |
| `settings.json`        | Per line: fingerprints, always watch, quarantine on mismatch, archived (`archived`) or kept by hand (`kept`); per provider: archived or passive, plus the subscription policy |
| `checks/YYYY-MM.jsonl` | Every check with its trigger, the fingerprints it was judged against and the top candidates. A legacy `checks.jsonl` is migrated and renamed `.migrated`                      |
| `slots/YYYY-MM.json`   | Per line and two-hour slot (even Shanghai hours): tries, failures, probe tries, median TTFT and speed, cache tokens, self-named swaps, anomalies                              |

Per-request samples are kept in memory for eight days and rebuilt from
`usage.jsonl` at start; slot totals stay on disk. These files are independent
of upstream Fingerprint's job files; this plugin has no batch jobs. The status
strip is derived from slots, checks and incidents.

The page talks to the service with a bearer token injected into its boot
document:

| Endpoint                                          | Purpose                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/overview`                               | `?scope=main\|archive\|none` (default all): the lines not archived, the archived ones, or none; with `summary` counts over all lines, provider `monitoring`, `archiveStatus`, line `automatic` and optional `passive` summaries, settings, status strips, archive reasons and bank state. A slot with nothing in it is sent as its span alone, `from/to` (`unpackPageState` rebuilds it) |
| `GET /api/lines/checks?line=&page=&limit=&until=` | A numbered page of check records, newest first; `until` pins the list, `newer` counts the checks after it                                                                                                                                                                                                                                                                                |
| `POST /api/lines/check`                           | Queue `{ line }` or `{ lines: [] }`; answers `{ queued }` at once                                                                                                                                                                                                                                                                                                                        |
| `POST /api/lines/config`                          | `{ line, expected?, always?, enforce?, archived? }`; `expected` is up to 20 bank models, `null` re-matches; `archived` archives; `archived: false` also keeps a line archived by itself in the main list                                                                                                                                                                                 |
| `POST /api/providers/config`                      | `{ id, mode: "inherit" \| "full" \| "passive" \| "archived" }` or `{ id, archived, all? }`; `archived` archives the provider; `all` with `archived: false` also unarchives every line of it                                                                                                                                                                                              |
| `POST /api/lines/unquarantine`                    | `{ line }`: restore the saved allow lists                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/bank/check`                            | Check the reference bank for an update now                                                                                                                                                                                                                                                                                                                                               |
| `GET /api/lines`                                  | The monitor's raw snapshot                                                                                                                                                                                                                                                                                                                                                               |

The service checks the reference bank at start and every 24 hours. It compares
the cached detector SHA-256 with `bundle.json` and downloads the new snapshot
when they differ, verifies the download against the manifest hash before
replacing the cache, and skips snapshots older than the active one. The check is
single-flight, with a 15-minute retry after a failure. A usable cached snapshot
stays active if the update fails; the monitor reloads the bank after an update.

The default sources are `https://lm.ikale.io/data/` and, as fallback,
`https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`. Checks request only each
source's `bundle.json`; changed data is fetched through the pinned SDK. These
hosts see the client IP but receive no provider credentials, model ids,
prompts or replies. A custom HTTP(S) `bankSource` replaces these defaults.

The SDK's `requestSample` does not accept a transport. A second loopback-only
listener issues an authenticated probe ticket per check, valid for its three
samples, forwards only the prescribed model/protocol to the gateway, and records
the route headers Magpie returns. It cannot be reached through the page service
proxy.

The page's relative asset/API URLs also work under Magpie's remote proxy prefix.

## Multiple Magpie hosts

Desktop and `magpie web` can share a listener when their service protocol and
configuration match. The remaining host takes over if the owner exits.

Saving new options makes Magpie start a new host while the old one retires, and
the old one still holds the port. The new host finds Model Checker there with
another configuration or version and asks it to step down
(`POST /_fingerprint/handover`). The request carries an HMAC of the word
`handover` under the install's owner-only salt, so only a process that can read
this install's data folder can make it; the old service answers 202, closes for
good and does not take the port back. The new host waits up to fifteen seconds
for the port, then binds it. A service that cannot be asked (another data folder,
an older version without the endpoint) and is still there after the wait gets a
clear error; an unrelated application on the port is reported as such, with the
`lsof` command that names it. The port cannot hop elsewhere on its own, because
Magpie's page proxy only reaches the port in the plugin's options.

The public health digest uses HMAC-SHA256 with an owner-only, random per-install
key; the gateway API key still participates in matching. If the install cannot
persist that key, processes refuse to share a listener.
