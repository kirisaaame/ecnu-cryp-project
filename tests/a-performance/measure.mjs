// Separate TC-M02 rehearsal. Never append this file to an official S9 run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildProbe, probeCertificate } from './certificate-probe.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';
import { percentile } from './summary.mjs';

const home = resolve('artifacts/a-performance');
mkdirSync(home, { recursive: true });
const dir = mkdtempSync(join(home, 'cert-only-'));
console.log(dir);
const lab = prepareCertificates(resolve('local-data/certs'), true);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const binary = buildProbe(dir);
const meta = {
  scope: 'TC-M02 independent rehearsal', client: 'native', recovery: false,
  server: hash('target/release/sgl-room.exe'), probe: hash(binary), lock: hash('Cargo.lock'),
  ca: hash(join(lab, 'trusted/ca.pem')), leaf: hash(join(lab, 'untrusted/server.pem')),
};
writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { flag: 'wx' });

const run = (fixture, mode) => probeCertificate(binary, dir, fixture, mode);

assert.equal((await run('trusted', 'control'))[0].error, 'connected');
assert.equal((await run('untrusted', 'control'))[0].error, 'cert_untrusted');
const rows = await run('untrusted', 'sample');
const rounds = Array.from({length: 5}, (_, i) => {
  const group = rows.filter(r => r.round === i + 1);
  const times = group.filter(r => r.error === 'cert_untrusted').map(r => r.end_us - r.start_us);
  return { round: i + 1, confirmed: times.length, missing: group.length - times.length,
    p50_ms: times.length === 100 ? percentile(times, 0.50) / 1000 : null,
    p95_ms: times.length === 100 ? percentile(times, 0.95) / 1000 : null };
});
const valid = rounds.every(r => !r.missing);
const median = name => valid ? percentile(rounds.map(r => r[name]), 0.50) : null;
const result = { valid, rounds, median_p50_ms: median('p50_ms'), median_p95_ms: median('p95_ms') };
writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
console.log(JSON.stringify(result));
if (!valid) process.exitCode = 1;
