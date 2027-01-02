import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyResets } from './verify-full.mjs';

function fixture() {
  return {
    label: 'pairs',
    game: { processes: 2, connections: 2, battles: 1, revision: 9 },
    resets: [{ index: 1, revision: 7, cached: 1 }, { index: 2, revision: 9, cached: 2 }],
    pairs: [{ battle: 1, seat: 1, before: 5, after: 6, repeat: 6 },
      { battle: 1, seat: 1, before: 7, after: 8, repeat: 8 }],
  };
}

test('fixed benchmark keeps both processes and restores only after each complete pair', () => {
  verifyResets(fixture(), 2);
  for (const mutate of [
    t => t.game.processes--,
    t => t.game.connections--,
    t => t.game.battles++,
    t => t.resets.pop(),
    t => t.resets[1].cached--,
    t => t.resets[1].revision--,
    t => t.pairs[0].repeat++,
    t => t.pairs[1].before--,
  ]) {
    const t = fixture();
    mutate(t);
    assert.throws(() => verifyResets(t, 2));
  }
});
