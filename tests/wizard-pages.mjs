// Integration test against the local Flask app, using the team DXF fixture.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  args: ['--enable-unsafe-swiftshader']});
try {
  for (const [width, height] of [[1366, 840], [390, 840], [844, 390]]) {
    const page = await browser.newPage({viewport: {width, height}});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', async dialog => {
      errors.push('Unexpected browser dialog: ' + dialog.message());
      await dialog.dismiss();
    });
    page.on('popup', async popup => {
      errors.push('Unexpected new window');
      await popup.close();
    });
    let initialNav;
    const check = async step => {
      assert.equal(new URL(page.url()).pathname, step === 'setup' ? '/' : '/' + step);
      assert.deepEqual(await page.locator('.step:visible').evaluateAll(nodes => nodes.map(n => n.dataset.step)), [step]);

      assert.equal(await page.locator('#wiz-body').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      const section = await page.locator('.step:visible').boundingBox();
      const nav = await page.locator('#wiz-body > #wiz-nav').boundingBox();
      assert.ok(Math.abs(nav.x - section.x) < 1 && Math.abs(nav.width - section.width) < 1);
      initialNav ??= nav;
      assert.deepEqual(nav, initialNav);
      if (step === 'layout') {
        const canvas = await page.locator('#layout-canvas').boundingBox();
        assert.ok(canvas.height > 50 && canvas.y + canvas.height <= nav.y);
        assert.ok(Math.abs(canvas.width - section.width) < 1);
        assert.equal(await page.locator('#layout-hint, #layout-info, #layout-toolbar').count(), 0);
        assert.ok(await page.evaluate(() => ['html', '#wiz-body', '.step[data-step="layout"]'].every(selector => {
          const el = document.querySelector(selector);
          return el.scrollHeight <= el.clientHeight;
        })));
      }
    };
    await page.goto('http://127.0.0.1:7790/');
    await check('setup');
    assert.equal(await page.locator('#stepbar, #wiz-header').count(), 0);
    await page.click('#machine-link');
    await check('settings');
    await page.waitForSelector('#machine-form input:enabled');
    assert.equal(await page.inputValue('[name=wasteboard]'), '0.008');
    await page.click('#btn-back');
    await check('setup');
    const setupWidth = await page.locator('.step:visible').evaluate(el => el.clientWidth);
    assert.equal(await page.isVisible('#dropzone'), true);
    const thickness = page.getByLabel('Thickness', {exact:true});
    const unit = page.locator('#thickness-unit');
    assert.equal(await unit.getAttribute('title'), null);
    assert.equal(await page.isVisible('#parts-mode-note'), false);
    assert.equal(await thickness.inputValue(), '0.25');
    await unit.click();
    assert.equal(await unit.innerText(), 'mm');
    assert.equal(await thickness.inputValue(), '6.35');
    await thickness.fill('12');
    await unit.click();
    assert.equal(await thickness.inputValue(), '0.47244094');
    await unit.click();
    assert.equal(await thickness.inputValue(), '12');
    await unit.click();
    await thickness.fill('1/4');
    await thickness.blur();
    assert.equal(await thickness.inputValue(), '0.25');
    const materials = page.getByRole('group', {name: 'Material', exact: true});
    assert.deepEqual(await materials.locator('label').allInnerTexts(), ['Plywood', 'Aluminum', 'Polycarbonate', 'SRPP']);
    await materials.getByText('Aluminum').click();
    assert.equal(await page.inputValue('#f-material input:checked'), 'aluminum_6061');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.inputValue('#f-material input:checked'), 'polycarbonate');
    await materials.getByText('SRPP').click();
    await page.click('#btn-next');
    await check('setup');
    assert.match(await page.innerText('#setup-errors'), /Upload at least one DXF/);

    await check('setup');
    assert.ok(await page.isVisible('#setup-errors'));
    await page.setInputFiles('#f-dxf', {name:'bad.txt', mimeType:'text/plain', buffer:Buffer.from('bad')});
    assert.match(await page.innerText('#setup-errors'), /choose a .dxf/);
    await page.route('**/part-outline', route => route.fulfill({
      status:400, json:{error:'Malformed drawing'}
    }), {times:1});
    await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
    await page.getByText('Could not read DXF: Malformed drawing').waitFor();
    await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
    await page.waitForSelector('#parts-list li');
    assert.equal(await page.textContent('#setup-errors'), '');
    await page.click('#stock-custom');
    await page.fill('#stock-width', '50');
    await page.fill('#stock-height', '8');
    await page.click('#btn-next');
    assert.match(await page.innerText('#stock-errors'), /Maximum stock/);
    await page.fill('#stock-width', '4');
    await page.click('#btn-next');
    await check('layout');
    await page.click('#btn-next');
    assert.match(await page.innerText('#layout-errors'), /inside the stock/);
    await page.click('#btn-back');
    await page.fill('#stock-width', '12');
    await page.click('#stock-unit');
    assert.equal(await page.inputValue('#stock-width'), '304.8');
    assert.equal(await page.inputValue('#stock-height'), '203.2');
    await page.click('#stock-unit');
    await page.click('#btn-next');
    await check('layout');
    assert.equal(await page.locator('.step:visible').evaluate(el => el.clientWidth), setupWidth);
    await page.goBack();
    await check('setup');
    assert.equal(await page.locator('#parts-list li').count(), 1);
    await page.goForward();
    await check('layout');
    const sheet = await page.locator('#layout-canvas').boundingBox();
    const scale = Math.min((sheet.width - 2) / 12, (sheet.height - 2) / 8) * .8;
    const x = sheet.x + sheet.width / 2 - 3.5 * scale;
    const y = sheet.y + sheet.height / 2 + 2.5 * scale;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2 * scale, y - scale, {steps: 4});
    await page.mouse.up();
    await page.click('#btn-next');
    await check('toolpaths');
    await page.click('#btn-next');
    assert.match(await page.innerText('#toolpaths-errors'), /Select at least/);
    const drawing = page.locator('#feature-drawing');
    const selected = page.locator('.feature-row.selected');
    await page.locator('.feature-row').first().hover();
    assert.equal(await selected.count(), 1);
    await page.mouse.move(1, 1);
    assert.equal(await selected.count(), 0);
    await drawing.locator(':scope > circle').nth(1).click();
    await page.mouse.move(1, 1);
    assert.match(await selected.innerText(), /Region 2/);
    await drawing.click({position: {x: 8, y: 8}});
    assert.equal(await selected.count(), 0);
    await page.click('#auto-cuts');
    const bores = page.locator('.bore-markers circle');
    assert.equal(await bores.count(), 2);
    assert.equal(await bores.first().evaluate(el => getComputedStyle(el).stroke), 'rgb(255, 255, 255)');
    const selectGroup = name => page.getByRole('button', {name: 'Select all ' + name}).click();
    await selectGroup('holes');
    assert.equal(await page.locator('.bore-markers .selected').count(), 2);
    await page.locator('.tool-choice [value=detail]').click();
    await page.getByRole('button', {name:'Depth', exact:true}).click();
    await page.fill('.depth input:visible', '0.08');
    await page.getByText('Done', {exact:true}).click();
    assert.deepEqual(await page.locator('.depth input:visible').evaluateAll(xs => xs.map(el => el.value)), ['0.08','0.08']);
    assert.deepEqual(await bores.evaluateAll(xs => xs.map(el => el.getAttribute('r'))), ['0.0625','0.0625']);
    await selectGroup('contours');
    assert.equal(await page.locator('#feature-drawing > path.selected').count(), 1);
    await selectGroup('pockets');
    assert.equal(await page.locator('#feature-drawing > circle.selected').count(), 1);
    await page.getByText('Done', {exact:true}).click();
    const mapBeforeScroll = await page.locator('#feature-drawing').boundingBox();
    const scroll = await page.locator('#feature-list').evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    assert.ok(scroll > 0);
    assert.deepEqual(await page.locator('#feature-drawing').boundingBox(), mapBeforeScroll);
    await page.click('#clear-cuts');
    const rows = page.locator('.feature-row');
    const last = rows.last();
    assert.equal(await page.locator('#cut-guide').count(), 0);
    assert.deepEqual(await last.locator('.operation button').allTextContents(), ['Hole', 'Pocket', 'Contour', 'None']);
    assert.match(await last.innerText(), /Region 4/);
    await last.getByText('Pocket', {exact:true}).click();
    assert.equal(await last.locator('[value=drill]').isVisible(), false);
    await last.locator('[value=detail]').click();
    const diagram = await page.locator('#feature-drawing').boundingBox();
    await rows.first().locator('[value=contour]').click();
    assert.equal(await rows.first().locator('[value=detail]').getAttribute('aria-pressed'), 'true');
    await last.locator('[value=hole]').click();
    assert.equal(await last.locator('[value=drill]').getAttribute('aria-pressed'), 'true');
    await last.locator('[value=main]').click();
    assert.equal(await page.locator('.bore-markers circle').getAttribute('r'), '0.125');
    assert.deepEqual(await page.locator('#feature-drawing').boundingBox(), diagram);
    await page.click('#clear-cuts');
    await page.click('#feature-drawing > circle:last-of-type');
    await rows.nth(2).locator('[value=hole]').click();
    await page.getByRole('button', {name:'Depth', exact:true}).click();
    await page.fill('.depth input:visible', '0.1');
    await page.click('#machine-link');
    await check('settings');
    await page.click('#btn-back');
    await check('toolpaths');
    assert.equal(await page.inputValue('.depth input:visible'), '0.1');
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
    await check('toolpaths');
    const result = page.waitForResponse('**/process-job');
    await page.click('#btn-next');
    const program = await (await result).json();
    assert.deepEqual(program.stock, {width:12,height:8});
    assert.ok(Math.abs(program.parts[0].place_x - 2) < .1);
    assert.ok(Math.abs(program.parts[0].place_y - 1) < .1);
    await check('preview');
    assert.equal(await page.locator('.step:visible').evaluate(el => el.clientWidth), setupWidth);
    await page.waitForSelector('#btn-do:enabled');
    assert.equal(await page.textContent('#preview-errors'), '');
    assert.equal(await page.locator('#wiz-summary, .step p[role="alert"], #f-tool').count(), 0);
    const slider = page.locator('#toolpath-scrubber');
    await page.click('#next-move');
    assert.equal(await slider.inputValue(), '1');
    await page.click('#previous-move');
    assert.equal(await slider.inputValue(), '0');
    await page.click('#end-button');
    assert.equal(await slider.inputValue(), await slider.getAttribute('max'));
    await page.selectOption('#playback-speed', '10');
    await page.click('#play-button');
    await page.waitForFunction(() => document.querySelector('#toolpath-scrubber').valueAsNumber > 0);
    await page.click('#play-button');
    assert.equal(await page.getAttribute('#play-button', 'aria-label'), 'Play');
    await page.click('#restart-button');
    assert.equal(await slider.inputValue(), '0');
    await slider.press('ArrowRight');
    assert.equal(await slider.inputValue(), '1');
    await page.click('#reset-view');
    const download = page.waitForEvent('download');
    await page.click('#btn-do');
    assert.match((await download).suggestedFilename(), /[.]nc$/);
    await check('preview');
    await page.click('#btn-back');
    await check('toolpaths');
    await page.click('#btn-back');
    await check('layout');
    await page.click('#btn-back');
    await check('setup');
    assert.equal(await page.inputValue('#f-material input:checked'), 'srpp');
    await page.route('**/part-outline', route => route.fulfill({
      json: {success: true, name: 'oversize', width: 60, height: 3,
        outline: [[0,0],[60,0],[60,3],[0,3]]}
    }), {times:1});
    await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
    await page.getByText('oversize', {exact:true}).waitFor();
    if (width > 600) {
      const cards = await page.locator('#parts-list li').evaluateAll(items => items.map(el => el.getBoundingClientRect()));
      assert.equal(cards[0].y, cards[1].y);
      assert.ok(cards[1].x > cards[0].x);
    }
    await page.click('#btn-next');
    await page.click('#btn-next');
    await check('layout');
    assert.match(await page.innerText('#layout-errors'), /exceed the machine/);
    await page.goto('http://127.0.0.1:7790/onshape/element-panel');
    assert.ok(await page.isVisible('#connect-page'));
    assert.equal(await page.isVisible('#wizard'), false);
    assert.deepEqual(errors, []);
    console.log('Passed at width', width);
    await page.close();
  }
} finally {
  await browser.close();
}
