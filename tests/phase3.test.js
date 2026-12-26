import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, alice } from './database.js';
import { updatePrices, matchesCard } from '../modules/pricing.js';
import { refreshDaily } from '../modules/daily-prices.js';
import { readFileSync } from 'node:fs';

const print = {
  name: 'Island',
  games: ['paper'],
  set: 'tst',
  collector_number: '1',
  finishes: ['foil', 'nonfoil', 'etched'],
  prices: { usd: '1.25', usd_foil: '4.20', usd_etched: '7.80' },
};

test('login quotes across lists, permissions, receipt safety and offline versions', async (t) => {
  const db = await database();
  t.after(() => db.close());
  const query = async (sql, ...args) => (await db.query(sql, args)).rows[0]?.v;
  const all = () => query('select all_shopping_snapshot() v');
  const create = async (name, finish) =>
    query(
      'select create_shopping_list($1,$2) v',
      name,
      JSON.stringify([{ name: 'Island', qty: 2, setCode: 'tst', collectorNumber: '1', finish }]),
    );
  const first = await create('First', 'nonfoil');
  const second = await create('Second', 'etched');
  await create('Third', 'foil');
  await db.query('update shopping_list_items set purchased=true,price_paid=9.99 where list_id=$1', [second]);
  const before = await all();
  assert.equal(before.items.length, 3);
  assert.equal(before.history.length, 1);
  const rpc = ({ p_action, p_token, p_quote }) =>
    query('select daily_prices($1,$2,$3) v', p_action, p_token, p_quote ? JSON.stringify(p_quote) : null);
  const start = () => rpc({ p_action: 'start', p_token: crypto.randomUUID() });
  const run = (request) => refreshDaily({ rpc, request, active: () => true, onQuote: () => {} });
  await assert.rejects(db.query('select * from wishclaw_sync.daily_lease'), /permission denied/);
  await db.exec("set demo.uid='cccccccc-cccc-cccc-cccc-cccccccccccc'");
  assert.deepEqual(await all(), { items: [], history: [] });
  await assert.rejects(start(), /Membership/);
  await db.exec('reset role;set role anon');
  await assert.rejects(all(), /permission denied/);
  await assert.rejects(start(), /permission denied/);
  await db.exec('reset role');
  await db.exec(readFileSync('sql/phase32.sql', 'utf8'));
  // Simulate two old successful checks just before the current local midnight.
  await db.exec(`alter table shopping_list_items disable trigger magiccon_touch_items;
    update shopping_list_items set estimated_price=11.99,price_checked_at=
      (date_trunc('day',now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles') - interval '1 second'
      where finish in ('foil','nonfoil');
    alter table shopping_list_items enable trigger magiccon_touch_items;`);
  await db.exec(`set demo.uid='${alice}';set role authenticated`);
  assert.equal(
    (
      await run(async () => {
        throw Error('network');
      })
    ).failed,
    3,
  );
  await db.exec('reset role');
  assert.equal(await query('select count(*)::int v from shopping_list_items where estimated_price=11.99'), 2);
  await db.exec('set role authenticated');
  const report = await run(async (url) => {
    assert.equal(url, 'https://api.scryfall.com/cards/tst/1');
    return print;
  });
  assert.deepEqual(report, { updated: 3, unavailable: 0, failed: 0 });
  assert.deepEqual(await run(async () => assert.fail()), {
    updated: 0,
    unavailable: 0,
    failed: 0,
  });
  await db.exec(`reset role;set demo.uid='${alice}';set role authenticated`);
  const after = await all();
  assert.deepEqual(after.history, before.history);
  for (const i of after.items) {
    assert.ok(i.price_checked_at);
    assert.equal(i.updated_at, before.items.find((r) => r.id === i.id).updated_at);
    assert.equal(i.estimated_price, { nonfoil: 1.25, etched: 7.8, foil: 4.2 }[i.finish]);
    if (i.purchased) assert.equal(i.price_paid, 9.99);
  }
  const buy = (i) =>
    query(
      'select shop_purchase($1,$2,$3) v',
      alice,
      crypto.randomUUID(),
      JSON.stringify({
        kind: 'buy',
        list: i.list_id,
        item: i.id,
        version: i.updated_at,
        expected: 2,
        quantity: 1,
        time: new Date(),
      }),
    );
  assert.equal((await buy(before.items.find((i) => i.list_id === first))).status, 'confirmed');
  await db.exec("update shopping_list_items set priority='High' where finish='foil'");
  assert.equal((await buy(before.items.find((i) => i.finish === 'foil'))).status, 'conflict');
});

test('search pricing handles pages, duplicate rows, unavailable finishes, failures and cancellation', async () => {
  const item = { item_name: 'Island', finish: 'foil' };
  const result = [];
  const save = async (i, { price }) => {
    result.push(price);
    return true;
  };
  const cards = [item, { ...item }];
  let pages = 0;
  const report = await updatePrices(cards, {
    save,
    request: async (url) => {
      if (++pages === 1) {
        assert.match(new URL(url).searchParams.get('q'), /finish:foil/);
        return { data: [print], has_more: true, next_page: 'https://api.scryfall.com/cards/search?page=2' };
      }
      return { data: [{ ...print, prices: { usd_foil: '2.25' } }] };
    },
  });
  assert.equal(report.updated, 2);
  assert.equal(pages, 2);
  assert.deepEqual(result, [2.25, 2.25]);
  assert.equal(matchesCard(print, { ...item, collector_number: '2' }), false);
  assert.equal(matchesCard(print, { ...item, scryfall_id: 'other' }), false);
  assert.equal(matchesCard({ ...print, digital: true }, item), false);
  assert.equal(
    (await updatePrices([{ ...item, finish: 'vintage' }], { save, request: async () => ({ data: [print] }) }))
      .unavailable,
    1,
  );
  for (const request of [
    async () => {
      throw Error('offline');
    },
    async () => ({ data: [print], has_more: true }),
    async () => ({ data: [print], has_more: true, next_page: 'https://invalid.test/' }),
  ]) {
    assert.equal((await updatePrices(cards, { save, request })).failed, 2);
  }
  await assert.rejects(
    updatePrices(cards, {
      save,
      request: async () => {
        throw Object.assign(Error('limited'), { status: 429 });
      },
    }),
    /limited/,
  );
  let active = true;
  await updatePrices(cards, {
    save,
    active: () => active,
    request: async () => {
      active = false;
      return { data: [print] };
    },
  });
  assert.equal(result.length, 2);
});

test('lease ownership, interrupted pricing, stale saves, cooldown and manual quote races', async (t) => {
  const db = await database();
  t.after(() => db.close());
  const rpc = async ({ p_action, p_token, p_quote }) =>
    (
      await db.query('select daily_prices($1,$2,$3) v', [
        p_action,
        p_token,
        p_quote ? JSON.stringify(p_quote) : null,
      ])
    ).rows[0].v;
  const expire = () =>
    db.exec(
      "reset role;update wishclaw_sync.daily_lease set expires=now()-interval '1 second';set role authenticated",
    );
  await db.exec(`select create_shopping_list('Test','[{"name":"Island"},{"name":"Forest"}]')`);
  const token = crypto.randomUUID(),
    other = crypto.randomUUID();
  const call = (p_action, p_token = token, p_quote = null) => rpc({ p_action, p_token, p_quote });
  const { cards } = await call('start');
  assert.equal(cards.length, 2);
  assert.equal((await call('renew', other)).status, 'expired');
  await db.exec(`set demo.uid='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'`);
  assert.equal((await call('release')).status, 'expired');
  await db.exec(`set demo.uid='${alice}'`);
  const first = { ...cards[0], price: 1.23 };
  await assert.rejects(call('save', token, { ...first, price: -1 }), /Invalid price/);
  assert.ok((await call('save', token, first)).checked);
  await expire();
  const second = { ...cards[1], price: 2.34 };
  assert.equal((await call('save', token, second)).status, 'expired');
  assert.deepEqual((await call('start', other)).cards, [cards[1]]);
  assert.equal((await call('release')).status, 'expired');
  await call('release', other);
  const run = (args) => refreshDaily({ rpc, active: () => true, onQuote: () => assert.fail(), ...args });
  await assert.rejects(
    run({
      request: async () => {
        throw Object.assign(Error('rate limited'), { status: 429 });
      },
    }),
    /rate limited/,
  );
  assert.equal((await call('start')).status, 'busy');
  await expire();
  let active = true;
  await run({
    active: () => active,
    request: async () => {
      active = false;
      return { data: [{ ...print, name: second.item_name }] };
    },
  });
  assert.deepEqual((await call('start')).cards, [cards[1]]);
  await db.query('update shopping_list_items set estimated_price=7 where id=$1', [second.id]);
  assert.equal((await call('save', token, second)).checked, null);
  assert.equal(
    Number(
      (await db.query('select estimated_price from shopping_list_items where id=$1', [second.id])).rows[0]
        .estimated_price,
    ),
    7,
  );
});
