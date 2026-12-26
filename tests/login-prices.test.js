import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { alice } from './database.js';

test(
  'opening Wishclaw triggers shared pricing, stays usable, catches up on foreground and retries failures',
  { timeout: 80000 },
  async (t) => {
    const server = spawn(process.execPath, ['tests/demo-server.js', '3195', '--review'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    await once(server.stdout, 'data');
    const root = 'http://127.0.0.1:3195/';
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 360, height: 800 },
      serviceWorkers: 'block',
    });
    context.setDefaultTimeout(12000);
    const p = await context.newPage(),
      q = await context.newPage();
    const pending = Promise.withResolvers();
    let searches = 0;
    const errors = [];
    context.on('request', (r) => {
      if (['fetch', 'xhr', 'websocket'].includes(r.resourceType()) && !r.url().startsWith(root))
        errors.push(r.url());
    });
    for (const page of [p, q]) page.on('pageerror', (e) => errors.push(e.message));
    await context.route('**/sample/cards/search**', async (route) => {
      searches++;
      await pending.promise;
      await route.continue();
    });
    const activity = (page, text) => page.locator('#priceActivity').filter({ hasText: text }).waitFor();
    await p.goto(root);
    await activity(p, /Refreshing prices/);
    await p.selectOption('#activeList', 'all');
    const island = p.locator('#cardRows tr').filter({ hasText: 'Island' });
    await island.waitFor();
    assert.equal(await island.locator('.estimate').innerText(), '—');
    await q.goto(root + '?shopper=2');
    await activity(q, /Price check deferred/);
    assert.equal(await q.innerText('#greeting'), 'Hello, River!');
    await q.selectOption('#activeList', { label: 'Trade binder' });
    await q.locator('.estimate').filter({ hasText: '—' }).waitFor();
    pending.resolve();
    await activity(p, /Prices updated across lists · 1/);
    await island.locator('.estimate').filter({ hasText: '$1.25' }).waitFor();
    assert.match(await p.innerText('#priceTime'), /Latest price check/);
    assert.equal(searches, 1);
    await q.locator('.estimate').filter({ hasText: '$1.25' }).waitFor();
    await q.selectOption('#activeList', { label: "Sophie's List" });
    await q.locator('a.name').getByText('Lightning Bolt').waitFor();
    assert.equal(await q.locator('a.name').count(), 2);
    assert.equal(await q.locator('#purchases .receipt').count(), 0);
    assert.match(await q.textContent('#historyRows'), /Sophie's MagicCon List.*?Path to Exile/s);
    await q.close();
    const start = () =>
      p
        .waitForResponse(
          (r) =>
            r.url().endsWith('/demo/daily_prices') && r.request().postDataJSON().args.p_action === 'start',
        )
        .then((r) => r.json());
    const check = start();
    await p.reload();
    assert.deepEqual((await check).data.cards, []);
    assert.equal(searches, 1);
    const rpc = async (rpc, args = {}) =>
      (await (await p.request.post(root + 'demo/' + rpc, { data: { user: alice, rpc, args } })).json()).data;
    const id = await rpc('create_shopping_list', {
      p_name: 'New',
      p_cards: [{ name: 'Sol Ring', setCode: 'tst', collectorNumber: '1', finish: 'nonfoil' }],
    });
    assert.ok(id);
    const snapshot = () => rpc('shopping_snapshot', { p_list_id: id }).then((data) => data.items[0]);
    await p.route('**/sample/cards/tst/1', (route) => route.abort());
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await activity(p, /1 failed/);
    assert.equal((await snapshot()).price_checked_at, null);
    await p.unroute('**/sample/cards/tst/1');
    await p.reload();
    await activity(p, /Prices updated across lists · 1/);
    assert.equal((await snapshot()).estimated_price, 1.25);
    assert.deepEqual(errors, []);
  },
);
