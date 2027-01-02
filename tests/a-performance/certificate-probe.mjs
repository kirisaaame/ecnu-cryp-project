import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { launchRoom } from '../../server/desktop/room.mjs';

export function buildProbe(dir, target = resolve('target')) {
  const binary = join(target, 'release/a-cert-measure.exe');
  const locks = readFileSync('Cargo.lock', 'utf8');
  for (const name of ['Cargo.toml', 'certificate.rs']) {
    copyFileSync(resolve('tests/a-performance/native', name), join(dir, name));
  }
  copyFileSync('Cargo.lock', join(dir, 'Cargo.lock'));
  const cargo = args => execFileSync('cargo', args, { cwd: dir, windowsHide: true, stdio: 'inherit' });
  cargo(['build', '--offline', '--release', '--target-dir', target]);
  for (const match of readFileSync(join(dir, 'Cargo.lock'), 'utf8').matchAll(/^checksum = "[a-f0-9]{64}"$/gm)) {
    assert.ok(locks.includes(match[0]), 'probe dependency outside the repository lock');
  }
  return binary;
}

export async function probeCertificate(binary, dir, fixture, mode, name = fixture + '-' + mode, start = launchRoom) {
  assert.ok(['control', 'round', 'sample'].includes(mode));
  const room = start(fixture);
  const rows = [];
  try {
    await room.wait();
    const child = spawn(binary, [mode], { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    let diagnostic;
    createInterface({ input: child.stderr }).on('line', line => {
      if (/^probe=(?:bind|idle) index=\d+(?: os=-?\d+)?$/.test(line)) diagnostic = line;
    });
    const done = new Promise(resolve => {
      child.once('error', () => resolve(-1));
      child.once('close', resolve);
    });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const match = /^(\d+) (\d+) (connected|cert_untrusted|cert_hostname|timeout|other) (\d+) (\d+)$/.exec(line);
        assert.ok(match);
        const [, round, index, error, start, end] = match;
        const row = { round: +round, index: +index, error, start_us: +start, end_us: +end };
        appendFileSync(join(dir, name + '.jsonl'), JSON.stringify(row) + '\n');
        assert.equal(row.round, Math.floor(rows.length / 100) + 1);
        assert.equal(row.index, rows.length % 100 + 1);
        assert.ok(row.end_us >= row.start_us && row.start_us >= (rows.at(-1)?.end_us ?? 0));
        rows.push(row);
      }
      const code = await done;
      if (code !== 0) {
        const failure = { code, stage: name, completed: rows.length, diagnostic };
        appendFileSync(join(dir, 'probe-errors.jsonl'), JSON.stringify(failure) + '\n');
        throw new Error('Native certificate probe failed: ' + JSON.stringify(failure));
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await done;
    }
  } finally { assert.ok(await room.close(), 'unclean release shutdown'); }
  assert.equal(rows.length, mode === 'sample' ? 500 : mode === 'round' ? 100 : 1);
  return rows;
}
