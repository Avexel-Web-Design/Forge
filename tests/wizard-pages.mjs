// Integration test against the local Flask app, using the team DXF fixture.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  args: ['--enable-unsafe-swiftshader']});
try {
  for (const width of [1366, 390]) {
    const page = await browser.newPage({viewport: {width, height: 840}});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const check = async step => {
      assert.equal(new URL(page.url()).pathname, step === 'setup' ? '/app' : '/app/' + step);
      assert.deepEqual(await page.locator('.step:visible').evaluateAll(nodes => nodes.map(n => n.dataset.step)), [step]);
      assert.equal(await page.locator('[aria-current="step"]').getAttribute('data-step'), step);
      assert.equal(await page.locator('#wiz-body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    };
    await page.goto('http://127.0.0.1:7790/app');
    await check('setup');
    await page.selectOption('#f-material', 'srpp');
    await page.click('#btn-next');
    await check('parts');
    await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
    await page.waitForSelector('#parts-list li');
    await page.click('#btn-next');
    await check('layout');
    await page.goBack();
    await check('parts');
    assert.equal(await page.locator('#parts-list li').count(), 1);
    await page.goForward();
    await check('layout');
    // Leave while the first generation is in flight. The old request must be
    // cancelled before a new layout can enable Download.
    const pending = page.waitForRequest('**/process-job');
    await page.route('**/process-job', async route => {
      await new Promise(resolve => setTimeout(resolve, 500));
      await route.abort().catch(() => {});
    }, { times: 1 });
    await page.click('#btn-next');
    const firstRequest = await pending;
    const cancelled = page.waitForEvent('requestfailed', req => req === firstRequest);
    await page.click('#btn-back');
    await cancelled;
    await check('layout');
    await page.click('#btn-next');
    await check('preview');
    await page.waitForSelector('#btn-do:enabled');
    assert.equal(await page.textContent('#preview-errors'), '');
    await page.click('#btn-back');
    await check('layout');
    await page.click('#stepbar [data-step="setup"]');
    await check('setup');
    assert.equal(await page.inputValue('#f-material'), 'srpp');
    assert.deepEqual(errors, []);
    console.log('Passed at width', width);
    await page.close();
  }
} finally {
  await browser.close();
}
