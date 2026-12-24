import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, alice } from './database.js';
import { updatePrices, matchesCard } from '../modules/pricing.js';
import { runNightly } from '../ops/update-prices.js';
import { readFileSync } from 'node:fs';

const print = {
  name: 'Island',
  games: ['paper'],
  set: 'tst',
  collector_number: '1',
  finishes: ['foil', 'nonfoil', 'etched'],
  prices: { usd: '1.25', usd_foil: '4.20', usd_etched: '7.80' },
};

test('scheduled quotes across lists, permissions, receipt safety and offline versions', async (t) => {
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
  await assert.rejects(db.query('select * from wishclaw_prices.candidates()'), /permission denied/);
  await db.exec("set demo.uid='cccccccc-cccc-cccc-cccc-cccccccccccc'");
  assert.deepEqual(await all(), { items: [], history: [] });
  await db.exec('reset role;set role anon');
  await assert.rejects(all(), /permission denied/);
  await db.exec('reset role');
  await db.exec(readFileSync('sql/phase3.sql', 'utf8'));
  // Simulate two old successful checks just before the current local midnight.
  await db.exec(`alter table shopping_list_items disable trigger magiccon_touch_items;
    update shopping_list_items set estimated_price=11.99,price_checked_at=
      (date_trunc('day',now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles') - interval '1 second'
      where finish in ('foil','nonfoil');
    alter table shopping_list_items enable trigger magiccon_touch_items;`);
  await db.exec(`create role price_worker;
    grant usage on schema wishclaw_prices to price_worker;
    grant execute on function wishclaw_prices.candidates(),
      wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) to price_worker;
    set role price_worker`);
  await assert.rejects(db.query('select price_paid from shopping_list_items'), /permission denied/);
  const stale = (await db.query('select * from wishclaw_prices.candidates()')).rows[0];
  assert.equal(
    (
      await runNightly(db, async () => {
        throw Error('network');
      })
    ).failed,
    3,
  );
  await db.exec('reset role');
  assert.equal(await query('select count(*)::int v from shopping_list_items where estimated_price=11.99'), 2);
  await db.exec('set role price_worker');
  const report = await runNightly(db, async (url) => {
    assert.equal(url, 'https://api.scryfall.com/cards/tst/1');
    return print;
  });
  assert.deepEqual(report, { updated: 3, unavailable: 0, failed: 0 });
  assert.equal(
    await query(
      'select wishclaw_prices.quote($1,$2,$3,$4,1) v',
      stale.id,
      stale.list_id,
      stale.updated_at,
      stale.price_checked_at,
    ),
    false,
  );
  assert.deepEqual(await runNightly(db, async () => assert.fail()), {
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
