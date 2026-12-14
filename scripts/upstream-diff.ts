/**
 * Lists the Magpie commits that touched a file this plugin ported or relies on
 * since the revision the port was taken from, so a reviewer knows what to
 * carry over. Read-only: it never edits the plugin.
 *
 *   bun scripts/upstream-diff.ts [path to a yetone/magpie checkout] [--patch]
 *
 * Exits 1 when upstream moved, so a scheduled job can open an issue.
 */
import { spawnSync } from 'node:child_process';

/** The magpie revision the ported files below were last brought in step with. */
export const BASE = '77d425a';

/** Upstream file → the plugin file that follows it. */
export const PORTED: Record<string, string> = {
  'internal/usage/served.go': 'src/served.ts',
  'internal/provider/antigravity_models.go': 'src/served.ts',
  'internal/sessions/antigravity_app.go': 'src/served.ts',
  'internal/usage/ledger.go': 'src/usage-metrics.ts',
  'internal/usage/usage.go': 'src/usage-metrics.ts',
  'internal/usage/probes.go': 'src/usage-metrics.ts',
  'internal/usage/speed_rank.go': 'src/usage-metrics.ts',
  'internal/gateway/routing_untold.go': 'src/probe.ts',
  'internal/gateway/admin.go': 'src/magpie-admin.ts',
  'internal/gui/admin.go': 'src/magpie-admin.ts',
};

function git(dir: string, args: string[]) {
  const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr.trim() || `git ${args.join(' ')} failed`);
  return run.stdout.trim();
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const patch = args.includes('--patch');
  const dir = args.find((arg) => !arg.startsWith('--')) ?? '../magpie';
  const head = git(dir, ['log', '-1', '--format=%h %cs']);
  console.log(`magpie ${head}, ported at ${BASE}\n`);
  let moved = 0;
  for (const [file, ours] of Object.entries(PORTED)) {
    const log = git(dir, ['log', '--oneline', `${BASE}..HEAD`, '--', file]);
    if (!log) continue;
    moved++;
    console.log(`## ${file} → ${ours}\n${log}\n`);
    if (patch) console.log(git(dir, ['diff', `${BASE}..HEAD`, '--', file]) + '\n');
  }
  if (!moved) console.log('No ported file changed upstream.');
  process.exit(moved ? 1 : 0);
}
