import { expect, test } from '@playwright/test';

test('pointer-lock mouse look stays stable under Chromium spikes, lock transitions, ADS, and sensitivity adjustments', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop-chrome',
    'Desktop Pointer Lock mouse look regression test',
  );

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await page.waitForFunction(() => (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 10);

  // Verify title sensitivity slider fits cleanly within viewport and syncs with pause slider
  const titleSlider = page.locator('#cod-sens-title');
  await expect(titleSlider).toBeVisible();
  const sliderBox = await titleSlider.boundingBox();
  expect(sliderBox).not.toBeNull();
  if (sliderBox) {
    expect(sliderBox.y + sliderBox.height).toBeLessThanOrEqual(720);
  }
  await page.screenshot({ path: testInfo.outputPath('title-screen.png') });

  // Deploy into active gameplay
  await page.locator('#cod-btn-deploy').click();
  await page.waitForFunction(
    () =>
      window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing' &&
      (window.__THREE_GAME_DIAGNOSTICS__?.frame ?? 0) > 15,
  );

  // Player starts facing straight ahead (yaw = 0, pitch = 0)
  const initial = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__);
  expect(Math.abs(initial?.player.yaw ?? 99)).toBeLessThan(0.01);
  expect(Math.abs(initial?.player.pitch ?? 99)).toBeLessThan(0.01);

  // Simulate Pointer Lock activation + immediate Chromium cursor-warp jump events
  const afterLockWarp = await page.evaluate(async () => {
    const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas')!;
    let lockedEl: Element | null = canvas;
    Object.defineProperty(document, 'pointerLockElement', {
      configurable: true,
      get: () => lockedEl,
    });
    (window as unknown as { __setLocked?: (el: Element | null) => void }).__setLocked = (el) => {
      lockedEl = el;
      document.dispatchEvent(new Event('pointerlockchange'));
    };

    document.dispatchEvent(new Event('pointerlockchange'));

    // Immediate post-lock warp spikes (first 2 events dropped by stabilization window)
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: -620, movementY: 340 }));
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 480, movementY: -290 }));

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return window.__THREE_GAME_DIAGNOSTICS__;
  });

  expect(afterLockWarp?.input?.pointerLocked).toBe(true);
  expect(Math.abs(afterLockWarp?.player.yaw ?? 99)).toBeLessThan(0.02);
  expect(Math.abs(afterLockWarp?.player.pitch ?? 99)).toBeLessThan(0.02);

  // Simulate normal tracking interleaved with Chromium giant warp & 1000Hz discontinuity spikes
  const afterSpikes = await page.evaluate(async () => {
    // Small calm tracking steps (10 * 5px = 50px right -> expected yaw ~ -50 * 0.0014 = -0.070 rad)
    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 5, movementY: 0 }));
    }
    // Inject Chromium cursor-warp giant spike + high-polling discontinuity spike
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 950, movementY: -650 }));
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: -240, movementY: 180 }));
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 540, movementY: 0 }));

    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 5, movementY: 0 }));
    }

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return window.__THREE_GAME_DIAGNOSTICS__;
  });

  // Expected yaw is ~ -0.070 rad (only the 10 clean 5px moves; all 3 spikes rejected!)
  const yawAfterSpikes = afterSpikes?.player.yaw ?? 99;
  const pitchAfterSpikes = afterSpikes?.player.pitch ?? 99;
  expect(afterSpikes?.input?.rejectedSpikes ?? 0).toBeGreaterThanOrEqual(3);
  expect(yawAfterSpikes).toBeLessThan(-0.04);
  expect(yawAfterSpikes).toBeGreaterThan(-0.12);
  expect(Math.abs(pitchAfterSpikes)).toBeLessThan(0.03);

  // Verify ADS scales mouse turn speed smoothly down compared to hipfire
  const adsComparison = await page.evaluate(async () => {
    const startYaw = window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0;
    for (let i = 0; i < 10; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 8, movementY: 0 }));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hipDelta = Math.abs((window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0) - startYaw);

    // Enable ADS and let adsAlpha settle
    window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('ads', true);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV' }));
    await new Promise((r) => setTimeout(r, 260));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const adsStartYaw = window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0;
    for (let i = 0; i < 10; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 8, movementY: 0 }));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const adsDelta = Math.abs((window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0) - adsStartYaw);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyV' }));
    window.__THREE_GAME_TEST_HOOKS__?.debugAction?.('ads', false);
    // Let ADS blend back to hipfire (adsAlpha -> 0)
    await new Promise((r) => setTimeout(r, 260));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { hipDelta, adsDelta };
  });

  expect(adsComparison.hipDelta).toBeGreaterThan(0.08);
  expect(adsComparison.adsDelta).toBeGreaterThan(0.03);
  expect(adsComparison.adsDelta).toBeLessThan(adsComparison.hipDelta * 0.85);

  // Verify exiting Pointer Lock cleanly pauses the mission (and Escape bounce doesn't unpause it)
  await page.evaluate(async () => {
    try {
      document.exitPointerLock?.();
    } catch {
      // Ignore if native lock was not held
    }
    const setLocked = (window as unknown as { __setLocked?: (el: Element | null) => void }).__setLocked;
    setLocked?.(null);
    // Simulate browsers that also dispatch Escape keydown right after pointerlockchange
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  await expect(page.locator('#cod-pause-overlay')).toBeVisible();
  const pausedMode = await page.evaluate(() => window.__THREE_GAME_DIAGNOSTICS__?.mode);
  expect(pausedMode).toBe('paused');

  // Adjust Pause sensitivity slider to 0.50x and verify both sliders, diagnostics, and persistence update
  const pauseSlider = page.locator('#cod-sens-pause');
  await expect(pauseSlider).toBeVisible();
  await pauseSlider.fill('0.5');
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));

  const updatedSens = await page.evaluate(() => ({
    sens: window.__THREE_GAME_DIAGNOSTICS__?.input?.sensitivity ?? 0,
    titleVal: Number.parseFloat(document.querySelector<HTMLInputElement>('#cod-sens-title')?.value ?? '0'),
    readout: document.querySelector('[data-setting-value="sensitivity"]')?.textContent ?? '',
    stored: window.localStorage.getItem('iron-veil:aim-sensitivity-scale'),
  }));

  expect(updatedSens.sens).toBeCloseTo(0.0007, 4);
  expect(updatedSens.titleVal).toBeCloseTo(0.5, 2);
  expect(updatedSens.readout).toBe('0.50×');
  expect(updatedSens.stored).toBe('0.50');

  // Resume and verify the reduced sensitivity halves angular turn speed
  await page.locator('#cod-btn-resume').click();
  await page.waitForFunction(() => window.__THREE_GAME_DIAGNOSTICS__?.mode === 'playing');
  const halfSensDelta = await page.evaluate(async () => {
    const setLocked = (window as unknown as { __setLocked?: (el: Element | null) => void }).__setLocked;
    const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas')!;
    setLocked?.(canvas);
    // Drop the 2 post-lock warmup events cleanly
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 2, movementY: 0 }));
    window.dispatchEvent(new MouseEvent('mousemove', { movementX: 2, movementY: 0 }));

    const startYaw = window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0;
    for (let i = 0; i < 10; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 8, movementY: 0 }));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.abs((window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0) - startYaw);
  });

  // At 0.5x sensitivity, 80px -> 80 * 0.0007 = 0.056 rad (vs 0.112 rad at 1.0x)
  expect(halfSensDelta).toBeCloseTo(0.056, 2);

  // Verify per-frame angular safety cap prevents single-frame 180/360 spins even under bursts of sub-threshold events
  const maxBurstTurn = await page.evaluate(async () => {
    const startYaw = window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0;
    for (let i = 0; i < 60; i++) {
      window.dispatchEvent(new MouseEvent('mousemove', { movementX: 40, movementY: 0 }));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.abs((window.__THREE_GAME_DIAGNOSTICS__?.player.yaw ?? 0) - startYaw);
  });
  expect(maxBurstTurn).toBeLessThanOrEqual(0.46);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
