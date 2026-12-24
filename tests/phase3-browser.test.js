import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { alice } from './database.js';

test(
  'All Lists, shopping, density, two faces, cached previews and offline purchase routing',
  { timeout: 100000 },
  async (t) => {
    const server = spawn(process.execPath, ['tests/demo-server.js', '3196'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    await once(server.stdout, 'data');
    const root = 'http://127.0.0.1:3196/';
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());
    const p = await browser.newPage();
    p.setDefaultTimeout(10000);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('request', (r) => {
      if (/supabase|scryfall|jsdelivr/.test(new URL(r.url()).hostname)) errors.push(r.url());
    });
    const rpc = async (rpc, args = {}) =>
      (await (await p.request.post(root + 'demo/' + rpc, { data: { user: alice, rpc, args } })).json()).data;
    const other = await rpc('create_shopping_list', {
      p_name: 'Extras',
      p_cards: [{ name: 'Island', qty: 2 }],
    });
    assert.ok(other);
    await p.goto(root);
    await p.getByText(/Available offline/).waitFor();
    assert.equal(await p.innerText('#greeting'), 'Hello, Ash!');
    await p.click('#shopMode');
    await p.selectOption('#activeList', 'all');
    const rows = p.locator('#cardRows tr:visible');
    const binder = rows.filter({ hasText: 'Trade binder' });
    await binder.locator('img').waitFor();
    for (const width of [320, 390, 768, 1280]) {
      await p.setViewportSize({ width, height: 820 });
      for (const density of ['compact', 'expanded']) {
        await p.click('#' + density);
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.equal(await p.getAttribute('#' + density, 'aria-pressed'), 'true');
        assert.equal(await rows.locator('button.buy:visible').count(), await rows.count());
        assert.ok(await p.isHidden('#createList'));
        assert.ok(await p.isHidden('.delete-item'));
      }
    }
    await p.setViewportSize({ width: 390, height: 844 });
    await p.getByRole('button', { name: 'Buy one copy of Sol Ring' }).click();
    assert.match(await p.innerText('#buyInfo'), /MagicCon weekend · 1 outstanding/);
    await p.click('#buyCancel');
    await binder.locator('.buy').click();
    assert.ok(await p.isEditable('#copies'));
    assert.ok(await p.isEnabled('#more'));
    assert.ok(await p.isEnabled('#allCopies'));
    await p.click('#buyCancel');
    await p.fill('#search', 'Island');
    assert.equal(await rows.count(), 2);
    await p.fill('#search', 'Trade binder');
    assert.equal(await rows.count(), 1);
    await binder.locator('.thumb').click();
    await p.waitForSelector('#previewImage img[alt=Island]');
    await p.click('#flip');
    await p.waitForSelector('#previewImage img[alt="Moonlit Passage"]');
    await p.keyboard.press('Escape');
    await p.fill('#search', 'Counterspell');
    assert.equal(await rows.count(), 0);
    await p.click('#purchases .thumb');
    await p.waitForSelector('#previewImage img');
    assert.match(await p.innerText('#previewPrinting'), /Requested printing · TST #4/);
    assert.match(await p.innerText('#previewDetails'), /purchased/);
    await p.click('#closePreview');
    await p.click('#compact');
    await p.context().setOffline(true);
    await p.reload();
    await p.waitForSelector('#syncState[data-state="Offline"]');
    assert.equal(await p.inputValue('#activeList'), 'all');
    assert.equal(await p.getAttribute('#compact', 'aria-pressed'), 'true');
    assert.equal(await p.getAttribute('#shopMode', 'aria-pressed'), 'true');
    await binder.locator('.thumb img').click();
    await p.waitForSelector('#previewImage img');
    await p.click('#flip');
    await p.waitForSelector('#previewImage img[alt="Moonlit Passage"]');
    await p.click('#closePreview');
    await binder.locator('.buy').click();
    await p.click('#more');
    await p.click('#buyConfirm');
    await p
      .locator('#outbox')
      .getByText(/Trade binder/)
      .waitFor();
    await p.context().setOffline(false);
    const receipt = p.locator('#purchases .receipt').filter({ hasText: 'Trade binder' });
    await receipt.waitFor();
    const state = await rpc('all_shopping_snapshot');
    assert.equal(state.items.find((i) => i.list_id === other).quantity, 2);
    assert.equal(state.items.find((i) => i.item_name === 'Island' && i.purchased).quantity, 2);
    await receipt.locator('[data-undo]').click();
    await receipt.waitFor({ state: 'detached' });
    await p.click('#shopMode');
    assert.ok(await p.isHidden('#removeList'));
    assert.ok(await p.isHidden('#export'));
    await p.route('**/sample/cards/collection', (r) => r.abort());
    await p.goto(root + '?shopper=2');
    await p.getByText(/Available offline/).waitFor();
    assert.equal(await p.innerText('#greeting'), 'Hello, River!');
    assert.equal(await p.getAttribute('#compact', 'aria-pressed'), 'false');
    assert.equal(await p.getAttribute('#shopMode', 'aria-pressed'), 'false');
    await p.locator('.thumb').first().click();
    await p.getByText('Artwork unavailable', { exact: true }).waitFor();
    assert.match(await p.innerText('#previewDetails'), /wanted/);
    await p.click('#closePreview');
    await p.route('**/demo/all_shopping_snapshot', (r) => r.abort(), { times: 1 });
    await p.selectOption('#activeList', 'all');
    await p.getByText('Refresh failed', { exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    await p.click('#refresh');
    await binder.waitFor();
    assert.deepEqual(errors, []);
  },
);
