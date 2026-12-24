import {connectProjects,testStore} from './project-store.mjs';
// Integration test against the local Flask app, using the team DXF fixture.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  args: ['--enable-unsafe-swiftshader']});
// The origin snaps to a part's outline box corners even where the part has no vertex.
async function checkOutlineSnap() {
  const page = await browser.newPage({viewport: {width: 1366, height: 840}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await connectProjects(page, testStore());
  await page.goto('http://127.0.0.1:7790/');
  await page.click('#add-project');
  await page.fill('#entry-name', 'Outline snap');
  await page.click('#new-entry .primary');
  await page.waitForSelector('#wizard:visible');
  await page.route('**/part-outline', route => route.fulfill({
    json: {success: true, name: 'diamond', width: 2, height: 2,
      outline: [[1,0],[2,1],[1,2],[0,1]]}
  }));
  await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
  await page.waitForSelector('#parts-list li');
  await page.click('#btn-next');
  await page.fill('#stock-width', '12');
  await page.fill('#stock-height', '8');
  await page.press('#stock-height', 'Enter');
  await page.selectOption('#position-part', {index: 1});
  await page.fill('#position-x', '5');
  await page.fill('#position-y', '3');
  await page.press('#position-y', 'Enter');
  const rect = await page.locator('#layout-canvas').boundingBox();
  const k = Math.min((rect.width - 2) / 12, (rect.height - 2) / 8) * .8;
  const at = (x, y) => [rect.x + rect.width / 2 + (x - 6) * k, rect.y + rect.height / 2 - (y - 4) * k];
  let from = [0, 0];
  for (const corner of [[5, 3], [7, 3], [7, 5], [5, 5]]) {
    await page.mouse.move(...at(...from));
    await page.mouse.down();
    const [x, y] = at(...corner);
    await page.mouse.move(x + 4, y + 4, {steps: 5});
    await page.mouse.up();
    assert.equal(await page.inputValue('#origin-x'), String(corner[0]));
    assert.equal(await page.inputValue('#origin-y'), String(corner[1]));
    from = corner;
  }
  await page.mouse.click(rect.x + 5, rect.y + 5);  // empty space deselects the origin
  await page.selectOption('#position-part', {index: 1});
  await page.fill('#position-x', '4.5');
  await page.press('#position-x', 'Enter');
  assert.equal(await page.inputValue('#origin-x'), '4.5');
  assert.equal(await page.inputValue('#origin-y'), '5');
  // Turning the part 45 degrees shrinks its upright box. The origin stays on the same corner.
  const [cx, cy] = at(5.5, 4);
  const handle = k + 26;
  await page.mouse.move(cx, cy - handle);
  await page.mouse.down();
  await page.mouse.move(cx + handle * Math.SQRT1_2, cy - handle * Math.SQRT1_2, {steps: 5});
  await page.mouse.up();
  assert.equal(await page.inputValue('#origin-x'), '4.792893');
  assert.equal(await page.inputValue('#origin-y'), '4.707107');
  assert.deepEqual(errors, []);
  console.log('Passed outline snap');
  await page.close();
}

try {
  await checkOutlineSnap();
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
    await connectProjects(page,testStore());
    await page.goto('http://127.0.0.1:7790/');
    await page.click('#add-project');
    await page.fill('#entry-name','Test plate');
    await page.click('#new-entry .primary');
    await page.waitForSelector('#wizard:visible');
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
    assert.equal(await page.isVisible('#stock-width'), false);
    await page.click('#btn-next');
    await check('layout');
    await page.fill('#stock-width', '50');
    await page.fill('#stock-height', '8');
    await page.click('#btn-next');
    assert.match(await page.innerText('#layout-errors'), /Maximum stock/);
    await page.fill('#stock-width', '4');
    await page.click('#btn-next');
    await check('layout');
    await page.click('#btn-next');
    assert.match(await page.innerText('#layout-errors'), /inside the stock/);
    await page.fill('#stock-width', '12');
    await page.click('#stock-unit');
    assert.equal(await page.inputValue('#stock-width'), '304.8');
    assert.equal(await page.inputValue('#stock-height'), '203.2');
    await page.click('#stock-unit');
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
    assert.ok(Math.abs(Number(await page.inputValue('#position-x')) - 2) < .1);
    await page.click('#stock-unit');
    await page.fill('#position-x', '50.8');
    await page.fill('#position-y', '25.4');
    await page.click('#stock-unit');
    assert.equal(await page.inputValue('#position-x'), '2');
    assert.equal(await page.inputValue('#position-y'), '1');
    const grabOrigin = async () => {
      const rect = await page.locator('#layout-canvas').boundingBox();
      const k = Math.min((rect.width - 2) / 12, (rect.height - 2) / 8) * .8;
      return {rect, k};
    };
    // Click the work-zero marker (stock corner by default) to select it.
    {
      const {rect, k} = await grabOrigin();
      await page.mouse.click(rect.x + rect.width / 2 - 6 * k + 1, rect.y + rect.height / 2 + 4 * k + 1);
      assert.ok(await page.isVisible('#origin-x'));
    }
    let originPx = [0, 0];
    const originAt = async (px, py) => {
      const rect = await page.locator('#layout-canvas').boundingBox();
      const k = Math.min((rect.width - 2) / 12, (rect.height - 2) / 8) * .8;
      const to = [rect.x + rect.width / 2 + (px - 6) * k + 1, rect.y + rect.height / 2 - (py - 4) * k + 1];
      const from = [rect.x + rect.width / 2 + (originPx[0] - 6) * k + 1, rect.y + rect.height / 2 - (originPx[1] - 4) * k + 1];
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(...to, {steps: 5});
      await page.mouse.up();
      originPx = [px, py];
      assert.equal(await page.inputValue('#origin-x'), String(px));
      assert.equal(await page.inputValue('#origin-y'), String(py));
    };
    await page.click('#origin-snap');
    await page.fill('#origin-x', '3.75');
    await page.fill('#origin-y', '1.25');
    await page.click('#origin-snap');
    assert.equal(await page.inputValue('#origin-x'), '3.75');
    assert.equal(await page.inputValue('#origin-y'), '1.25');
    await page.click('#origin-reset');
    assert.equal(await page.inputValue('#origin-x'), '0');
    await originAt(12, 8);
    await originAt(2, 1);
    await originAt(5, 2);
    {
      const rect = await page.locator('#layout-canvas').boundingBox();
      await page.mouse.click(rect.x + 5, rect.y + 5);  // empty space deselects the origin
      assert.ok(await page.isVisible('#stock-width'));
    }
    await page.selectOption('#position-part', {index: 1});
    const toolbar = await page.locator('#layout-tools').boundingBox();
    assert.ok((await page.locator("#position-part").boundingBox()).width > (width > 800 ? 320 : 150));
    const units = await page.locator('#stock-unit').boundingBox();
    assert.ok(Math.abs(toolbar.x + toolbar.width - units.x - units.width) < 1);
    const rect = await page.locator('#layout-canvas').boundingBox();
    const k = Math.min((rect.width - 2) / 12, (rect.height - 2) / 8) * .8;
    const mx = rect.x + rect.width / 2, my = rect.y + rect.height / 2;
    async function drag(fromX, fromY, toX, toY) {
      await page.mouse.move(fromX, fromY);
      await page.mouse.down();
      await page.mouse.move(toX, toY, {steps: 5});
      await page.mouse.up();
    }
    await drag(mx - 1.5*k, my + 1.5*k, mx + 4, my + 1.5*k);
    assert.equal(await page.inputValue('#position-x'), '3.5');
    assert.ok(Math.abs(Number(await page.inputValue('#position-y')) - 1) < .1);
    assert.equal(await page.inputValue('#origin-x'), '6.5');
    await drag(mx, my + 1.5*k, mx - 2, my + 3);
    assert.equal(await page.inputValue('#position-x'), '3.5');
    assert.equal(await page.inputValue('#position-y'), '2.5');
    assert.equal(await page.inputValue('#origin-y'), '3.5');
    const handle = 1.5*k + 26;
    await drag(mx, my - handle, mx + handle, my);
    assert.equal(await page.inputValue('#origin-x'), '5.5');
    assert.equal(await page.inputValue('#origin-y'), '3.5');
    await drag(mx + handle, my, mx, my - handle);
    await page.fill('#position-x', '2');
    await page.fill('#position-y', '1');
    await page.press('#position-y', 'Enter');
    assert.equal(await page.inputValue('#origin-x'), '5');
    assert.equal(await page.inputValue('#origin-y'), '2');
    assert.equal(await page.inputValue('#position-x'), '2');
    assert.equal(await page.inputValue('#position-y'), '1');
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
    const circles = drawing.locator(':scope > circle');
    const regions = page.locator('.feature-row');
    await circles.nth(0).click({modifiers:['Control']});
    await circles.nth(2).click({modifiers:['Shift']});
    assert.equal(await selected.count(), 2);
    await regions.nth(1).locator('[value=pocket]').click({modifiers:['Control']});
    assert.equal(await selected.count(), 3);
    assert.equal(await page.locator('.operation [value=none][aria-pressed=true]').count(), 4);
    await regions.nth(1).locator('strong').click({modifiers:['Shift']});
    assert.equal(await selected.count(), 2);
    await regions.first().locator('[value=hole]').click();
    assert.equal(await page.locator('.operation [value=hole][aria-pressed=true]').count(), 2);
    await regions.first().locator('[value=detail]').click();
    await regions.first().getByText('Depth', {exact:true}).click();
    await regions.first().locator('.depth input').fill('0.05');
    assert.equal(await regions.nth(2).locator('.depth input').inputValue(), '0.05');
    assert.equal(await regions.nth(2).locator('[value=detail]').getAttribute('aria-pressed'), 'true');
    assert.equal(await regions.nth(1).locator('[value=none]').getAttribute('aria-pressed'), 'true');
    await circles.nth(2).click({modifiers:['Control']});
    assert.equal(await selected.count(), 1);
    await regions.last().locator('strong').click({modifiers:['Shift']});
    assert.equal(await selected.count(), 2);
    assert.ok(await regions.first().locator('[value=drill]').isDisabled());
    await drawing.click({position:{x:8,y:8}});
    assert.equal(await selected.count(), 0);
    await page.click('#auto-cuts');
    const bores = page.locator('.bore-markers circle');
    assert.equal(await bores.count(), 2);
    assert.equal(await bores.first().evaluate(el => getComputedStyle(el).stroke), 'rgb(255, 255, 255)');
    const order = page.locator('#tool-order button');
    assert.equal(await order.count(), 2);
    const movedTool = await order.last().getAttribute('data-tool');
    const destination = await order.first().boundingBox();
    await order.last().hover();
    await page.mouse.down();
    await page.mouse.move(destination.x + 5, destination.y + 5);
    const slot = await page.locator("#tool-order .drop-slot").boundingBox();
    assert.ok(Math.abs(slot.x - destination.x) < 1);
    await page.mouse.up();
    assert.equal(await page.locator("#tool-order .drop-slot").count(), 0);
    assert.equal(await order.first().getAttribute('data-tool'), movedTool);
    const selectGroup = name => page.getByRole('button', {name: 'Select all ' + name}).click();
    await selectGroup('holes');
    assert.equal(await page.locator('.bore-markers .selected').count(), 2);
    await page.locator('.tool-choice [value=detail]').click();
    assert.equal(await page.locator('#tool-order [data-tool=drill]').count(), 0);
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
    assert.deepEqual(program.origin, {x:5,y:2});
    assert.match(program.gcode, /G0 X0.0000 Y0.0000/);
    assert.ok(Math.abs(program.parts[0].place_x - 2) < .1);
    assert.ok(Math.abs(program.parts[0].place_y - 1) < .1);
    await check('preview');
    assert.equal(await page.locator('.step:visible').evaluate(el => el.clientWidth), setupWidth);
    await page.waitForSelector('#cut-checks .hold');
    assert.match(await page.innerText('#cut-checks'), /Single tool/);
    assert.doesNotMatch(program.gcode, /^M6/m);
    assert.ok(await page.isEnabled('#btn-do'));
    assert.equal(program.filename, null);
    assert.doesNotMatch(await page.innerText('#cut-checks'), /usable Z/);
    assert.ok(await page.isDisabled('#cnc-send'));
    const pendingDraft = page.waitForEvent('download');
    await page.click('#btn-do');
    assert.match((await pendingDraft).suggestedFilename(), /^SIMULATION-ONLY-/);
    assert.equal(await page.textContent('#preview-errors'), '');
    assert.equal(await page.locator('#wiz-summary, .step p[role="alert"], #f-tool').count(), 0);
    await page.evaluate(() => {
      const original = GcodeViewer.prototype._layers;
      GcodeViewer.prototype._layers = function () {
        original.call(this);
        window.previewTest = this;
      };
    });
    await page.click('#show-path');
    await page.click('#show-material');
    assert.ok(await page.evaluate(() => !previewTest.stock.mesh.visible &&
      !previewTest.completedLine.visible && !previewTest.upcomingLine.visible));
    await page.click('#show-material');
    const stockDepth = () => page.evaluate(() => {
      const mesh = previewTest.stock.mesh;
      const heights = mesh.geometry.attributes.position;
      let sum = 0;
      for (let i = 0; i < heights.count; i++) sum += heights.getY(i);
      return sum;
    });
    const initialStock = await stockDepth();
    await page.click('#end-button');
    assert.ok(await stockDepth() < initialStock);
    await page.click('#restart-button');
    assert.equal(await stockDepth(), initialStock);
    await page.click('#show-path');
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
    assert.ok(await page.isEnabled('#btn-do'));
    await check('preview');
    await page.click('#btn-back');
    await check('toolpaths');
    await page.click('#btn-back');
    await check('layout');
    await page.click('#btn-back');
    await check('setup');
    assert.equal(await page.inputValue('#f-material input:checked'), 'srpp');
    await page.setInputFiles('#f-dxf', 'baywatch-coupon.dxf');
    await page.locator('#parts-list li').nth(1).waitFor();
    await page.click('#btn-next');
    await page.selectOption('#position-part', {index:2});
    await page.fill('#position-x', '6');
    await page.fill('#position-y', '5');
    await page.press('#position-y', 'Enter');
    await page.selectOption('#position-part', {index:1});
    assert.equal(await page.inputValue('#position-x'), '2');
    await page.selectOption('#position-part', {index:2});
    assert.equal(await page.inputValue('#position-x'), '6');
    assert.equal(await page.inputValue('#position-y'), '5');
    await page.click('#btn-back');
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
