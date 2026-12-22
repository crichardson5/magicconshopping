# Wishclaw Phase 1 · owner review

**Draft only.** Review and explicit, separate owner approval must precede any production change, including migration, scheduling or publishing. The SQL ends with commented scheduling examples. Nothing in the demo schedules a job.

## Review safely

Use Node 24, run `npm ci` and `npm run demo`, then visit http://localhost:3000. This command listens on all interfaces for the private Cloud preview. On an untrusted network use `node tests/demo-server.js 3198` and visit http://127.0.0.1:3198 instead. Use synthetic data only. Restarting the process resets all sessions and records. The two identities are selectable fixtures without real authentication. Sign out reloads the demo.

The former embedded Supabase URL and publishable key have been removed. The checked-in client selects a local adapter, and the demo server permits only same-origin connections. Scryfall API requests use local fixtures. Card links can still open the public Scryfall site. The seeded TST printings are fictional. Preview needs the Node server. A static upload alone will not provide the demo backend.

### Owner checklist

- [ ] Open MagicCon weekend as Ash and the River link in a second tab. Change priority on one device, then verify the other. Tabs share notifications in the same browser profile. Separate profiles can simulate missed events with manual Refresh or by returning to the tab. Check the refresh time and offline state.
- [ ] Alternate quickly between Trade binder and MagicCon weekend under throttling. While the selection loads, previous items disappear and exports are disabled. Block the snapshot request, then retry. Confirm the downloaded list and filename agree.
- [ ] Sort by priority, filter to High and edit the inline badge. Check deck/color sorts and the separate shopping extras group. Try Add Card with Sol Ring, TST, 1 and a different finish. For a pasted decklist try `1 Sol Ring (TST) 1 *F*` and `1 Sol Ring (TST) 1 *E*`. JSON also accepts a card array or an object containing cards.
- [ ] Update Prices. Sample nonfoil, foil, etched and confetti prices are $1.25, $4.20, $8 and $4.20. Block one sample request and check its prior estimate and all paid amounts remain. Unknown finish labels are retained without guessing a price.
- [ ] Check a card, collapse Purchased, reopen it and edit vendor and paid amount per copy. Verify buyer, time and countdown. Uncheck and recheck. Confirm original priority/order and just one active charge. Only known paid amounts on unreversed, non-imported events contribute to spending.
- [ ] Back up JSON, then choose Create List → Import JSON. Restore under a new name. Review prices, quantity, notes, purchase metadata, priorities and reversals. Import the same file again. The same member gets the previous restored list while it exists. An independently exported file represents a separate restore. Imported events are labeled unverified, retain source claims, and are excluded from spending. No account or list ownership comes from the file.
- [ ] Delete a disposable list as its creator. History remains accessible below Purchased even without active items. Other approved members can edit shared items but cannot delete another owner's list. Verify keyboard and small-screen controls.

## Automated verification

Run `npm test` with Chromium at /usr/bin/chromium or specify the CHROMIUM executable path. The browser test starts its own loopback server on port 3197. Tests use in-memory PGlite with mock auth, the repository migrations, simulated channel events and local Scryfall fixtures. The harness omits pgcrypto extension installation since modern PostgreSQL includes gen_random_uuid.

The additional lock test needs an **empty disposable local PostgreSQL cluster**. It creates roles and tables. Never point this at a shared instance. With PostgreSQL binaries on PATH, run as a non-root user:

```sh
work=$(mktemp -d /tmp/wishclaw.XXXXXX)
initdb -D "$work/data" -U postgres -A trust
pg_ctl -D "$work/data" -o "-k $work -h ''" -l "$work/server.log" start
node tests/concurrency.js "$work"
pg_ctl -D "$work/data" stop
```

The test opens two Unix-socket sessions, holds an undo open during cleanup, checks before and at the threshold and races two cleanup workers. Discard the disposable cluster afterward.

## Migration plan for an isolated staging copy

1. Verify table ownership, existing types, constraints, trigger names, grants, membership RLS and Realtime publication against the repository migrations. No production metadata or records were queried. Resolve drift before proceeding, especially any preexisting finish check, priority type, or ownership difference. The restore function and items table must have the same trusted owner. Take a restorable database backup and verify it on a disposable instance.
2. Start from the existing checklist_members and auth setup with supabase_modular_migration.sql and 20261108_list_management.sql already applied. Apply **only** sql/phase1.sql as the items table owner. It runs transactionally, locks the table during backfill, snapshots existing purchases and starts a fresh retention window for dated ones. Undated rows stay indefinitely until undone and purchased again. Do not replay the earlier migrations over Phase 1.
3. In a distinct staging build supply the staging URL and browser publishable key in modules/backend.js outside source control. Never embed a privileged key. Serve the static client separately from the demo. Verify real Supabase auth, policies, publication delivery and reconnection with two disposable members and an outsider. Test interrupted restores and item updates. Check the function permissions in the migration. History is visible to all approved members, like the shared lists, including after list deletion.
4. Only after independent approval, a privileged operator can use the commented named pg_cron template in the migration where pg_cron is available. Scheduling twice as the same role updates the named job. The function is unavailable to browser roles. Each run takes at most 500 eligible rows, skips locked rows and checks continuous purchase state again during deletion. The countdown indicates eligibility after 168 hours. Actual removal depends on job cadence and backlog. Restores start a new clock. No clock is derived from untrusted backup dates.

## Recovery and limitations

For errors during migration, roll back the transaction. After commit, pause any authorized job first using the commented unschedule template and stop writes. Keep additive schema, attribution triggers and history intact while reverting the client to a known compatible build. Older clients cannot preserve every new field on new imports. Avoid new imports during rollback. For a full schema rollback restore the pre-change backup to an isolated instance, reconcile later changes and history, and validate access before any separately approved cutover. Do not drop the history table or reinsert purged rows as newly verified purchases. For individual recovery restore a JSON backup into a separate list and compare with the retained ledger.

Backups cover the selected list, including archived events for it, within the 500 active item and 25 MiB upload limits. Earlier snapshots lack separate history. A list backup is not a full database backup. History currently loads across all shared lists per snapshot, so monitor payload size as the ledger grows. With no lists the history-only query is subject to the REST row limit. Real Supabase transport, pg_cron execution, live price feeds and physical mobile devices remain unverified. Browser automation covers Chromium mobile-sized and desktop viewports.
