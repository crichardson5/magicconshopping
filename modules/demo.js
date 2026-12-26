export function demo() {
  const second = new URLSearchParams(location.search).get('shopper') === '2';
  const user = {
    id: second ? 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    email: second ? 'River' : 'Ash',
  };
  const bus = new BroadcastChannel('wishclaw-demo');
  const original = window.fetch.bind(window);
  window.fetch = (input, options) => {
    const url = new URL(input, location.href);
    if (url.hostname === 'api.scryfall.com') return original('/sample' + url.pathname + url.search, options);
    return original(input, options);
  };
  async function send(request) {
    try {
      const result = await original('/demo/' + (request.rpc || request.table), {
        method: 'POST',
        body: JSON.stringify({ ...request, user: user.id }),
      }).then((r) => r.json());
      if (request.rpc === 'daily_prices') {
        if (result.data?.checked) {
          const { id, list_id, updated_at } = request.args.p_quote;
          bus.postMessage({ table: 'shopping_list_items', eventType: 'UPDATE',
            new: { id, list_id, updated_at, price_checked_at: result.data.checked } });
        }
        return result;
      }
      if (!result.error && (request.action || (request.rpc && !['shopping_snapshot','all_shopping_snapshot'].includes(request.rpc))))
        bus.postMessage(request.table || (request.rpc==='shop_purchase' ? 'shopping_list_items' : 'shopping_lists'));
      return result;
    } catch (error) {
      return { error };
    }
  }
  return {
    auth: {
      onAuthStateChange(fn) {
        if(new URLSearchParams(location.search).has('signedOut')){
          document.getElementById('authPanel').innerHTML =
            '<p>Signed out of the demo.</p><a href="./">Continue as Ash</a> · <a href="?shopper=2">Continue as River</a>';
          queueMicrotask(() => fn('INITIAL_SESSION', null));
        } else queueMicrotask(() => fn('INITIAL_SESSION', { user }));
      },
      signOut() {
        location.replace('?signedOut=1');
        return {};
      },
    },
    rpc: (rpc, args) => send({ rpc, args }),
    from(table) {
      const query = { table, filters: {} };
      return {
        select() {
          return this;
        },
        order() {
          return this;
        },
        is(k, v) { return this.eq(k,v); },
        eq(k, v) {
          query.filters[k] = v;
          return this;
        },
        delete() {
          query.action = 'delete';
          return this;
        },
        update(values) {
          Object.assign(query, { action: 'update', values });
          return this;
        },
        upsert(values) {
          Object.assign(query, { action: 'profile', values });
          return this;
        },
        single() {
          return send({ ...query, single: true });
        },
        maybeSingle() {
          return this.single();
        },
        then(resolve, reject) {
          return send(query).then(resolve, reject);
        },
      };
    },
    channel() {
      const callbacks = {};
      return {
        on(_, config, fn) {
          callbacks[config.table] = fn;
          return this;
        },
        subscribe(fn) {
          bus.onmessage = (e) => callbacks[e.data.table || e.data]?.(e.data);
          window.addEventListener('offline', () => fn('CLOSED'));
          fn('SUBSCRIBED');
        },
      };
    },
    removeChannel() {
      bus.onmessage = null;
    },
  };
}
