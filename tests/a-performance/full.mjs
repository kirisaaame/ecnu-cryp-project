// Run TC-M01..04 in schedule order. No resume mode, collection from existing
// sample directories or reroll of a single failed input.
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { launchRoom } from '../../server/desktop/room.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';
import { serveStatic } from '../../server/static.mjs';
import { drive } from './dedup-browser.mjs';
import { driveFixed, fixedRoom } from './fixed.mjs';
import { timingReader } from './timing.mjs';
import { buildProbe, probeCertificate } from './certificate-probe.mjs';
import { collect, prepare } from './prepare.mjs';
import { playRows, certificateRows, pairRows } from './full-evidence.mjs';

const smoke = process.argv.includes('--smoke');
const fixed = process.argv.includes('--fixed');
assert.equal(process.argv.length, 2 + Number(smoke) + Number(fixed));
const home = resolve('artifacts/a-performance');
mkdirSync(home, { recursive: true });
const dir = smoke ? mkdtempSync(join(home, 'smoke-')) : resolve(prepare());
console.log(dir);
const read = file => readFileSync(join(dir, file), 'utf8');
const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const append = (file, value) => appendFileSync(join(dir, file), JSON.stringify(value) + '\n');
const plan = smoke ? { run: 'smoke' } : JSON.parse(read('plan.json'));
const run = plan.run;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
if (!smoke) assert.ok(!plan.dirty && plan.rustc && plan.cargo, 'Use a clean commit and pinned toolchain');
const root = resolve('local-data/certs');
const normal = prepareCertificates(root, false), lab = prepareCertificates(root, true);
const roomExe = resolve(fixed ? process.env.SGL_BENCH_BINARY : 'target/release/sgl-room.exe');
const fixture = fixed && JSON.parse(readFileSync('tests/fixtures/F-NORMAL.json', 'utf8'));
const certificateServer = fixed ? stage => fixedRoom(roomExe, stage) : undefined;
const probe = buildProbe(dir, resolve(process.env.CARGO_TARGET_DIR || 'target'));
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const fingerprint = file => new X509Certificate(readFileSync(file)).fingerprint256;
function inputs() {
  return {
    room: hash(roomExe), probe: hash(probe), probeLock: hash(join(dir, 'Cargo.lock')),
    cargo: hash('Cargo.lock'), npm: hash('package-lock.json'),
    driver: hash(fixed ? 'tests/a-performance/fixed.mjs' : 'tests/a-performance/dedup-browser.mjs'),
    fixture: hash('tests/fixtures/F-NORMAL.json'),
    ca: fingerprint(join(normal, 'ca.pem')), leaf: fingerprint(join(normal, 'server.pem')),
    trustedCA: fingerprint(join(lab, 'trusted/ca.pem')),
    untrustedCA: fingerprint(join(lab, 'untrusted/ca.pem')),
    untrustedLeaf: fingerprint(join(lab, 'untrusted/server.pem')),
  };
}
const frozen = inputs();
assert.notEqual(frozen.trustedCA, frozen.untrustedCA);
function verifyInputs() {
  assert.deepEqual(inputs(), frozen, 'Build, certificate or driver changed');
  if (!smoke) {
    assert.equal(git('rev-parse', 'HEAD'), plan.commit);
    assert.equal(git('status', '--porcelain'), '', 'Source changed during sampling');
  }
}
const status = { run, smoke, valid: false, round: 0, stage: 'controls' };
function stage(name) {
  status.stage = name;
  console.log(new Date().toISOString(), status.round, name);
}
const observations = rows => {
  if (!smoke) for (const row of rows) append('observations.jsonl', row);
};

async function game(browsers, round, timed) {
  const [browser] = browsers;
  const label = timed ? 'play' : 'pairs';
  const count = smoke ? 24 : timed ? 1100 : 1000;
  const input = timingReader(), receipts = [], pairs = [];
  const trace = { round, label, clean: false, sockets: 0 };
  let fault;
  const room = fixed ? fixedRoom(roomExe, label, timed ? input : null) : launchRoom(undefined, timed ? { observeTiming(line) {
    try { input.observe(line); } catch (err) { fault ??= err; }
  } } : {});
  try {
    await room.wait();
    if (timed) assert.ok(input.enabled, 'Build sgl-room with --features s9-timing');
    if (fixed) {
      Object.assign(trace, timed ? { receipts } : { pairs });
      await driveFixed(browsers, room, trace, fixture.state.room_id, count, !timed);
    } else {
      const page = await browser.newPage();
      try {
        page.on('websocket', () => trace.sockets++);
        await page.goto('https://localhost:3000/frames');
        if (timed) {
          await page.exposeFunction('recordPlay', (index, result) => {
            assert.equal(index, receipts.length + 1);
            receipts.push(result);
          });
        } else {
          await page.exposeFunction('recordPair', pair => {
            assert.equal(pair.index, pairs.length + 1);
            pairs.push(pair);
          });
        }
        trace.game = await page.evaluate(drive, { round, count, playOnly: timed });
        const g = trace.game;
        assert.ok(!g.failure && g.round === round && g.count === count && g.connections === 2
          && g.battles > 1 && trace.sockets === 0, 'Incomplete QUIC game stage');
      } finally { await page.close(); }
    }
  } finally {
    trace.clean = await room.close();
    if (timed) Object.assign(trace, { marker: input.enabled, receipts, timings: input.records() });
    else trace.pairs = pairs;
    save(label + '-' + round + '.json', trace);
  }
  if (fault) throw fault;
  assert.ok(trace.clean, 'Room did not exit cleanly');
  if (timed) input.finish(receipts, { smoke });
  observations(timed ? playRows(run, round, trace, smoke) : pairRows(run, round, pairs, smoke));
}

try {
  assert.equal((await probeCertificate(probe, dir, 'trusted', 'control', undefined, certificateServer))[0].error, 'connected');
  assert.equal((await probeCertificate(probe, dir, 'untrusted', 'control', undefined, certificateServer))[0].error, 'cert_untrusted');
  const close = await serveStatic();
  try {
    async function runRounds(browsers) {
      if (fixed) assert.ok(browsers.length === 2 && browsers[0] !== browsers[1]);
      save('environment.json', { run, frozen, browser: browsers[0].version(), mode: 'headless',
        browserProcesses: browsers.length, workload: fixed ? 'F-NORMAL' : 'continuous',
        endpoint: '/game', transport: 'webtransport_quic', rules: 'coop-demo-v1', minSpacingMs: 55,
        clock: 'monotonic_us', client: 'native', resumption: false, earlyData: false });
      for (let round = 1; round <= (smoke ? 1 : 5); round++) {
        status.round = round;
        verifyInputs();
        stage('play');
        await game(browsers, round, true);
        stage('certificate');
        const rows = await probeCertificate(probe, dir, 'untrusted', 'round', 'certificate-' + round, certificateServer);
        observations(certificateRows(run, round, rows));
        stage('pairs');
        await game(browsers, round, false);
        verifyInputs();
        stage('round-complete');
      }
    }
    await withFirefox(first => fixed
      ? withFirefox(second => runRounds([first, second])) : runRounds([first]));
  } finally { await close(); }
  if (!smoke) {
    stage('collect');
    const summary = collect(dir);
    assert.equal(summary.samplesValid, true);
    status.rawHash = hash(join(dir, 'observations.jsonl'));
    status.scheduleHash = hash(join(dir, 'schedule.jsonl'));
  }
  status.valid = true;
} finally {
  save('status.json', status);
  console.log(JSON.stringify(status));
}
