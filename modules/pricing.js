import { matchesFinish } from './scryfall.js';

export function preference(card) {
  const notes = (card.notes || '').toLowerCase();
  const finish =
    card.finish?.toLowerCase() ||
    ['confetti', 'nonfoil', 'etched', 'foil'].find((f) => notes.includes(f)) ||
    '';
  const secret = card.secret_lair ?? /\b(secret lair|sld)\b/.test(notes);
  return { finish, set: card.set_code?.toLowerCase() || (secret && !card.scryfall_id ? 'sld' : '') };
}

export function matchesCard(print, item) {
  return (
    !print.digital &&
    print.games?.includes('paper') &&
    [print, ...(print.card_faces || [])].some(
      (face) => face.name?.toLowerCase() === item.item_name.toLowerCase(),
    ) &&
    (!item.set_code || print.set === item.set_code.toLowerCase()) &&
    (!item.collector_number || print.collector_number === item.collector_number) &&
    (!item.scryfall_id || print.id === item.scryfall_id.toLowerCase())
  );
}

export function estimate(print, finish) {
  if (!matchesFinish(print, finish)) return null;
  const fields = {
    nonfoil: ['usd'],
    foil: ['usd_foil'],
    confetti: ['usd_foil'],
    etched: ['usd_etched'],
    '': ['usd', 'usd_foil', 'usd_etched'],
  };
  if (!Object.hasOwn(fields, finish)) return null;
  const prices = fields[finish].map((key) => Number(print.prices?.[key])).filter((n) => n > 0 && n < 1e8);
  return prices.length ? Math.min(...prices) : null;
}

function groups(cards) {
  const jobs = new Map();
  for (const card of cards) {
    const { set, finish } = preference(card);
    const exact =
      card.scryfall_id ||
      (set && card.collector_number
        ? encodeURIComponent(set) + '/' + encodeURIComponent(card.collector_number)
        : null);
    const key = JSON.stringify([exact, set, finish]);
    if (!jobs.has(key)) jobs.set(key, { exact, set, finish, byName: new Map() });
    const names = jobs.get(key).byName;
    if (!names.has(card.item_name)) names.set(card.item_name, []);
    names.get(card.item_name).push(card);
  }
  return jobs.values();
}

// One implementation for manual refresh and the unattended worker. Require
// a complete search before selecting the cheapest eligible paper printing.
export async function updatePrices(cards, { request, save, active = () => true, progress = () => {} }) {
  let updated = 0,
    unavailable = 0,
    failed = 0;
  for (const { exact, set, finish, byName } of groups(cards)) {
    const names = [...byName.keys()];
    for (let index = 0; index < names.length; index += 8) {
      if (!active()) return;
      const batch = names.slice(index, index + 8);
      const entries = batch.flatMap((name) => byName.get(name));
      const query = batch.map((name) => '!"' + name.replace(/["\\]/g, '\\$&') + '"').join(' OR ');
      const filter =
        finish === 'confetti'
          ? ' is:confetti'
          : ['foil', 'etched', 'nonfoil'].includes(finish)
            ? ' finish:' + finish
            : '';
      let url =
        'https://api.scryfall.com/cards/' +
        (exact ||
          'search?' +
            new URLSearchParams({
              q: '(' + query + ') game:paper' + (set ? ' set:' + set : '') + filter,
              unique: 'prints',
              order: 'usd',
              dir: 'asc',
            }));
      progress(updated + unavailable + failed, cards.length);
      const best = new Map();
      try {
        while (url && active()) {
          if (new URL(url).origin !== 'https://api.scryfall.com') throw Error('Invalid next page');
          const data = await request(url);
          for (const print of exact ? [data] : data.data || []) {
            if (set && print.set !== set) continue;
            const price = estimate(print, finish);
            if (price === null) continue;
            for (const card of entries) {
              if (!matchesCard(print, card) || price >= (best.get(card)?.price ?? Infinity)) continue;
              best.set(card, { price, colorIdentity: print.color_identity });
            }
          }
          if (!exact && data.has_more && !data.next_page) throw Error('Incomplete search');
          url = !exact && data.has_more ? data.next_page : null;
        }
      } catch (error) {
        if (error.status === 429) throw error;
        if (error.status === 404) unavailable += entries.length;
        else failed += entries.length;
        continue;
      }
      for (const card of entries) {
        if (!active()) return;
        if (!best.has(card)) {
          unavailable++;
          continue;
        }
        if (await save(card, best.get(card))) updated++;
        else failed++;
      }
    }
  }
  return { updated, unavailable, failed };
}
