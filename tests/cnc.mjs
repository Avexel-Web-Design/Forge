// Run against an isolated Flask test instance with a commissioned fixture.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { connectProjects, testStore } from './project-store.mjs';
import { enqueue } from '../cloud/cnc.mjs';

const store = testStore();
const base = 'http://127.0.0.1:7791';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await connectProjects(page, store);
  await page.route('**/api/cnc/**', async (route) => {
    const req = route.request();
    const request = new Request(req.url(), {
      method: req.method(),
      headers: { 'X-Cam-Account': '1', 'X-Cam-Staff': '1' },
      body: req.postDataBuffer() ?? undefined,
    });
    const res = req.url().endsWith('/send')
      ? await enqueue(request, fetch, store)
      : await store(request);
    await route.fulfill({ status: res.status, json: await res.json() });
  });
  // Check the server-rendered first paint before the wizard can change steps.
  const initial = await browser.newPage({ javaScriptEnabled: false });
  await initial.goto(base + '/settings');
  assert.ok(await initial.isVisible('[data-step="settings"] h2'));
  assert.equal(await initial.isVisible('[data-step="setup"]'), false);
  assert.equal(await initial.isVisible('#btn-next'), false);
  assert.equal(await initial.isVisible('#machine-form'), false);
  await initial.close();
  await page.goto(base + '/settings');
  const receiver = page.getByRole('tab',{name:'AltMill receiver'});
  await page.waitForSelector('#machine-form input:enabled');
  await page.setViewportSize({width:390,height:844});
  const tabs = page.getByRole('tab');
  assert.equal(await tabs.count(),6);
  await tabs.first().focus();
  for (let i=0; i<6; i++) {
    assert.equal(await tabs.nth(i).getAttribute('aria-selected'),'true');
    assert.equal(await page.getByRole('tabpanel').count(),1);
    assert.ok(await page.locator('.settings-layout').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press('ArrowDown');
  }
  await page.setViewportSize({width:1280,height:720});
  await page.fill('[name=wasteboard]', '0.009');
  await page.getByRole('tab',{name:'Tool changer'}).click();
  await page.click('#machine-form button[type=submit]');
  await page.getByText('Saved for the team.').waitFor();
  await page.getByRole('tab',{name:'Through cuts'}).click();
  assert.equal(await page.inputValue('[name=wasteboard]'),'0.009');
  await receiver.click();
  await page.click('#cnc-pair');
  await page.waitForFunction(() => document.querySelector('#cnc-code').textContent.length === 36);
  const poll = async (key, ack = '') =>
    (
      await store(
        new Request(base + '/api/cnc/device', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key, 'X-Delivered': ack },
        }),
      )
    ).json();
  const { secret } = await poll(await page.textContent('#cnc-code'));
  await page.goto(base);
  await page.click('#add-folder');
  await page.fill('#entry-name', 'Robot');
  await page.click('#new-entry .primary');
  await page.getByRole('button', { name: 'Robot' }).waitFor();
  await page.click('#add-project');
  await page.fill('#entry-name', 'Intake');
  await page.click('#new-entry .primary');
  await page.waitForSelector('#wizard:visible');
  await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
  await page.waitForSelector('#parts-list li');
  await page.click('#btn-next');
  await page.click('#btn-next');
  await page.click('#auto-cuts');
  const result = page.waitForResponse('**/process-job');
  await page.click('#btn-next');
  const program = await (await result).json();
  if (process.env.TEST_DRAFT) {
    assert.ok(program.draft_token);
    assert.equal(program.filename, null);
    assert.ok(await page.isDisabled('#cnc-send'));
    assert.doesNotMatch(
      await page.innerText('#cut-checks'),
      /usable Z|feeds and speeds|Tool changes are unverified/,
    );
    const pending = page.waitForEvent('download');
    await page.click('#btn-do');
    const draft = await pending;
    assert.match(draft.suggestedFilename(), /^SIMULATION-ONLY-/);
    assert.equal(await draft.failure(), null);
  } else {
    assert.ok(program.filename, JSON.stringify(program.preflight || program.error));
    assert.equal(await page.isVisible('#cnc-pair'), false);
    await page.click('#cnc-send');
    await page.getByText(/Queued · AltMill/).waitFor();
    const job = await poll(secret);
    assert.equal(job.folder, 'Robot');
    assert.equal(job.name, 'Intake.nc');
    const download = await fetch(base + '/download/' + program.filename);
    assert.deepEqual(
      Buffer.concat(job.chunks.map((chunk) => Buffer.from(chunk, 'base64'))),
      Buffer.from(await download.arrayBuffer()),
    );
    await poll(secret, job.id);
    await page.getByText(/Delivered · AltMill/).waitFor();
    assert.equal(await page.isVisible('#cnc-history'),false);
    await page.goto(base + '/settings');
    await receiver.click();
    await page.locator('#cnc-history').getByText(/Delivered · Robot/).waitFor();
  }
} finally {
  await browser.close();
}
