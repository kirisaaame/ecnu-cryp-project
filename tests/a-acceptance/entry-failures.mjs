// Run in an extracted Windows build, with no game server already listening.
// Bind only the loopback sockets. Discard all datagrams without logging them.
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import { withFirefox } from '../../prototypes/quic-echo/firefox.mjs';
import { serveStatic } from '../../server/static.mjs';
import { origin } from '../../server/loopback-https.mjs';
import { prepareCertificates } from '../../server/security/quic-certs.mjs';

prepareCertificates(resolve('local-data/certs'), false);
const receivers = [];
let packets = 0;
const close = await serveStatic();
try {
  for (const host of ['::1', '127.0.0.1']) {
    const socket = createSocket(host === '::1' ? 'udp6' : 'udp4');
    const listening = once(socket, 'listening');
    socket.on('message', () => packets++);
    socket.bind(4433, host);
    await listening;
    receivers.push(socket);
  }
  await withFirefox(async browser => {
    for (const unsupported of [true, false]) {
      const page = await browser.newPage();
      let fallback = 0;
      page.on('websocket', () => fallback++);
      const before = packets;
      try {
        if (unsupported) {
          await page.addInitScript(() => Object.defineProperty(window, 'WebTransport', { value: undefined }));
        }
        const response = await page.goto(origin);
        assert.equal(response.status(), 200);
        await expect(page.locator('#transport-tag')).toContainText('QUIC');
        await page.click('#quick-start');
        await expect(page.locator('#notice-text')).toContainText(
          unsupported ? '不支持 WebTransport' : '连接超时', { timeout: 12000 });
        const idle = await page.evaluate(async () => {
          const { state } = await import('/game/view.mjs');
          return !state.connected && !state.snapshot;
        });
        assert.ok(idle);
        await expect(page.locator('#quick-start')).toBeEnabled();
        await expect(page.locator('#transport-tag')).toContainText('QUIC');
        assert.equal(fallback, 0);
        assert.equal(packets > before, !unsupported);
        console.log('PASS', unsupported ? 'WebTransport unavailable' : 'UDP loopback no response',
          'explicit error, no room or WebSocket fallback, retry available');
      } finally { await page.close(); }
    }
  });
} finally {
  for (const socket of receivers) socket.close();
  await close();
}
