import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { chromium } from 'playwright';

test(
  'offline reload and browser restart, account isolation, replay, conflicts and lost acknowledgement',
  { timeout: 120000 },
  async (t) => {
    const server = spawn(process.execPath, ['tests/demo-server.js', '3198'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    await once(server.stdout, 'data');
    const root = 'http://127.0.0.1:3198/';
    const errors = [];
    const profile = await mkdtemp('/tmp/phase2-browser-');
    const options = {
      executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
      args: ['--no-sandbox'],
      viewport: { width: 360, height: 800 },
    };
    const launch = async (offline = false) => {
      const context = await chromium.launchPersistentContext(profile, options);
      context.setDefaultTimeout(10000);
      context.on('page', watch);
      await context.setOffline(offline);
      return context;
    };
    function watch(page) {
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('request', (r) => {
        if (/supabase|scryfall|jsdelivr/.test(new URL(r.url()).hostname)) errors.push(r.url());
      });
    }
    let context = await launch();
    t.after(() => context.close());
    let p = context.pages()[0];
    watch(p);
    const state = (page, label) =>
      page.waitForFunction((v) => document.querySelector('#syncState')?.textContent === v, label);
    const ready = async (page) => {
      await state(page, 'Live');
      await page.getByText(/Available offline/).waitFor();
    };
    await p.goto(root);
    await ready(p);
    await p.selectOption('#activeList', { index: 1 });
    await p.locator('a.name').getByText('Island').waitFor();
    await p.reload();
    await ready(p);
    assert.equal(await p.innerText('a.name'), 'Island');
    await context.setOffline(true);
    await p.reload();
    await state(p, 'Offline');
    await p.selectOption('#activeList', { index: 0 });
    await p.getByRole('button', { name: 'Buy copies of Path to Exile' }).click();
    await p.click('#more');
    await p.fill('#buyPaid', '2.50');
    await p.fill('#buyVendor', 'Offline booth');
    await p.click('#buyConfirm');
    await state(p, 'Pending Sync · Offline');
    assert.ok(await p.isDisabled('#save'));
    await p.reload();
    await state(p, 'Pending Sync · Offline');
    await context.close();

    context = await launch(true);
    p = context.pages()[0];
    watch(p);
    await p.goto(root);
    await state(p, 'Pending Sync · Offline');
    assert.match(await p.innerText('#outbox'), /2 × Path to Exile/);
    const other = await context.newPage();
    await other.goto(root + '?shopper=2');
    await other
      .locator('#authError')
      .getByText(/Reconnect/)
      .waitFor();
    assert.equal(await other.textContent('#outbox'), '');
    assert.equal(await other.locator('#cardRows tr').count(), 0);
    await other.close();
    await context.setOffline(false);
    await ready(p);
    await p
      .locator('#purchases')
      .getByText(/Offline booth/)
      .waitFor();
    assert.match(await p.textContent('#spent'), /^\$17.00/);
    assert.equal(await p.textContent('#progress'), '6 / 10');
    assert.equal(await p.locator('#outbox .queued').count(), 0);

    // The server commits but its reply never reaches the first shopper.
    await p.route(
      '**/demo/shop_purchase',
      async (route) => {
        const reply = await route.fetch();
        assert.equal((await reply.json()).data.status, 'confirmed');
        await route.abort();
      },
      { times: 1 },
    );
    await p.getByRole('button', { name: 'Buy one copy of Sol Ring' }).click();
    await p.click('#buyConfirm');
    await state(p, 'Sync error');
    await p.click('#refresh');
    await state(p, 'Live');
    await p
      .locator('#purchases')
      .getByText(/Sol Ring/)
      .waitFor();
    assert.equal(await p.locator('#historyRows .receipt').filter({ hasText: 'Sol Ring' }).count(), 1);
    await context.setOffline(true);
    await state(p, 'Offline');
    await p.getByRole('button', { name: 'Buy copies of Lightning Bolt' }).click();
    await p.click('#allCopies');
    await p.click('#buyConfirm');
    await state(p, 'Pending Sync · Offline');

    const peer = await chromium.launchPersistentContext('', options);
    t.after(() => peer.close());
    const q = peer.pages()[0];
    await q.goto(root + '?shopper=2');
    await ready(q);
    await q.getByRole('button', { name: 'Buy copies of Lightning Bolt' }).click();
    await q.click('#buyConfirm');
    await q
      .locator('#purchases')
      .getByText(/Lightning Bolt/)
      .waitFor();
    await context.setOffline(false);
    await state(p, 'Conflict');
    assert.match(await p.innerText('#outbox'), /1 outstanding/);
    await p.reload();
    await state(p, 'Conflict');
    assert.equal(await p.locator('#historyRows .receipt').filter({ hasText: 'Lightning Bolt' }).count(), 1);
    p.once('dialog', (dialog) => dialog.accept());
    await p.click('[data-dismiss]');
    await state(p, 'Live');
    // Signing out locks cached rows, but an unconfirmed intent remains owned by Ash.
    await context.setOffline(true);
    await state(p, 'Offline');
    await p.getByRole('button', { name: 'Buy one copy of Lightning Bolt' }).click();
    assert.equal(await p.innerText('#buyConfirm'), 'Save offline');
    await p.fill('#buyVendor', 'Offline single');
    await p.click('#buyConfirm');
    await state(p, 'Pending Sync · Offline');
    p.once('dialog', (dialog) => dialog.accept());
    await p.click('#signOut');
    await p.getByText('Signed out of the demo.').waitFor();
    await p.goto(root);
    await p
      .locator('#authError')
      .getByText(/Reconnect/)
      .waitFor();
    assert.equal(await p.locator('#cardRows tr').count(), 0);
    await context.setOffline(false);
    await ready(p);
    await p
      .locator('#purchases')
      .getByText(/Offline single/)
      .first()
      .waitFor();
    assert.equal(await p.locator('#outbox .queued').count(), 0);
    // Expire a short-lived mock session while disconnected.
    const expiring = await chromium.launchPersistentContext('', { ...options, serviceWorkers: 'block' });
    t.after(() => expiring.close());
    const short = expiring.pages()[0];
    await short.route('**/modules/demo.js', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace('{ user }', '{ user, expires_at:Date.now()/1000+4 }'),
      });
    });
    await short.goto(root);
    await state(short, 'Live');
    await expiring.setOffline(true);
    await short.locator('#app').waitFor({ state: 'hidden', timeout: 10000 });
    assert.equal(await short.locator('#cardRows tr').count(), 0);
    assert.deepEqual(errors, []);
  },
);
