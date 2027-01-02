// Local-only controller for the ignored Rust test. The production server
// never accepts a reset. The private pipe carries a count, never a game frame.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function fixedRoom(binary, stage, timing) {
  assert.ok(['play','pairs','trusted','untrusted'].includes(stage));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(SGL_|SSLKEYLOGFILE$)/i.test(key)) delete env[key];
  env.SGL_BENCH_STAGE = stage;
  if (stage === 'play') env.SGL_S9_TIMING = '1';
  const child = spawn(binary, ['--ignored','--exact','service::fixed_bench::run','--nocapture'],
    { env, stdio: ['pipe','pipe','ignore'], windowsHide: true });
  let fail, pending, stopped, restores = 0;
  const finished = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', code => resolve(code));
  });
  const fault = () => {
    fail ??= new Error('Fixed room control failed during ' + stage);
    pending?.reject(fail);
  };
  child.stdin.on('error', fault);
  finished.then(() => { if (pending) fault(); });
  function expect(line) {
    assert.ok(!pending && !fail);
    const task = Promise.withResolvers();
    pending = { ...task, line };
    const timer = setTimeout(fault, 12000);
    return task.promise.finally(() => { clearTimeout(timer); pending = null; });
  }
  const ready = expect('event=ready url=https://localhost:4433/game');
  createInterface({ input: child.stdout }).on('line', line => {
    if (line.startsWith('event=s9_')) {
      try { assert.ok(timing); timing.observe(line); } catch { fault(); }
    }
    if (line === 'event=stopped') stopped = true;
    const ack = /^event=restored count=(\d+) revision=(\d+) cached=(\d+)$/.exec(line);
    if (ack && pending?.line === 'event=restored count=' + ack[1]) {
      pending.resolve({ index: +ack[1], revision: +ack[2], cached: +ack[3] });
    } else if (line === pending?.line) pending.resolve();
    else if (line.startsWith('event=restored ')) fault();
  });
  return {
    wait: () => ready,
    async restore(index) {
      assert.equal(index, restores);
      const ack = expect('event=restored count=' + index);
      child.stdin.write('restore ' + index + '\n');
      const observed = await ack;
      assert.deepEqual(observed, { index, revision: 5 + 2 * index, cached: index });
      restores++;
      return observed;
    },
    async close() {
      if (child.stdin.writable) child.stdin.end('stop\n');
      const timer = setTimeout(() => child.kill(), 9000);
      try { return (await finished) === 0 && stopped === true && !fail; }
      finally { clearTimeout(timer); }
    },
  };
}

// Executed separately in each Firefox process. Full snapshots, keys and
// serialized commands stay inside the page. Only counters leave the page.
async function openSeat({ room, seat, paired }) {
  const { selectTransport } = await import('/transport/index.mjs');
  const { createSession } = await import('/transport/session.mjs');
  const { openTransport, transportName } = selectTransport('quic');
  const check = (ok, kind) => { if (!ok) throw new Error('fixed-' + kind); };
  check(transportName === 'webtransport_quic', 'transport');
  let seq = 0, last, writes = 0, next = 0, failed = false, wake;
  const queue = [], commands = new Set();
  const session = createSession(callbacks => {
    const channel = openTransport(callbacks);
    return { ...channel, send(text) { last = text; writes++; return channel.send(text); } };
  }, {
    onActivity() {},
    onClose() { failed = true; },
    onError() { failed = true; },
    onMessage(m) {
      if (++seq !== m.message_seq) failed = true;
      if (m.command_id === null) {
        if (m.type !== 'StateUpdate') failed = true;
        queue.push(m.payload.snapshot);
        wake?.();
      }
    },
  });
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function send(req) {
    while (performance.now() < next) await sleep(Math.ceil(next - performance.now()));
    next = performance.now() + 55;
    const before = writes;
    const reply = await session.request(req);
    check(!failed && reply.command_id === req.command_id && writes === before + 1, 'receipt');
    return reply.payload;
  }
  async function push() {
    if (!queue.length) {
      let timer;
      try {
        await new Promise((resolve, reject) => {
          wake = resolve;
          timer = setTimeout(() => reject(new Error('fixed-push-timeout')), 5000);
        });
      } finally { clearTimeout(timer); wake = null; }
    }
    check(!failed && queue.length === 1, 'push');
    return queue.shift();
  }
  await session.connect();
  const result = await send(session.command('JoinRoom', null, {
    mode: 'join', display_name: 'S9', target_room_id: room, experiment_run_id: null,
  }));
  const base = result.snapshot;
  check(result.status === 'applied' && base.revision === 5 && base.round === 1
    && base.enemy.hp === 60 && base.players[seat - 1].player_id === base.viewer_player_id
    && base.players[seat - 1].seat === seat && base.players[0].energy === 3, 'fixture');
  const canonical = x => JSON.stringify(x, (_, y) => y && typeof y === 'object' && !Array.isArray(y)
    ? Object.fromEntries(Object.keys(y).sort().map(k => [k,y[k]])) : y);
  const commits = p => p.events.filter(e => e.node === 'state_commit' && e.outcome === 'passed').length;
  const card = base.self_hand.find(c => c.definition_id === 'spark_strike');
  function after(view, i) {
    check(view.revision === 4 + 2 * i && view.round === 1 && view.enemy.hp === 54
      && view.players[0].energy === 2 && view.players[1].energy === 3
      && view.viewer_player_id === base.viewer_player_id && view.battle_id === base.battle_id,
      'revision');
  }
  window.fixed = {
    async ready() {
      if (seat === 1) check(canonical(await push()) === canonical(base), 'initial-view');
    },
    async play(i) {
      check(seat === 1 && !!card && queue.length === 0, 'sender');
      const req = session.command('PlayCard', base, { card_instance_id: card.card_instance_id,
        target: { kind: 'enemy', entity_id: base.enemy.entity_id } });
      check(!commands.has(req.command_id), 'reused');
      commands.add(req.command_id);
      const first = await send(req), raw = last;
      check(first.status === 'applied' && commits(first) === 1, 'first');
      after(first.snapshot, i);
      if (!paired) return first.status;
      const repeat = await send(req);
      check(last === raw && repeat.status === 'duplicate' && repeat.code === 'DUPLICATE_COMMAND'
        && repeat.original?.status === first.status && repeat.original.committed_revision === first.snapshot.revision
        && commits(repeat) === 0 && canonical(repeat.snapshot) === canonical(first.snapshot), 'repeat');
      return { after: first.snapshot.revision, repeat: repeat.snapshot.revision, result: first.status,
        repeated: repeat.status, original: repeat.original.status, commits: commits(first), extra: commits(repeat) };
    },
    async observe(i) {
      const view = await push();
      after(view, i);
      if (paired) {
        const sync = await send(session.command('SyncState', view));
        check(sync.reason === 'sync' && canonical(sync.snapshot) === canonical(view) && queue.length === 0, 'peer');
      }
      return view.revision;
    },
    finish() { check(!failed && queue.length === 0, 'finish'); return commands.size; },
  };
}

export async function driveFixed(browsers, controller, trace, room, count, paired) {
  const [sender, peer] = await Promise.all(browsers.map(browser => browser.newPage()));
  const { round } = trace;
  try {
    for (const [i, page] of [sender, peer].entries()) {
      page.on('websocket', () => trace.sockets++);
      await page.goto('https://localhost:3000/frames');
      await page.evaluate(openSeat, { room, seat: i + 1, paired });
    }
    await sender.evaluate(() => window.fixed.ready());
    let { revision } = await controller.restore(0);
    trace.resets = [];
    for (let index = 1; index <= count; index++) {
      const first = await sender.evaluate(i => window.fixed.play(i), index);
      const after = await peer.evaluate(i => window.fixed.observe(i), index);
      assert.equal(after, revision + 1);
      if (paired) {
        assert.equal(first.after, after);
        trace.pairs.push({ index, seat: 1, battle: 1, before: revision, ...first,
          viewBefore: revision, viewAfter: after, viewRepeat: first.repeat, alias: (round - 1) * count + index });
      } else trace.receipts.push(first);
      const reset = await controller.restore(index);
      assert.equal(reset.revision, after + 1);
      revision = reset.revision;
      trace.resets.push(reset);
    }
    assert.equal(await sender.evaluate(() => window.fixed.finish()), count);
    // Both users must be live through the last sync. Disconnecting one also
    // aborts the room, so inspect the peer before either session closes.
    assert.equal(await peer.evaluate(() => window.fixed.finish()), 0);
    assert.equal(trace.sockets, 0);
    trace.game = { round, connections: 2, battles: 1, count, revision, processes: 2 };
  } finally { await Promise.all([sender.close(), peer.close()]); }
}
