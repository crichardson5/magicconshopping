# Wishclaw Phase 3 review

**Draft for owner review.** Production changes, including a merge, a migration and job activation, require separate approval. The SQL creates no login or job. The browser never starts the nightly job.

[Shopping mode](docs/phase3/shopping.jpg) · [Compact rows](docs/phase3/compact.jpg) · [Card preview](docs/phase3/preview.jpg) · [Expanded desktop](docs/phase3/expanded.jpg)

## Try it with disposable data

Use the private review link supplied with the handoff. Locally, use Node 24, run `npm ci` and `node tests/demo-server.js 3196`, then open http://127.0.0.1:3196/. Stop that server before running tests. A static hosting preview lacks the Node demo API. Only the existing two HTTPS production hostnames opt into the real backend. The practice server uses a disposable in-memory database, two mock identities, original sample illustrations and synthetic prices. Data resets when the server restarts. Browser caches and pending demo purchases may survive. Use a fresh browser profile if you previously reviewed another version. Use sample data only. Card name links open Scryfall externally.

- [ ] Confirm **Hello, Ash!** at the top. Open **River** in another tab. Each person should see their own name, view density and shopping mode after reloading. The greeting uses the saved display name with email as a fallback.
- [ ] Choose **All Lists**, then **Shopping mode**. Switch between **Compact** and **Expanded**. Check that search, priority, sorting, buying, receipt edits, undo and sync still work. Exit shopping to manage a single list or check shared history. All Lists blocks list-level edits, deletes and exports.
- [ ] Search for Trade binder, Island, TST, a finish or a note. Check the list labels on wanted and purchased items. Try the same card on two lists. Buying two Islands from Trade binder should leave two on that list and leave the other list untouched. Check the second tab, then undo.
- [ ] Tap the Island thumbnail, flip the sample card, then close it. Try a requested printing such as Lightning Bolt. A card without a specific printing is labeled as an example. A missing image should leave details and buying available.
- [ ] Wait for **Available offline on this device**. Disconnect, reload All Lists, inspect previously viewed art, buy copies, then reconnect. Check that the purchase syncs once to the correct list. Verify that a real competing edit produces a conflict. Check the offline queue before clearing any site data.
- [ ] Exit shopping, select MagicCon weekend and update prices manually. Check the latest successful quote time, foil and etched estimates, and the original $3 paid for Counterspell. The latest time is for the most recently priced item in view. Other items may have older estimates.

## Verification

Run `npm test` with Chromium at /usr/bin/chromium or set CHROMIUM. Tests start loopback fixtures on ports 3196–3198. They exercise migration replay, membership and role permissions, the nightly worker with mocked lookups, same-day retries, errors, pagination, version checks, mobile and desktop browsing, artwork failure, offline replay and earlier shopping regressions. Use the [fresh PostgreSQL socket procedure](PHASE1.md#automated-verification) for `tests/concurrency.js`. It also races the worker against a second worker and a shopper editing an item. Never point these harnesses at an existing database.

Before release, validate a staging copy with synthetic data, including the deployed trigger definitions and ownership, Supabase RLS, session refresh, Realtime reconnects, artwork CDN access, physical phones, large lists, clock changes and a shell upgrade from Phase 2. Hosted auth, real card feeds, a live scheduler and physical devices are outside the local checks.

All Lists reads authorized items and shared history in one security-invoker snapshot. On devices it requires all lists to be cached. Large histories and many lists can increase memory and sync cost. Artwork loads near the viewport. Viewed images are cached per account on a best-effort basis. Browser eviction or offline first views can leave placeholders. On shared devices follow the [Phase 2 offline precautions](PHASE2.md). Browser storage is local and unencrypted. An offline device cannot know a membership was revoked.

## Proposed release sequence

1. Obtain separate owner approval covering the exact revision and intended production operations. Confirm backup and recovery access. Compare schema metadata with Phase 2, in particular the existing magiccon_touch_items trigger, magiccon_touch_updated_at function, table owner, RLS and grants. Save pre-change definitions. Stop on drift and reconcile in staging.
2. Apply only [sql/phase3.sql](sql/phase3.sql) as the trusted items owner before releasing the browser. The transaction adds price_checked_at, replaces the version trigger function, adds all_shopping_snapshot and defines a restricted pricing interface. It leaves defaults, receipts, cleanup and purchase operations intact. Validate role permissions including any site-specific default grants. Keep wishclaw_prices outside exposed API schemas.
3. Release the approved client with the new service worker through the existing release process. Test upgraded and fresh browsers in staging first. Confirm public shell asset versions and that the previous client can still sync offline purchases. Changes only to estimate, quote timestamp or color identity retain the purchase version. Changes to quantity, priority or receipt data still advance it.
4. Activate the worker only with explicit approval for scheduling, the runner and restricted access. No runner or credential has been provisioned here.

### Nightly refresh

For the GitHub Actions rollout, follow [Phase 3.1](PHASE31.md). The Cronie template below is an alternative. Use only one scheduler.

The proposed time is **midnight America/Los_Angeles** every day, including daylight saving changes. Keep the timezone in the candidate query and [Cronie template](ops/prices.cron.example) identical. This is a start time. Completion depends on list size and provider availability. The template needs an always-on host supporting CRON_TZ and a user crontab. Static Vercel hosting alone does not execute it.

Use a dedicated login without inherited table access, elevated roles or RLS bypass. After checking effective permissions in staging, the intended application grants are

```sql
grant usage on schema wishclaw_prices to price_worker;
grant execute on function wishclaw_prices.candidates(),
  wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) to price_worker;
```

Use an isolated checkout on the approved host. Install Node 24 and `npm ci --include=dev` for the locked pg dependency. Supply WISHCLAW_PRICE_DATABASE_URL through the runner's protected environment with verified TLS and a direct or session-mode PostgreSQL connection. The advisory lock requires one session. Keep credentials out of the browser, crontab, logs and repository. Check paths and environment injection before installing the template. No public worker endpoint is needed.

Run `node ops/update-prices.js check` and then `node ops/update-prices.js refresh` in staging. Verify totals across lists and immediate retry behavior. The worker checks all card rows, including purchased ones, that lack a successful quote since local midnight. It only sends printing identifiers or card search terms to Scryfall. It uses paced requests, keeps old estimates when unavailable, stops on rate limiting, and compares the item version and previous quote time before writing. It cannot update paid fields through the two functions. Successful rows are skipped on same-day retries. A manual successful check also counts. Monitor completion, exit status, unavailable counts and failures. Retry after resolving faults or waiting out rate limits. A missed cron run requires a manual catch-up or the next scheduled run.

## Recovery

- For a migration error roll back the transaction. For scheduling trouble disable the entry, stop the worker, revoke its two execute grants and schema usage, and verify the session lock is gone. Manual refresh remains available.
- For client rollback retain the additive schema, reconcile queued purchases, and release the prior approved client with a **new** service worker cache version. Confirm the prior shell replaces the Phase 3 shell. Preserve IndexedDB, localStorage, purchase operations and history.
- Once no Phase 3 clients or jobs remain, restore the saved trigger function and retire the new RPCs under a separate approved change. Retain the timestamp column until backups and dependencies have been checked. Avoid cascading drops. For incorrect quotes restore only affected estimates from verified backups after checking for newer edits, or rerun a corrected worker. Preserve paid amounts and receipts. Rehearse recovery in isolation first.
