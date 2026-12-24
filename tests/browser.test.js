import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

test(
  'mobile + desktop shoppers, list races, missed events, pricing and restore',
  { timeout: 120000 },
  async (t) => {
    const server = spawn(process.execPath, ['tests/demo-server.js', '3197'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    await once(server.stdout, 'data');
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());
    const errors = [];
    async function open(mobile) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 360, height: 800 } : { width: 1280, height: 900 },
      });
      const p = await context.newPage();
      p.setDefaultTimeout(5000);
      p.on('pageerror', (e) => {
        console.error(e);
        errors.push(e.message);
      });
      await p.goto('http://127.0.0.1:3197/' + (mobile ? '' : '?shopper=2'));
      await p.locator('#syncState').getByText('Live').waitFor();
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      return p;
    }
    const p = await open(true),
      q = await open(false);
    const rows = p.locator('#cardRows tr[data-id]');
    const switchTo = (index) => p.selectOption('#activeList', { index });
    for (const width of [320, 360, 390, 430]) {
      await p.setViewportSize({ width, height: 800 });
      await p.fill('#search', 'missing-card-xyz');
      const empty = p.locator('#emptyCards');
      assert.equal(await empty.innerText(), 'No cards match your filters.');
      assert.ok((await empty.boundingBox()).width >= width - 32);
      assert.ok(await p.isHidden('#cardTable'));
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await p.fill('#search', '');
      assert.ok(await empty.isHidden());
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await p.setViewportSize({ width: 360, height: 800 });
    const endpoint = '**/demo/shopping_snapshot';
    await p.route(endpoint, (r) => r.abort(), { times: 1 });
    await switchTo(1);
    await p.getByText('Refresh failed', { exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    for (const id of ['save', 'export', 'removeList', 'load', 'addCard'])
      assert.ok(await p.isDisabled('#' + id));
    await p.click('#refresh');
    await p.locator('a.name').getByText('Island').waitFor();
    let release;
    const hold = new Promise((resolve) => (release = resolve));
    const paused = Promise.withResolvers();
    await p.route(
      endpoint,
      async (r) => {
        const response = await r.fetch();
        paused.resolve();
        await hold;
        await r.fulfill({ response });
      },
      { times: 1 },
    );
    await switchTo(0);
    await paused.promise;
    assert.equal(await rows.count(), 0);
    await switchTo(1);
    await p.locator('a.name').getByText('Island').waitFor();
    release();
    await p.waitForTimeout(150);
    assert.equal(await p.innerText('a.name'), 'Island');
    await switchTo(0);
    const single = p.getByRole('button', { name: 'Buy one copy of Sol Ring' });
    await single.click();
    assert.equal(await p.inputValue('#copies'), '1');
    assert.ok(await p.locator('#copies').evaluate((el) => el.readOnly));
    for (const id of ['fewer', 'more', 'allCopies']) assert.ok(await p.isDisabled('#' + id));
    await p.fill('#buyPaid', '2.25');
    await p.click('#buyCancel');
    assert.equal(await rows.count(), 3);
    assert.equal(await p.locator('#outbox .queued').count(), 0);
    await single.click();
    assert.equal(await p.inputValue('#buyPaid'), '');
    await p.fill('#buyPaid', '1.75');
    await p.fill('#buyVendor', 'Table 8');
    assert.equal(await p.innerText('#buySummary'), '0 left · $1.75 total');
    await p.route('**/demo/shop_purchase', (route) => route.abort(), { times: 1 });
    await p.click('#buyConfirm');
    await p
      .locator('#offlineNote')
      .getByText(/Purchase not confirmed/)
      .waitFor();
    assert.equal(await rows.count(), 3);
    await p.click('#refresh');
    await p
      .locator('#purchases')
      .getByText(/Sol Ring/)
      .waitFor();
    const receipt = p.locator('#purchases .receipt').filter({ hasText: 'Sol Ring' });
    assert.match(await receipt.innerText(), /Table 8.*\$1\.75 paid each/);
    await receipt.locator('[data-undo]').click();
    await single.waitFor();
    await p.waitForFunction(() => document.querySelectorAll('#cardRows tr[data-id]').length === 3);
    await p.selectOption('#sortOrder', 'priority');
    assert.equal(await p.locator('a.name').first().innerText(), 'Sol Ring');
    await p.selectOption('#priorityFilter', 'High');
    assert.equal(await rows.count(), 1);
    await p.selectOption('.priority', 'Must Have');
    await p.waitForFunction(
      () =>
        document.querySelectorAll('.priority').length === 0 &&
        document.querySelector('#syncState').textContent === 'Live',
    );
    await p.selectOption('#priorityFilter', '');
    // Different browser contexts deliberately miss BroadcastChannel changes.
    await q.evaluate(() => window.dispatchEvent(new Event('offline')));
    await q.evaluate(() => window.dispatchEvent(new Event('online')));
    await q.waitForFunction(() => document.querySelector('.priority').value === 'Must Have');
    await q.locator('[data-buy]').first().click();
    await q.click('#allCopies');
    await q.click('#buyConfirm');
    await q.locator('#purchases').getByText(/River/).waitFor();
    assert.equal(await rows.count(), 3);
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await p.locator('#purchases').getByText(/River/).waitFor();
    assert.equal(await rows.count(), 2);
    await p.locator('[data-undo]').first().click();
    await p.waitForFunction(() => document.querySelectorAll('#cardRows tr[data-id]').length === 3);
    await p.waitForFunction(
      () =>
        document.querySelector('#historyRows').innerText.includes('Undone') ||
        document.querySelector('#historyRows').textContent.includes('Undone'),
    );
    assert.equal(await rows.count(), 3);
    await p.click('[data-receipt]');
    await p.fill('#vendor', 'Booth 19');
    await p.fill('#paid', '2.00');
    await p.click('#receiptForm button[type=submit]');
    await p.waitForFunction(() => document.querySelector('#historyRows').textContent.includes('Booth 19'));
    await p.route('**/sample/cards/tst/1', (route) => route.abort());
    await p.click('#load');
    await p.waitForFunction(() => !document.querySelector('#load').disabled);
    assert.match(await p.innerText('#cardRows'), /\$4.20/);
    assert.match(await p.innerText('#cardRows'), /\$8.00/);
    assert.match(await p.innerText('#cardRows'), /\$12.00/);
    const download = p.waitForEvent('download');
    await p.click('#save');
    const file = await download;
    const path = await file.path();
    const data = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(data.name, 'MagicCon weekend');
    assert.equal(data.items[3].price_paid, 2);
    assert.equal(data.items[3].estimated_price, 4.2);
    await p.click('#createList');
    await p.selectOption('#creationMethod', 'json');
    await p.setInputFiles('#newListFile', {
      name: 'backup.json',
      mimeType: 'application/json',
      buffer: await readFile(path),
    });
    await p.getByText(/Restore as a new/).waitFor();
    await p.fill('#newListName', 'Recovered');
    await p.click('#saveNewList');
    await p
      .locator('#listHeading')
      .getByText(/Recovered/)
      .waitFor();
    await p
      .locator('#purchases')
      .getByText(/Imported/)
      .waitFor();
    assert.match(await p.innerText('#purchases'), /Imported/);
    assert.match(await p.textContent('#spent'), /^\$8.00/);
    // A second tab in the same context receives the simulated live change.
    const peer = await p.context().newPage();
    await peer.goto('http://127.0.0.1:3197/?shopper=2');
    await peer.waitForSelector('.priority');
    await peer.selectOption('#activeList', { label: 'Recovered' });
    await peer
      .locator('#purchases')
      .getByText(/Imported/)
      .waitFor();
    await peer.locator('.priority').first().selectOption('Opportunistic');
    await p.waitForFunction(() =>
      Array.from(document.querySelectorAll('.priority')).some((select) => select.value === 'Opportunistic'),
    );
    const originalCount = await rows.count();
    p.once('dialog', (dialog) => dialog.accept());
    await p.locator('.delete-item').first().click();
    await p.waitForFunction(
      (n) => document.querySelectorAll('#cardRows tr[data-id]').length === n - 1,
      originalCount,
    );
    // Simulate an older shared list followed by two per-owner defaults.
    for (const [shopper, expected] of [
      [p, 1],
      [q, 2],
    ]) {
      await shopper.route('**/demo/shopping_lists', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        for (const [index, letter] of [
          [1, 'a'],
          [2, 'b'],
        ]) {
          json.data[index].is_default = true;
          json.data[index].created_by = letter
            .repeat(32)
            .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
        }
        await route.fulfill({ response, json });
      });
      await shopper.reload();
      await shopper.locator('#syncState').getByText('Live').waitFor();
      assert.equal(await shopper.locator('#activeList').evaluate((s) => s.selectedIndex), expected);
      await shopper.selectOption('#activeList', { index: 0 });
      await shopper.click('#refresh');
      await shopper.locator('#syncState').getByText('Live').waitFor();
      assert.equal(await shopper.locator('#activeList').evaluate((s) => s.selectedIndex), 0);
    }
    assert.deepEqual(errors, []);
  },
);
