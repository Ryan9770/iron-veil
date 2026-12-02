import { expect, test } from '@playwright/test';

test('1v1 P2P duel connects two players, syncs movement, registers kills, and advances rounds', async ({
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chrome',
    'Desktop 2-tab P2P duel E2E test',
  );
  test.setTimeout(60_000);

  const hostPage = await context.newPage();
  const guestPage = await context.newPage();

  const hostConsoleErrors: string[] = [];
  const hostPageErrors: string[] = [];
  const guestConsoleErrors: string[] = [];
  const guestPageErrors: string[] = [];

  hostPage.on('console', (m) => {
    if (m.type() === 'error') hostConsoleErrors.push(m.text());
  });
  hostPage.on('pageerror', (e) => hostPageErrors.push(e.message));

  guestPage.on('console', (m) => {
    if (m.type() === 'error') guestConsoleErrors.push(m.text());
  });
  guestPage.on('pageerror', (e) => guestPageErrors.push(e.message));

  await Promise.all([
    hostPage.goto('/?transport=local'),
    guestPage.goto('/?transport=local'),
  ]);

  await Promise.all([
    hostPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
    guestPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
  ]);

  // 1. Host switches to 1V1 DUEL and creates a room
  await hostPage.locator('#cod-mode-duel').click();
  await hostPage.locator('#cod-btn-duel-create').click();
  await expect(hostPage.locator('#cod-duel-status-card')).toBeVisible();

  const statusBox = await hostPage.locator('#cod-duel-status-card').boundingBox();
  expect(statusBox).not.toBeNull();
  if (statusBox) {
    expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(720);
  }
  await hostPage.screenshot({ path: testInfo.outputPath('duel-lobby.png') });

  const roomBadgeText = (await hostPage.locator('#cod-duel-room-badge').textContent()) ?? '';
  const match = roomBadgeText.match(/ROOM:\s*([A-Z0-9]+)/);
  expect(match, `Unexpected room badge text: ${roomBadgeText}`).not.toBeNull();
  const roomCode = match![1];

  // 2. Guest switches to 1V1 DUEL, enters room code, and joins
  await guestPage.locator('#cod-mode-duel').click();
  await guestPage.locator('#cod-duel-code-input').fill(roomCode);
  await guestPage.locator('#cod-btn-duel-join').click();

  // 3. Wait for both peers to connect, finish 3s countdown, and enter live Round 1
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

  // Verify symmetrical opposite spawns (host z ≈ +18.5, guest z ≈ -14.6)
  const r1Host = await hostPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  const r1Guest = await guestPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  expect(r1Host?.player.position.z ?? 0).toBeGreaterThan(10);
  expect(r1Guest?.player.position.z ?? 0).toBeLessThan(-10);

  // 4. Verify live movement sync from Host -> Guest
  const rivalZBefore = r1Guest?.duel?.rivalPosition?.z ?? 999;
  await hostPage.keyboard.down('KeyW');
  await hostPage.waitForTimeout(450);
  await hostPage.keyboard.up('KeyW');

  await expect
    .poll(
      async () =>
        guestPage.evaluate(
          () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.rivalPosition?.z ?? 999,
        ),
      { timeout: 5_000 },
    )
    .toBeLessThan(rivalZBefore - 0.5);

  // 5. Teleport Host into clean courtyard sightline in front of Guest, aim at Rival, and eliminate Guest
  await hostPage.evaluate(() => {
    window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('teleportTo', { x: 0, y: 0.28, z: -9.5 });
  });
  await hostPage.waitForTimeout(180);
  await hostPage.evaluate(() => {
    window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('aimAtRival');
  });
  await hostPage.waitForTimeout(60);
  await hostPage.screenshot({ path: testInfo.outputPath('duel-active.png') });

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

  // 6. Verify Host scored 1, Guest scored 0, and Round 2 begins with swapped spawns and full HP
  await Promise.all([
    hostPage.waitForFunction(
      () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.localScore === 1,
      { timeout: 5_000 },
    ),
    guestPage.waitForFunction(
      () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.rivalScore === 1,
      { timeout: 5_000 },
    ),
  ]);

  await Promise.all([
    hostPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.roundNumber === 2 &&
        window.__THREE_GAME_DIAGNOSTICS__?.health === 100,
      { timeout: 8_000 },
    ),
    guestPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.roundNumber === 2 &&
        window.__THREE_GAME_DIAGNOSTICS__?.health === 100,
      { timeout: 8_000 },
    ),
  ]);

  const r2Host = await hostPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  const r2Guest = await guestPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  expect(r2Host?.player.position.z ?? 999).toBeLessThan(-10);
  expect(r2Guest?.player.position.z ?? -999).toBeGreaterThan(10);

  expect(hostConsoleErrors).toEqual([]);
  expect(hostPageErrors).toEqual([]);
  expect(guestConsoleErrors).toEqual([]);
  expect(guestPageErrors).toEqual([]);
});

test('1v1 P2P duel awards instant forfeit victory when rival disconnects mid-match', async ({
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chrome',
    'Desktop 2-tab P2P forfeit victory E2E test',
  );
  test.setTimeout(60_000);

  const hostPage = await context.newPage();
  const guestPage = await context.newPage();

  const hostConsoleErrors: string[] = [];
  const hostPageErrors: string[] = [];
  hostPage.on('console', (m) => {
    if (m.type() === 'error') hostConsoleErrors.push(m.text());
  });
  hostPage.on('pageerror', (e) => hostPageErrors.push(e.message));

  await Promise.all([
    hostPage.goto('/?transport=local'),
    guestPage.goto('/?transport=local'),
  ]);

  await Promise.all([
    hostPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
    guestPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
  ]);

  await hostPage.locator('#cod-mode-duel').click();
  await hostPage.locator('#cod-btn-duel-create').click();
  const badge = (await hostPage.locator('#cod-duel-room-badge').textContent()) ?? '';
  const roomCode = badge.match(/ROOM:\s*([A-Z0-9]+)/)![1];

  await guestPage.locator('#cod-mode-duel').click();
  await guestPage.locator('#cod-duel-code-input').fill(roomCode);
  await guestPage.locator('#cod-btn-duel-join').click();

  await Promise.all([
    hostPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
      { timeout: 12_000 },
    ),
    guestPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
      { timeout: 12_000 },
    ),
  ]);

  // Guest pauses and clicks LEAVE DUEL mid-match
  await guestPage.keyboard.press('Escape');
  await expect(guestPage.locator('#cod-btn-pause-leave')).toBeVisible();
  await guestPage.locator('#cod-btn-pause-leave').click();

  // Host must immediately receive forfeit victory & see Main Menu (no Rematch)
  await hostPage.waitForFunction(
    () =>
      window.__THREE_GAME_DIAGNOSTICS__?.mode === 'victory' &&
      window.__THREE_GAME_DIAGNOSTICS__?.duel?.forfeitWin === true,
    { timeout: 5_000 },
  );

  await expect(hostPage.locator('#cod-aar-overlay')).toBeVisible();
  await expect(hostPage.locator('#cod-aar-outcome')).toHaveText('DUEL VICTORY');
  await expect(hostPage.locator('#cod-aar-sub')).toContainText('RIVAL FORFEITED');
  await expect(hostPage.locator('#cod-btn-redeploy')).toBeHidden();
  await expect(hostPage.locator('#cod-btn-aar-menu')).toBeVisible();

  expect(hostConsoleErrors).toEqual([]);
  expect(hostPageErrors).toEqual([]);
});

test('1v1 P2P duel rejects a 3rd player trying to join an active room', async ({
  context,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chrome',
    'Desktop 3-tab P2P room-full rejection E2E test',
  );
  test.setTimeout(60_000);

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

  await Promise.all([
    hostPage.goto('/?transport=local'),
    guestPage.goto('/?transport=local'),
  ]);

  await Promise.all([
    hostPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
    guestPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10),
  ]);

  await hostPage.locator('#cod-mode-duel').click();
  await hostPage.locator('#cod-btn-duel-create').click();
  const badge = (await hostPage.locator('#cod-duel-room-badge').textContent()) ?? '';
  const roomCode = badge.match(/ROOM:\s*([A-Z0-9]+)/)![1];

  await guestPage.locator('#cod-mode-duel').click();
  await guestPage.locator('#cod-duel-code-input').fill(roomCode);
  await guestPage.locator('#cod-btn-duel-join').click();

  await Promise.all([
    hostPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
      { timeout: 12_000 },
    ),
    guestPage.waitForFunction(
      () =>
        window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
        window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'live',
      { timeout: 12_000 },
    ),
  ]);

  // 3rd player opens the invite link and attempts to join the full room
  await intruderPage.goto(`/?transport=local&room=${roomCode}`);
  await intruderPage.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10);
  await intruderPage.locator('#cod-btn-duel-join').click();

  await intruderPage.waitForFunction(
    () => window.__THREE_GAME_DIAGNOSTICS__?.duel?.phase === 'room_full',
    { timeout: 5_000 },
  );

  const intruderDiag = await intruderPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  expect(intruderDiag?.mode).toBe('title');
  expect(intruderDiag?.duel?.phase).toBe('room_full');

  await expect(intruderPage.locator('#cod-duel-status-card')).toBeVisible();
  await expect(intruderPage.locator('#cod-duel-status-text')).toContainText('ROOM FULL');
  await expect(intruderPage.locator('#cod-duel-entry-row')).toBeVisible();
  await expect(intruderPage.locator('#cod-btn-duel-copy')).toBeHidden();

  // Existing host and guest remain undisturbed in their live duel
  const [hostDiag, guestDiag] = await Promise.all([
    hostPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__),
    guestPage.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__),
  ]);
  expect(hostDiag?.mode).toBe('playing');
  expect(hostDiag?.duel?.phase).toBe('live');
  expect(hostDiag?.duel?.connected).toBe(true);
  expect(guestDiag?.mode).toBe('playing');
  expect(guestDiag?.duel?.phase).toBe('live');
  expect(guestDiag?.duel?.connected).toBe(true);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
