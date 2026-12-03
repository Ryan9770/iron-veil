import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { expect, test } from '@playwright/test';

interface WsPeer {
  peerId: string;
  socket: Duplex;
  roomCode: string;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function sendText(socket: Duplex, text: string): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
  } catch {
    // ignore closed socket writes
  }
}

function sendClose(socket: Duplex, code: number, reason: string): void {
  if (socket.destroyed || !socket.writable) return;
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  try {
    socket.write(encodeWsFrame(0x8, payload));
    socket.end();
  } catch {
    // ignore
  }
}

async function startLocalWsRelay(): Promise<{ wsUrl: string; close: () => Promise<void> }> {
  const rooms = new Map<string, WsPeer[]>();
  const allSockets = new Set<Duplex>();

  const removePeer = (peer: WsPeer) => {
    const list = rooms.get(peer.roomCode);
    if (!list) return;
    const idx = list.indexOf(peer);
    if (idx === -1) return;
    list.splice(idx, 1);
    for (const other of list) {
      sendText(other.socket, JSON.stringify({ kind: 'peer-left', peerId: peer.peerId }));
    }
    if (list.length === 0) {
      rooms.delete(peer.roomCode);
    }
  };

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const match = reqUrl.pathname.match(/^\/room\/([^/]+)\/?$/);
    const key = req.headers['sec-websocket-key'];
    if (!match || typeof key !== 'string') {
      socket.destroy();
      return;
    }

    const roomCode = decodeURIComponent(match[1])
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 10);

    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    allSockets.add(socket);

    const roomPeers = rooms.get(roomCode) ?? [];
    if (roomPeers.length >= 2) {
      sendText(socket, JSON.stringify({ kind: 'room-full' }));
      sendClose(socket, 4001, 'room_full');
      socket.on('close', () => allSockets.delete(socket));
      return;
    }

    const peer: WsPeer = {
      peerId: `ws-${randomUUID().slice(0, 8)}`,
      socket,
      roomCode,
    };
    roomPeers.push(peer);
    rooms.set(roomCode, roomPeers);

    const other = roomPeers.find((p) => p !== peer) ?? null;
    if (other) {
      sendText(other.socket, JSON.stringify({ kind: 'peer-joined', peerId: peer.peerId }));
    }
    sendText(
      socket,
      JSON.stringify({
        kind: 'welcome',
        peerId: peer.peerId,
        opponentPeerId: other?.peerId ?? null,
      }),
    );

    let buffer = Buffer.alloc(0);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      allSockets.delete(socket);
      removePeer(peer);
    };

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }

        const totalLen = offset + (masked ? 4 : 0) + payloadLen;
        if (buffer.length < totalLen) return;

        let payload = buffer.subarray(offset + (masked ? 4 : 0), totalLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i] ^ mask[i % 4];
          }
          payload = unmasked;
        }
        buffer = buffer.subarray(totalLen);

        if (opcode === 0x8) {
          sendClose(socket, 1000, 'bye');
          cleanup();
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0xa, payload));
          }
          continue;
        }
        if (opcode !== 0x1) continue;

        const text = payload.toString('utf8');
        if (text === 'ping') {
          sendText(socket, 'pong');
          continue;
        }

        let parsed: { kind?: unknown; payload?: unknown };
        try {
          parsed = JSON.parse(text) as { kind?: unknown; payload?: unknown };
        } catch {
          continue;
        }
        if (
          (parsed.kind !== 'state' && parsed.kind !== 'event' && parsed.kind !== 'ping') ||
          parsed.payload === undefined
        ) {
          continue;
        }
        const relayed = JSON.stringify({
          kind: parsed.kind,
          from: peer.peerId,
          payload: parsed.payload,
        });
        const peersNow = rooms.get(roomCode) ?? [];
        for (const target of peersNow) {
          if (target !== peer) {
            sendText(target.socket, relayed);
          }
        }
      }
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    wsUrl: `ws://127.0.0.1:${port}`,
    close: async () => {
      for (const s of allSockets) {
        s.destroy();
      }
      allSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('1v1 WebSocket duel connects, syncs rounds, rejects 3rd player, and awards forfeit on tab close', async ({
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chrome',
    'Desktop 3-tab real WebSocket relay E2E test',
  );
  test.setTimeout(60_000);

  const relay = await startLocalWsRelay();
  try {
    const hostPage = await context.newPage();
    const guestPage = await context.newPage();
    const intruderPage = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    for (const page of [hostPage, guestPage, intruderPage]) {
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text());
      });
      page.on('pageerror', (e) => pageErrors.push(e.message));
    }

    const baseQuery = `ws=${encodeURIComponent(relay.wsUrl)}`;
    await Promise.all([
      hostPage.goto(`/?${baseQuery}`),
      guestPage.goto(`/?${baseQuery}`),
    ]);

    await Promise.all([
      hostPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
      guestPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
    ]);

    // 1. Host creates room over real WebSocket
    await hostPage.locator('#cod-mode-duel').click();
    await hostPage.locator('#cod-btn-duel-create').click();
    await expect(hostPage.locator('#cod-duel-status-card')).toBeVisible();

    const badge = (await hostPage.locator('#cod-duel-room-badge').textContent()) ?? '';
    const roomCode = badge.match(/ROOM:\s*([A-Z0-9]+)/)![1];

    // 2. Guest joins room over real WebSocket
    await guestPage.locator('#cod-mode-duel').click();
    await guestPage.locator('#cod-duel-code-input').fill(roomCode);
    await guestPage.locator('#cod-btn-duel-join').click();

    await Promise.all([
      hostPage.waitForFunction(
        () =>
          window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.connected === true &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
        { timeout: 12_000 },
      ),
      guestPage.waitForFunction(
        () =>
          window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.connected === true &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
        { timeout: 12_000 },
      ),
    ]);

    // Verify Round 1 randomized spawns are separated (>= 12m)
    const r1HostPos = (await hostPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__))!.player.position;
    const r1GuestPos = (await guestPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__))!.player.position;
    expect(Math.hypot(r1HostPos.x - r1GuestPos.x, r1HostPos.z - r1GuestPos.z)).toBeGreaterThanOrEqual(12);

    // 3. Place both players in clean courtyard sightline, eliminate Guest -> Round 2 starts
    await Promise.all([
      guestPage.evaluate(() => {
        window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('teleportTo', { x: 0, y: 0, z: 14.5 });
      }),
      hostPage.evaluate(() => {
        window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('teleportTo', { x: 0, y: 0, z: 9.0 });
      }),
    ]);
    await hostPage.waitForTimeout(220);

    for (let shot = 0; shot < 8; shot += 1) {
      const stillAlive = await guestPage.evaluate(
        () => (window.__THREE_GAME_DIAGNOSTICS__?.health ?? 0) > 0,
      );
      if (!stillAlive) break;
      await hostPage.evaluate(() => {
        window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('aimAtRival');
        window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('fire');
      });
      await hostPage.waitForTimeout(130);
    }

    await Promise.all([
      hostPage.waitForFunction(
        () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.localScore === 1,
        { timeout: 5_000 },
      ),
      hostPage.waitForFunction(
        () =>
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.roundNumber === 2 &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
        { timeout: 8_000 },
      ),
      guestPage.waitForFunction(
        () =>
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.roundNumber === 2 &&
          window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
        { timeout: 8_000 },
      ),
    ]);

    const r2HostPos = (await hostPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__))!.player.position;
    const r2GuestPos = (await guestPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__))!.player.position;
    expect(Math.hypot(r2HostPos.x - r2GuestPos.x, r2HostPos.z - r2GuestPos.z)).toBeGreaterThanOrEqual(12);
    expect(
      Math.max(
        Math.hypot(r2HostPos.x - r1HostPos.x, r2HostPos.z - r1HostPos.z),
        Math.hypot(r2GuestPos.x - r1GuestPos.x, r2GuestPos.z - r1GuestPos.z),
      ),
    ).toBeGreaterThanOrEqual(2);

    // 4. 3rd player attempts to join active WebSocket room -> immediate room_full rejection
    await intruderPage.goto(`/?${baseQuery}&room=${roomCode}`);
    await intruderPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10);
    await intruderPage.locator('#cod-btn-duel-join').click();

    await intruderPage.waitForFunction(
      () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'room_full',
      { timeout: 5_000 },
    );

    const intruderDiag = await intruderPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
    expect(intruderDiag?.mode).toBe('title');
    await expect(intruderPage.locator('#cod-duel-status-text')).toContainText('ROOM FULL');
    await expect(intruderPage.locator('#cod-duel-entry-row')).toBeVisible();
    await expect(intruderPage.locator('#cod-btn-duel-copy')).toBeHidden();

    // 5. Guest closes browser tab abruptly -> relay sends peer-left -> Host gets forfeit victory
    await guestPage.close();

    await hostPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.mode === 'victory' &&
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.forfeitWin === true,
      { timeout: 5_000 },
    );

    await expect(hostPage.locator('#cod-aar-overlay')).toBeVisible();
    await expect(hostPage.locator('#cod-aar-outcome')).toHaveText('DUEL VICTORY');
    await expect(hostPage.locator('#cod-aar-sub')).toContainText('RIVAL FORFEITED');

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await relay.close();
  }
});
