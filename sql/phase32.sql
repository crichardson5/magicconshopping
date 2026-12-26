-- Apply as the trusted items owner. No jobs, account credentials or item changes.
begin;

-- Retire only the previous pricing objects. Never drop an active or repurposed login.
do $$
begin
 if exists(select from pg_roles where rolname='price_worker') then
   if exists(select from pg_roles where rolname='price_worker' and
      (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication))
      or exists(select from pg_auth_members where member='price_worker'::regrole or
        (roleid='price_worker'::regrole and not (admin_option and pg_get_userbyid(member)='postgres')))
   then raise exception 'Unexpected worker privileges. Review before retirement.'; end if;
   if to_regnamespace('wishclaw_prices') is null then raise exception 'Unexpected worker schema'; end if;
   revoke execute on function wishclaw_prices.candidates(),
     wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric) from price_worker;
   revoke usage on schema wishclaw_prices from price_worker;
   drop role price_worker;
 end if;
end $$;
drop function if exists wishclaw_prices.candidates();
drop function if exists wishclaw_prices.quote(uuid,uuid,timestamptz,timestamptz,numeric);
drop schema if exists wishclaw_prices restrict;

-- One expiring lease across shoppers and tabs. Only the lease helper runs as owner.
create schema if not exists wishclaw_sync;
revoke all on schema wishclaw_sync from public, anon, authenticated;
grant usage on schema wishclaw_sync to authenticated;
create table if not exists wishclaw_sync.daily_lease (
 singleton boolean primary key default true check(singleton),
 actor uuid, token uuid, expires timestamptz not null default '-infinity'
);
insert into wishclaw_sync.daily_lease default values on conflict do nothing;
alter table wishclaw_sync.daily_lease enable row level security;
revoke all on wishclaw_sync.daily_lease from public, anon, authenticated;

create or replace function wishclaw_sync.claim(p_action text, p_token uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare shopper uuid := auth.uid();
begin
 if shopper is null or not exists(select from public.checklist_members where user_id=shopper) then
   raise exception 'Membership required' using errcode='42501';
 end if;
 if p_token is null or p_action is null or p_action not in ('start','renew','save','release','cooldown') then
   raise exception 'Invalid price request';
 end if;
 if p_action='start' then
   update wishclaw_sync.daily_lease set actor=shopper,token=p_token,expires=clock_timestamp()+interval '90 seconds'
     where expires<=clock_timestamp();
 elsif p_action in ('release','cooldown') then
   update wishclaw_sync.daily_lease set actor=null,token=null,
     expires=case when p_action='cooldown' then clock_timestamp()+interval '30 seconds' else '-infinity' end
     where actor=shopper and token=p_token;
 else
   update wishclaw_sync.daily_lease set expires=clock_timestamp()+interval '90 seconds'
     where actor=shopper and token=p_token and expires>clock_timestamp();
 end if;
 return found;
end $$;
revoke all on function wishclaw_sync.claim(text,uuid) from public,anon;
grant execute on function wishclaw_sync.claim(text,uuid) to authenticated;

-- Let existing RLS govern every shopping row. The app never sends a shopper ID.
create or replace function public.daily_prices(p_action text,p_token uuid,p_quote jsonb default null)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
 midnight timestamptz := date_trunc('day',statement_timestamp() at time zone 'America/Los_Angeles')
   at time zone 'America/Los_Angeles';
 cards jsonb;
 amount numeric;
 checked timestamptz;
begin
 if not wishclaw_sync.claim(p_action,p_token) then
   return jsonb_build_object('status',case when p_action='start' then 'busy' else 'expired' end);
 end if;
 if p_action='start' then
   select coalesce(jsonb_agg(x order by x.price_checked_at nulls first,x.id),'[]') into cards
   from (select id,list_id,item_name,set_code,collector_number,scryfall_id,finish,notes,updated_at,price_checked_at
     from public.shopping_list_items where item_type='card'
       and (price_checked_at is null or price_checked_at<midnight)) x;
   if jsonb_array_length(cards)=0 then perform wishclaw_sync.claim('release',p_token); end if;
   return jsonb_build_object('status','ok','cards',cards);
 elsif p_action='save' then
   amount := (p_quote->>'price')::numeric;
   if amount is null or amount<=0 or amount>=100000000 or amount<>round(amount,2) then
     raise exception 'Invalid price';
   end if;
   update public.shopping_list_items set estimated_price=amount,price_checked_at=clock_timestamp()
    where id=(p_quote->>'id')::uuid and list_id=(p_quote->>'list_id')::uuid and item_type='card'
      and updated_at=(p_quote->>'updated_at')::timestamptz
      and price_checked_at is not distinct from (p_quote->>'price_checked_at')::timestamptz
      and (price_checked_at is null or price_checked_at<midnight)
    returning price_checked_at into checked;
   return jsonb_build_object('status','ok','checked',checked);
 end if;
 return jsonb_build_object('status','ok');
end $$;
revoke all on function public.daily_prices(text,uuid,jsonb) from public,anon;
grant execute on function public.daily_prices(text,uuid,jsonb) to authenticated;
commit;
