import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convert } from './prepare.mjs';
import { playRows, certificateRows, pairRows } from './full-evidence.mjs';
import { summarize } from './summary.mjs';

// In-memory fixtures only. Exercise the bridge to the existing 16,000-row contract.
const run = 'a14-abcdef1234567890';
const play = { marker: true, receipts: Array(1100).fill('applied'),
  timings: Array.from({ length: 1100 }, (_, j) => ({ index: j + 1, start_us: j * 2000,
    end_us: j * 2000 + (j < 100 ? 1999 : 100), result: 'applied' })) };
const cert = Array.from({ length: 100 }, (_, j) => ({ index: j + 1, round: 1,
  start_us: j * 1000, end_us: j * 1000 + 750, error: 'cert_untrusted' }));
const pairs = round => Array.from({ length: 1000 }, (_, j) => ({
  index: j + 1, seat: j % 2 + 1, alias: (round - 1) * 1000 + j + 1, before: 5 + j, after: 6 + j,
  repeat: 6 + j, viewBefore: j + 1, viewAfter: j + 2, viewRepeat: j + 2, commits: 1, extra: 0,
  result: 'applied', repeated: 'duplicate', original: 'applied',
}));

test('each stage fits the same plan without pooling clocks or reusing command aliases', () => {
  const observations = [1,2,3,4,5].flatMap(round => [
    ...playRows(run, round, play), ...certificateRows(run, round, cert), ...pairRows(run, round, pairs(round)),
  ]);
  const { files, problems } = convert(run, observations);
  assert.equal(observations.length, 16000);
  assert.deepEqual(problems, []);
  const result = summarize(files);
  assert.equal(result.play.p95_ms, .1);
  assert.equal(result.certificate.p50_ms, .75);
  assert.equal(result.dedup.blocked, 5000);
});

test('refuse missing timestamps, a wrong certificate failure and hidden state changes', () => {
  assert.throws(() => playRows(run, 1, { ...play, marker: false }));
  assert.throws(() => playRows(run, 1, { ...play, timings: play.timings.slice(1) }));
  assert.throws(() => certificateRows(run, 1, cert.with(2, { ...cert[2], error: 'timeout' })));
  for (const patch of [{ viewRepeat: 9 }, { extra: 1 }, { seat: 3 }, { original: 'rejected' }]) {
    const batch = pairs(1);
    Object.assign(batch[0], patch);
    assert.throws(() => pairRows(run, 1, batch));
  }
});
