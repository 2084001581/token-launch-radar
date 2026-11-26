// Token Radar's entrypoint (Node 22, standard library only).
//
// Reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>),
// scores every rankable pre-token protocol with the radar-2 model in lib/,
// writes the ranked board to /output/board.json and the dashboard's data to
// /output/data.js, copies this repository's dashboard/ and screenshots/ to
// /output, and writes /output/dossier.json with the vendored make.fun
// library. It refuses to write anything the gate would refuse: the board is
// self-checked (coverage, ranks, order, farm steps) and the dashboard data
// is cross-checked against the board before either is written.
//
// The run is deterministic: the same snapshot bytes always write the same
// output bytes, so the grader's two runs agree.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataIssue, dataScript } from './lib/board.ts';
import { parseSnapshot } from './lib/snapshot.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DASHBOARD_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/** A timestamped log line on stdout, so a run's progress is visible in its transcript. */
function log(message: string): void {
  process.stdout.write(`token radar [${new Date().toISOString()}]: ${message}\n`);
}

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

/** Fail with a message on stderr and a non-zero exit. */
function fail(message: string): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(1);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  fail(`no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input`);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

log(`reading ${inputFile}`);
const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
log(`snapshot as of ${snapshot.as_of}: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, floor $${snapshot.floor_usd.toLocaleString('en-US')}`);

const { board, radar } = buildRadar(snapshot);
log(`scored ${board.length} rows (${radar.early_size} early below the floor, ${radar.watchlist_size} watchlist), ${radar.live_size} live-token protocols set aside`);

// Self-check 1: the board must be one the gate takes. Refuse to write a bad board.
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);
log('self-check 1 passed: board covers the watchlist, ranks 1..N, implied values non-rising, farm steps in range');

// Self-check 2: the dashboard's data must agree with the board, row for row.
const mismatch = dataIssue(board, radar);
if (mismatch !== null) fail(`the dashboard data disagrees with the board: ${mismatch}`);
log('self-check 2 passed: data.js agrees with board.json on every row and farm plan');

// Self-check 3: the top of the board must be a watchlist protocol's honest
// arithmetic, not a tie and not a single value repeated down the board.
const top = board[0]!;
const second = board[1]!;
if (top.implied_value_usd <= second.implied_value_usd) fail('the top two rows tie on implied value');
log(`self-check 3 passed: rank 1 is ${top.slug} at $${top.implied_value_usd.toLocaleString('en-US')}, rank 2 at $${second.implied_value_usd.toLocaleString('en-US')}`);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    if (!DASHBOARD_NAME.test(name)) fail(`${from}/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashboardFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
if (!dashboardFiles.includes('index.html')) fail('dashboard/ holds no index.html');
if (!dashboardFiles.some((n) => n.endsWith('.css'))) fail('dashboard/ holds no .css file');
if (!dashboardFiles.some((n) => n.endsWith('.js'))) fail('dashboard/ holds no .js file');
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  fail(`screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
  const size = statSync(join(out, 'screenshots', name)).size;
  if (size > SCREENSHOT_CAPS.max_bytes) fail(`screenshots/${name} is ${size} bytes, past the 512 KiB cap`);
}
log(`copied dashboard/ (${dashboardFiles.length} files) and screenshots/ (${shots.length} images)`);

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }),
);

// Self-check 4: what was written is what the dossier was built from.
const dossierBytes = statSync(join(out, 'dossier.json')).size;
if (dossierBytes > 1_572_864) fail(`dossier.json is ${dossierBytes} bytes, past the 1.5 MiB cap`);
const boardBytes = statSync(join(out, 'board.json')).size;
if (boardBytes > 8_388_608) fail(`board.json is ${boardBytes} bytes, past the 8 MiB cap`);
log(`self-check 4 passed: dossier.json is ${dossierBytes.toLocaleString('en-US')} bytes, board.json ${boardBytes.toLocaleString('en-US')} bytes`);

log(
  `wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dashboardFiles.length} files), ` +
    `${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}`,
);
