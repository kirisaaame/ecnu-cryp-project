// The room and certificate client have independent monotonic clocks. Keep the
// endpoints and the per-round evidence separate until both processes stop.
import assert from 'node:assert/strict';
import { timingReader } from './timing.mjs';

export function playRows(run, round, { timings, receipts, marker }, smoke = false) {
  assert.equal(marker, true);
  const reader = timingReader();
  reader.observe('event=s9_timing version=1');
  for (const { index, start_us, end_us, result } of timings) {
    reader.observe(`event=s9_play seq=${index} start_us=${start_us} end_us=${end_us} result=${result}`);
  }
  return reader.finish(receipts, { smoke }).records.map(({ index, warmup, result, start_us, end_us }) => ({
    run, round, type: 'play', index, warmup, command: 'Q' + ((round - 1) * 2100 + index),
    result, start_us, end_us,
  }));
}

export function certificateRows(run, round, records) {
  assert.equal(records.length, 100);
  return records.map(({ round: localRound, index, error, start_us, end_us }, i) => {
    // Each invocation starts a fresh native client for a single group of 100.
    assert.ok(localRound === 1 && index === i + 1 && error === 'cert_untrusted');
    return { run, round, type: 'certificate', index, error, start_us, end_us,
      client: 'native', fixture: 1, fresh: true };
  });
}

export function pairRows(run, round, records, smoke = false) {
  const count = smoke ? 24 : 1000;
  assert.equal(records.length, count);
  let last = 0;
  return records.flatMap((pair, i) => {
    const { index, seat, alias, before, after, repeat, viewBefore, viewAfter, viewRepeat,
      result, repeated, original, commits, extra } = pair;
    assert.ok(index === i + 1 && alias === (round - 1) * count + index && [1, 2].includes(seat));
    assert.ok(result === 'applied' && repeated === 'duplicate' && original === result);
    assert.ok(commits === 1 && extra === 0 && before >= last && after === before + 1 && repeat === after);
    assert.ok([viewBefore, viewAfter, viewRepeat].every(Number.isSafeInteger)
      && viewBefore > 0 && viewAfter !== viewBefore && viewRepeat === viewAfter);
    last = repeat;
    const intent = (round - 1) * 2100 + 1100 + index;
    const shared = { run, round, index, command: 'Q' + intent, session: (round - 1) * 2 + seat, intent };
    return [
      { ...shared, type: 'unique', result, before, after, viewBefore, viewAfter },
      { ...shared, type: 'duplicate', result: repeated, original, before: after,
        after: repeat, viewBefore: viewAfter, viewAfter: viewRepeat },
    ];
  });
}
