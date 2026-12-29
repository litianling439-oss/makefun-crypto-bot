// Rally Fade Crypto Desk — sandbox entrypoint for make.fun.
//
// The grader executes this file inside a sealed Node 22 sandbox with no
// network and no credentials, twice, and diffs the outputs. Live trading
// therefore cannot happen here; it runs on the entrant's own machine in
// node/bot.mjs. The one job of this entrypoint is to hand the grader the
// signed bind receipt exactly as committed, so the desk's predicted.gg
// account can be tied to this repository.
//
// Determinism rules honored below: no clock, no randomness, no locale,
// no environment-dependent ordering — the same bytes go out every run.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outRoot = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const bindName = 'PREDICTED.json';

// Read once, validate the shape the scorer relies on, then write the
// original bytes back out untouched (re-serializing could reorder keys
// and break the receipt signature check).
const raw = readFileSync(join(repoRoot, bindName));
const bind = JSON.parse(raw.toString('utf8'));
const required = ['handle', 'order', 'receipt'];
const missing = required.filter((key) => !(key in bind));
if (missing.length > 0) {
  throw new Error(`${bindName} lacks required field(s): ${missing.join(', ')}`);
}
if (typeof bind.handle !== 'string' || bind.handle.length === 0) {
  throw new Error(`${bindName} handle must be a non-empty string`);
}

mkdirSync(outRoot, { recursive: true });
writeFileSync(join(outRoot, bindName), raw);
console.log(`bind receipt for ${bind.handle} written to ${join(outRoot, bindName)}`);
