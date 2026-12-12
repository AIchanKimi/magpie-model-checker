# Magpie Model Checker

[简体中文](README.zh-CN.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector](https://github.com/Ikaleio/lm-detector)

Keep an eye on the models Magpie actually serves. The plugin follows the
provider/model lines your agents use, re-checks them by numeric response
fingerprint, and takes a line out of service through Magpie's management API
when the fingerprint does not match the model it claims to be. Routing groups
then move on to their next member.

Forked from [KaranocaVe/magpie-fingerprint](https://github.com/KaranocaVe/magpie-fingerprint),
whose fingerprint detector (`lmfpd-sdk`) is the verdict here; this fork adds the
monitoring and enforcement around it.

![Fingerprint workspace (explicit demo data)](docs/preview.png)

**Line monitoring**

- Tails `usage.jsonl` and watches only lines used in the last ten minutes.
- Latency, speed or failure-rate shifts trigger a fingerprint check; quiet lines are
  rechecked every 15 minutes. Metrics never decide anything on their own.
- Strict verdict: only a scored prediction of the claimed model passes.
- A failing model is removed from the provider's account and key model lists, so no
  routing group or client reaches it; the provider is switched off only when nothing
  else would be left. Original lists are saved and restored exactly.
- macOS desktop notification on quarantine, on recovery, and when every member of a
  routing group is out.
- Exponential-backoff retests from 30 minutes up to 6 hours; manual release on the page.

**Manual fingerprinting** (from upstream)

- Select up to 24 models across providers, with the same three challenges per batch.
- Reuse Magpie authentication and native endpoint metadata; optionally pin an account.
- Editable Codex CLI, Claude Code, OpenCode, Cline or Roo Code header presets.
- Ranked candidates, live sample counts, local history and JSON export.

## Install

Install this repository from **Plugins**, or use the CLI. Requires a current
Magpie release with `page.service` support and Bun 1.4.2+:

```sh
magpie plugin add github:AIchanKimi/magpie-model-checker
```

Open **Model Checker** in the sidebar, or choose **Fingerprint** from a provider's menu.
Starting a detection sends three requests per selected model and uses that provider's quota.

## Line monitoring

The monitor is opt-in. It needs a gateway key with Magpie's `Admin` scope, because
quarantine writes go through `/v1/magpie/admin/`:

```sh
magpie gateway-key add model-checker
magpie gateway-key admin <id> local
magpie plugin options <plugin name or path> '{"port":4388,"adminKey":"<the key>","apiKey":"<the key>"}'
```

Magpie's Bun host starts the plugin without your shell's environment, so the keys go
in the plugin options (`adminKey`, `apiKey`). A standalone `bun start` also reads
`MAGPIE_FINGERPRINT_ADMIN_KEY` / `MAGPIE_FINGERPRINT_API_KEY`. One key with `Admin`
may fill both; keep `local` unless the plugin runs on another machine. The default
sharing key cannot hold the management API, so make a new one. This plugin uses the
same default port as the upstream `page-fingerprint`; do not enable both.

The monitor tails `~/.config/magpie/usage.jsonl` (override with
`MAGPIE_FINGERPRINT_USAGE`). It keeps five-minute buckets per provider/model and
watches only lines seen in the last ten minutes. A latency, output-speed or
failure-rate shift triggers a fingerprint check after a five-minute debounce; quiet
active lines are checked every `MAGPIE_FINGERPRINT_CHECK_MINUTES` (default 15).
Metrics only choose _when_ to check. The fingerprint is the only verdict: `scored`
with the claimed model passes; `partial`, `unscorable`, `not_model`, a different
prediction, or a route mismatch all fail.

"The claimed model" is compared exactly after punctuation is normalized
(`claude-opus-5.5` equals `claude-opus-5-5`, but `deepseek-v4.1-flash` does not
equal `deepseek-v4.1-flash-1017`). A relay id the bank lacks is retried with its
trailing tier or date tag removed (`-max`, `-xhigh`, `-high`, `-medium`, `-low`,
`-minimal`, `-thinking`, an eight-digit date), so `claude-opus-5-5-max` is judged as
`claude-opus-5-5`; the page shows which model it judges against. Magpie logs probes
as agent `magpie`; the monitor drops those rows from a line's metrics by the line and
the time the probe ran. The probe's gateway key must be allowed to
request those provider/model ids; otherwise the probe reports an error and gives
no verdict.

A failing line is quarantined at the narrowest level the management API allows. If
the provider has several accounts or keys, every enabled key and every subscription
sign-in Magpie reports (`account.logins`) is narrowed to exclude that model, so a
second account cannot keep serving it. When excluding it would leave nothing served,
the whole provider is switched off for the current cooldown plus 15 minutes, so
Magpie never turns it back on before the retest. The original allow lists are
stored in `monitor/incidents.json`; a passing retest, or **Release** on the page,
writes them back exactly. Incidents owned by the plugin are lifted temporarily for
the retest; a provider the user had already switched off is never adopted or
restored.

An account or key the management API cannot name stays outside the automatic
quarantine: the plugin only writes the refs `providers` reports.

The first failure sends an `osascript` desktop notification. When every member of a
routing group reaching the failed line is quarantined, a second notification says
the group has no usable member. Set `MAGPIE_FINGERPRINT_NOTIFY=off` to silence both.
Cooldowns start at `MAGPIE_FINGERPRINT_QUARANTINE_MINUTES` (default 30) and back off
up to six hours while probes keep failing. A probe that cannot run is not a verdict:
the line stays as it was and the retry moves later.

The plugin does not install itself, edit Magpie's provider settings outside these
management calls, or monitor models that are absent from the reference bank. A line
whose model is not in the reference bank is listed but cannot be judged.

## Development

Run these commands from the repository root. Source, tests and the built
`dist/` assets are checked in. Installation and the offline tests do not need
package downloads: `vendor/lmfpd-sdk` pins the MIT SDK at 0.2.0. Only rebuilding
the UI and running the type checker require the development dependencies.
Direct build-tool versions are exact in `package.json`; `bun.lock` fixes the
complete dependency graph using `registry.npmjs.org`. Builds use Bun 1.4.5.
After a source change, rebuild and commit the resulting `dist/` files. The
`prepack` script rebuilds the package when preparing an npm archive.

This version incorporates the community plugin through
[`529929f`](https://github.com/magpie-community/plugins/commit/529929fd93432cbaf1e5e2d9a5cafb540383a733).

```sh
bun run rebuild
bun start
```

`rebuild` installs with `--frozen-lockfile --ignore-scripts` in an isolated
copy, runs typecheck/tests/build, and copies `dist/` back. This avoids Bun
resolving the parent monorepo's workspaces; its temporary directory is removed
on completion. In a standalone copy of this package, `bun install
--frozen-lockfile --registry https://registry.npmjs.org` and `bun run check`
produce the same build.

The plugin page service listens on `4388` by default and uses Magpie's gateway
at `http://127.0.0.1:3425`. The service checks the reference catalog when the
page opens and every 24 hours while it stays open. If the remote detector
version changed, the plugin downloads and installs the new snapshot in the
background. Without a cache, it downloads the initial snapshot. A failed
check or download leaves any usable cache available for detection. The
**Check for updates** button runs the check immediately. The default primary source is
`https://lm.ikale.io/data/`; its fallback is
`https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`. These hosts see the client's
IP address. Reference downloads carry no provider credentials, model ids,
prompts or replies. Only an explicitly started job sends sampling prompts
through the configured gateway. See [integration.md](integration.md) for gateway
authentication, `magpie web`, environment variables, local reference sources,
and the explicit `--demo` fixture.

## Scope and limits

The first release supports numeric fingerprinting. Each run retains its loaded
reference snapshot and records its `builtAt` value. The remote reference data
is not version-pinned or authenticated by a locally pinned hash; the fallback
uses `@latest`. Runs use three shared challenges per batch, bounded work, and
cancellation. It records proposed, observed, and failed evidence separately;
it does not prove provider identity, authenticate a model, or infer hidden
tokenizers. `--demo` runs an isolated illustrative workflow without model calls.

Magpie middleware and protocol adapters still apply. A changed actual provider/model
invalidates that target's aggregate score. Account pinning is optional; it does not
turn a routed channel into an upstream identity guarantee. Tokenizer probing is deferred.

MIT licensed. Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
