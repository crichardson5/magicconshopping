# Phase 3.1 · Card purchases and GitHub Actions pricing

## Buy a single copy

Every outstanding card now has a **Buy** button. In the disposable demo, open MagicCon weekend and choose **Buy** on Sol Ring. Quantity stays at one. Enter an optional price and vendor, then cancel or confirm. Check the receipt under Purchased and undo it. Try Lightning Bolt next to verify the quantity controls work for multiple copies. When only one copy remains after a partial purchase, the same dialog opens with quantity fixed at one.

[Compact list](docs/phase31/cards.jpg) · [One-copy dialog](docs/phase31/buy.jpg) · [Expanded desktop](docs/phase31/desktop.jpg)

## Scheduled prices

The [nightly workflow](.github/workflows/nightly-prices.yml) runs the [existing server worker](ops/update-prices.js) on a GitHub-hosted Ubuntu runner. It targets midnight in America/Los_Angeles and follows daylight saving changes. There is no browser, Vercel function or persistent host involved. Keep the older Cronie example uninstalled.

## Release controls

Use the **repository Actions variable** `WISHCLAW_PRICING`. The job checks this variable before starting the runner or requesting the environment. The workflow must be on the default branch for scheduled runs and manual dispatch. Only this repository's main branch is allowed.

| Variable value | Manual check | Manual refresh | Nightly refresh |
| --- | --- | --- | --- |
| Missing or off | Skipped | Skipped | Skipped |
| check | Allowed | Skipped | Skipped |
| enabled | Allowed | Allowed | Allowed |

Under **Actions → Wishclaw nightly prices → Run workflow**, select main and choose the desired mode. Manual runs default to `check`. A successful check prints `{"checked":true}` after inspecting PostgreSQL catalog permissions. It never requests candidates or quotes. A skipped job indicates that the gate blocked it. GitHub may still display a workflow run.

## Activation after separate owner approval

This PR does not enable a schedule, create credentials or change production settings. Rehearse with disposable data first. Obtain approval for the specific merge, role, GitHub environment, credential and automated estimate writes across all lists before production setup.

1. Confirm GitHub Actions is available on the current plan, review runner minutes and check that the account supports the environment controls below. Keep paid provisioning off. Verify the approved revision and limit changes to main and the workflow to trusted maintainers. Merging may trigger the normal Vercel deployment. Leave the repository variable unset until setup is complete.
2. Verify the Phase 3 functions and item owner are in place. Apply only [the worker role SQL](sql/phase31_price_worker.sql) as an authorized database administrator. It creates a disabled role and grants usage on the private schema and execute on two specific functions. If that role already exists the transaction aborts. Investigate the collision before continuing. Keep the private schema outside the Supabase Data API. Do not replay Phase 3.
3. Use a trusted administrator session with a secure password prompt such as `\password price_worker` in psql. Store the generated password in a password manager. Then enable the login with `alter role price_worker login;`. Keep all credentials out of SQL files, chat, command arguments and logs. The role must have no memberships, elevated privileges or direct table access to the application or auth data.
4. Pre-create the GitHub environment **wishclaw-pricing**. Restrict deployments to the **main branch** only, with no tag rules. A per-run approval rule would hold unattended runs for human review. Keep the variable off if the required branch restriction cannot be enforced. Add only the environment secret **WISHCLAW_PRICE_DATABASE_URL** to this environment. Do not add it to repository secrets or Vercel. Use the restricted login with a percent-encoded password. Keep certificate verification enabled.

   Prefer Supabase's IPv4-compatible **session pooler** on port 5432. Use the project's real pooler hostname and project reference in place of the placeholders below. An IPv6-capable runner may use a direct connection. Transaction pooling on port 6543 breaks session locking.

   ```text
   postgresql://price_worker.PROJECT_REF:ENCODED_PASSWORD@POOLER_HOST.pooler.supabase.com:5432/postgres?sslmode=verify-full
   postgresql://price_worker:ENCODED_PASSWORD@db.PROJECT_REF.supabase.co:5432/postgres?sslmode=verify-full
   ```

5. Set the repository variable to `check`, dispatch a **check** and inspect its result. Resolve any grants, connectivity or TLS issues before enabling refreshes. Keep the role restricted even if the check fails. The check does not exercise the price feed or write permissions against records.
6. With approval for automated writes, set the variable to `enabled`. Verify the next scheduled result in Actions. To perform a controlled first run immediately, use **refresh** only if that run is authorized too. A refresh calls the private pricing functions and sends card search terms or identifiers to Scryfall. Only aggregate counts or sanitized errors go to the job log.

## Operation and recovery

- A single concurrency group queues runs and the database advisory lock prevents overlapping workers. The job times out after 60 minutes. Scryfall calls are paced. Actual start time and completion depend on GitHub queues, usage limits and Scryfall. Scheduled runs can be delayed or dropped. On public repositories GitHub may disable schedules after 60 days without repository activity. Check [GitHub schedule behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).
- Watch Actions for failed, missing, disabled or skipped runs. The dispatching account and last schedule editor should check their Actions notification preferences. A refresh reports updated, unavailable and failed counts. Missing quotes retain old estimates. Rate limits, lock contention, rejected saves or network failures cause a failed job. For provider limits, wait before retrying. Use a fresh manual refresh on main after resolving the problem.
- Successful rows are skipped until the next Pacific midnight, including quotes obtained manually. Unavailable or failed rows remain eligible. A retry uses the date at execution. The worker compares both the item version and quote timestamp to avoid overwriting intervening edits. Paid amounts, purchase history and shopping state are outside its update function.
- To stop, set the repository variable to `off` and cancel queued and running jobs. Verify no worker session remains. A gate change alone cannot stop an in-flight job. For credential retirement disable the login, remove the environment secret and revoke the two grants under change approval. Rotate the credential if exposed. Preserve the Phase 3 functions and prior successful prices. The in-app manual refresh remains independent.

```sql
alter role price_worker nologin;
revoke execute on function wishclaw_prices.candidates(),
  wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) from price_worker;
revoke usage on schema wishclaw_prices from price_worker;
```

## Verification without credentials

Use Node 24. Run `npm ci --include=dev --ignore-scripts --no-audit --no-fund`, then `npm test` with Chromium available. Run `actionlint .github/workflows/nightly-prices.yml` with actionlint 1.7.12 or later. The automated tests parse the actual YAML and evaluate the job conditions with GitHub's expression library. They cover rejected connections, credential redaction, permission checks, price failures and rate limits.

Use the [disposable socket-only PostgreSQL instructions](PHASE1.md#automated-verification) to test the restricted login, an excessive column grant, concurrent workers and competing edits. Never run this harness against an existing database. Local tests do not establish GitHub runner availability or validate a hosted Supabase login.
