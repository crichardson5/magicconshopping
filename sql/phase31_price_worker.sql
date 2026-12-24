-- Owner-reviewed setup after phase3.sql. Deliberately abort on a name
-- collision rather than grant privileges to an unknown existing account.
-- No password, login access or scheduled job is created here.
begin;
create role price_worker nologin noinherit nocreatedb nocreaterole;
grant usage on schema wishclaw_prices to price_worker;
grant execute on function wishclaw_prices.candidates(),
  wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) to price_worker;
commit;
