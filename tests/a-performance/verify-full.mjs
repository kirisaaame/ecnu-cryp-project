// Reconstruct the ordered observations from per-stage evidence, independently
// of the collector's status bit. No browser, server, certificates or Git required.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { convert, schedule } from './prepare.mjs';
import { summarize } from './summary.mjs';
import { playRows, certificateRows, pairRows } from './full-evidence.mjs';

export function verifyResets(trace, count) {
  const { game, resets, pairs } = trace;
  assert.ok(game.processes === 2 && game.connections === 2 && game.battles === 1
    && game.revision === 5 + count * 2 && resets.length === count);
  for (const [i, row] of resets.entries()) {
    const index = i + 1;
    assert.deepEqual(row, { index, revision: 5 + index * 2, cached: index });
    if (trace.label === 'pairs') {
      const p = pairs[i];
      assert.ok(p.battle === 1 && p.seat === 1 && p.before === row.revision - 2
        && p.after === row.revision - 1 && p.repeat === p.after);
    }
  }
}

export function verifyFull(dir) {
  const read = file => readFileSync(join(dir, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const lines = file => read(file).trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  const digest = file => createHash('sha256').update(read(file)).digest('hex');
  const plan = json('plan.json'), env = json('environment.json'), status = json('status.json');
  const { run } = plan;
  const fixed = env.workload === 'F-NORMAL';
  assert.ok(fixed || env.workload === 'continuous' || env.workload === undefined);
  if (fixed) {
    assert.ok(env.frozen.fixture === plan.fixture && env.browserProcesses === 2
      && env.mode === 'headless' && env.rules === 'coop-demo-v1');
  }
  assert.ok(plan.dirty === false && plan.rustc && plan.cargo && plan.commit);
  assert.ok(status.valid && status.smoke === false && status.round === 5 && status.stage === 'collect');
  assert.ok(status.run === run && env.run === run && env.frozen.cargo === plan.cargoLock
    && env.frozen.npm === plan.npmLock && env.frozen.trustedCA !== env.frozen.untrustedCA);
  assert.ok(env.transport === 'webtransport_quic' && env.endpoint === '/game' && env.minSpacingMs > 50
    && env.client === 'native' && env.resumption === false && env.earlyData === false);
  assert.equal(digest('schedule.jsonl'), status.scheduleHash);
  assert.equal(digest('observations.jsonl'), status.rawHash);
  assert.deepEqual(lines('schedule.jsonl'), [...schedule(run)]);
  for (const [kind, outcome] of [['trusted', 'connected'], ['untrusted', 'cert_untrusted']]) {
    const rows = lines(kind + '-control.jsonl');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].error, outcome);
  }
  const raw = [], battles = [];
  for (let round = 1; round <= 5; round++) {
    function trace(label, count) {
      const item = json(label + '-' + round + '.json');
      const game = item.game;
      assert.ok(item.label === label && item.round === round && item.clean === true && item.sockets === 0);
      assert.ok(!game.failure && game.round === round && game.count === count
        && game.connections === 2);
      if (fixed) verifyResets(item, count);
      else assert.ok(game.battles > 1);
      return item;
    }
    const play = trace('play', 1100), pairs = trace('pairs', 1000);
    assert.equal(pairs.game.revision, pairs.pairs.at(-1).repeat + Number(fixed));
    assert.equal(pairs.game.battles, pairs.pairs.at(-1).battle);
    battles.push({ round, play: play.game.battles, pairs: pairs.game.battles });
    raw.push(...playRows(run, round, play),
      ...certificateRows(run, round, lines('certificate-' + round + '.jsonl')),
      ...pairRows(run, round, pairs.pairs));
  }
  assert.equal(raw.length, 16000);
  assert.deepEqual(raw, lines('observations.jsonl'));
  const { files, problems } = convert(run, raw);
  assert.equal(problems.length, 0);
  for (const [key, text] of Object.entries(files)) {
    assert.ok(text === read('samples/' + key + '.csv'), 'CSV mismatch: ' + key);
  }
  const stats = summarize(files);
  assert.ok(stats.valid && stats.dedup.pairs === 5000 && stats.dedup.blocked === 5000);
  assert.deepEqual(json('samples/result.json'), {
    run, client: 'native', problems: [], samplesValid: true, statistics: stats,
  });
  return { run, commit: plan.commit, rawHash: status.rawHash, observations: raw.length, battles, ...stats };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 3, 'Usage: node tests/a-performance/verify-full.mjs <run-directory>');
  console.log(JSON.stringify(verifyFull(process.argv[2]), null, 2));
}
