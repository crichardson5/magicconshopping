import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
export const migration = readFileSync('sql/phase1.sql', 'utf8');
export const alice = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  bob = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
export async function database() {
  const db = new PGlite();
  await initialize(db);
  return db;
}
export async function initialize(db) {
  await db.exec(`create role anon; create role authenticated; create schema auth;
 create table auth.users(id uuid primary key);
 insert into auth.users values ('${alice}'),('${bob}');
 create table checklist_members as select id user_id from auth.users;
 create function auth.uid() returns uuid language sql as $$select current_setting('demo.uid',true)::uuid$$;
 grant usage on schema auth to authenticated;
 grant select on checklist_members to authenticated;
 create publication supabase_realtime;
 set demo.uid='${alice}';`);
  for (const file of [
    'supabase_modular_migration',
    '20261108_list_management',
    'phase1',
    'phase2_defaults',
    'phase2_shopping',
    'phase3',
    'phase32',
  ])
    await db.exec(
      readFileSync('sql/' + file + '.sql', 'utf8').replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''),
    );
  await db.exec('set role authenticated');
  return db;
}
