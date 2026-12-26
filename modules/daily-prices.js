import { updatePrices } from './pricing.js';

// All tabs use the same database lease. Renew between slow pages as well as on
// saves, so a closed tab cannot block future visitors or submit late quotes.
export async function refreshDaily({ rpc, request, active, progress, onQuote, now = Date.now }) {
  const token = crypto.randomUUID();
  const call = async (action, quote = null) => {
    const data = await rpc({ p_action: action, p_token: token, p_quote: quote });
    if (data?.status === 'busy' && action === 'start') return data;
    if (data?.status !== 'ok') throw Error('Price lease unavailable');
    return data;
  };
  if (!active()) return;
  let renewed = now();
  const result = await call('start');
  if (result.status === 'busy') return { busy: true };
  if (!result.cards.length) return { updated: 0, failed: 0, unavailable: 0 };
  let finish = 'release';
  let stopped = false;
  const current = () => !stopped && active();
  try {
    const report = await updatePrices(result.cards, {
      active: current,
      progress,
      async request(url) {
        if (now() - renewed > 30000) {
          try {
            await call('renew');
            renewed = now();
          } catch (error) {
            stopped = true;
            throw error;
          }
        }
        if (!current()) throw Error('Cancelled');
        return request(url, current);
      },
      async save(card, { price }) {
        const { id, list_id, updated_at, price_checked_at } = card;
        const { checked } = await call('save', { id, list_id, updated_at, price_checked_at, price });
        renewed = now();
        if (checked && current()) onQuote(card, price, checked);
        return Boolean(checked);
      },
    });
    if (stopped) throw Error('Price lease lost');
    return report;
  } catch (error) {
    if (error.status === 429) finish = 'cooldown';
    throw error;
  } finally {
    // If the network or session went away, the lease expires on the server.
    await call(finish).catch(() => {});
  }
}
