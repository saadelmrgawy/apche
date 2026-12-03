-- إدارة شركة طلبات - شركة أباتشي — جداول Supabase (v22)
-- الصق الملف ده كله في Supabase > SQL Editor > New query ودوس Run.
-- (الفنكشن api بتعمل الجداول دي لوحدها لو مش موجودة، فالخطوة دي للأمان بس — تشغيلها أكتر من مرة مفيهوش مشكلة)
-- الجداول في schema اسمها apache مش public، يعني مش ظاهرة للـ Data API خالص، ومقفولة بالـ RLS كمان.

create schema if not exists apache;
create table if not exists apache.meta (key text primary key, value text not null);
create table if not exists apache.users (
  id integer primary key, username text not null, full_name text not null default '', role text not null,
  national_id text not null default '', pass_hash text not null, created_at text not null default '',
  scope_type text not null default '', scope_name text not null default '');
-- v26: رقم الموبايل + نسخة مشفّرة من الباسورد (المدير بس يقدر يشوفها من السيستم)
alter table apache.users add column if not exists phone text not null default '';
alter table apache.users add column if not exists pass_enc text not null default '';
create table if not exists apache.kv (
  name text primary key, value json not null, ver text not null, size integer not null default 0,
  updated_at timestamptz not null default now());
create table if not exists apache.report (
  date date not null, id text not null,
  planned double precision, worked double precision, shifts double precision, break_h double precision,
  late double precision, early_out double precision, no_show double precision, excused double precision,
  orders double precision, orders_done double precision, deliv double precision, deliv_done double precision,
  lost_h double precision, lost_earn double precision, notif double precision, accepted double precision,
  cancelled double precision, gps_pick double precision, gps_drop double precision);
create index if not exists report_date_idx on apache.report (date);
create index if not exists report_id_date_idx on apache.report (id, date);
create table if not exists apache.audit (
  n bigserial primary key, at text not null default '', by text not null default '', action text not null default '',
  user_id text not null default '', username text not null default '', details text not null default '');
create table if not exists apache.sessions (token_hash text primary key, user_id integer not null, expires_at timestamptz not null);
create table if not exists apache.fails (k text primary key, n integer not null default 0, locked_until timestamptz, expires_at timestamptz not null);
alter table apache.meta enable row level security;
alter table apache.users enable row level security;
alter table apache.kv enable row level security;
alter table apache.report enable row level security;
alter table apache.audit enable row level security;
alter table apache.sessions enable row level security;
alter table apache.fails enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema apache from anon, authenticated';
    execute 'revoke all on schema apache from anon, authenticated';
  end if;
end $$;

-- v29: الشات الداخلي (schema منفصلة اسمها chat — تنفع لكل أنظمة الشركة). الرسايل متشفّرة، ومقفولة بالـ RLS.
create schema if not exists chat;
create table if not exists chat.conv (id bigserial primary key, kind text not null, title text not null default '', owner integer not null default 0,
  dm_key text unique, pins text not null default '[]', created_at timestamptz not null default now(), last_at timestamptz not null default now());
create table if not exists chat.member (conv_id bigint not null references chat.conv(id) on delete cascade, user_id integer not null,
  last_read bigint not null default 0, muted boolean not null default false, joined_at timestamptz not null default now(), primary key (conv_id, user_id));
create index if not exists member_user_idx on chat.member (user_id);
create table if not exists chat.msg (id bigserial primary key, conv_id bigint not null references chat.conv(id) on delete cascade, sender integer not null,
  kind text not null default 't', body text not null default '', file text not null default '', reply bigint not null default 0, created_at timestamptz not null default now());
create index if not exists msg_conv_idx on chat.msg (conv_id, id);
create index if not exists msg_at_idx on chat.msg (created_at);
create table if not exists chat.push (endpoint text primary key, user_id integer not null, p256dh text not null, auth text not null, ua text not null default '', created_at timestamptz not null default now());
create index if not exists push_user_idx on chat.push (user_id);
create table if not exists chat.seen (user_id integer primary key, at timestamptz not null default now(), dev text not null default '');
create table if not exists chat.perm (user_id integer primary key, flags text not null default '{}');
create table if not exists chat.log (n bigserial primary key, at timestamptz not null default now(), by_id integer not null default 0, action text not null default '', conv_id bigint not null default 0, details text not null default '');
alter table chat.conv enable row level security;
alter table chat.member enable row level security;
alter table chat.msg enable row level security;
alter table chat.push enable row level security;
alter table chat.seen enable row level security;
alter table chat.perm enable row level security;
alter table chat.log enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema chat from anon, authenticated';
    execute 'revoke all on schema chat from anon, authenticated';
  end if;
end $$;

-- v38: نظام الاستقطاب (المرشحين) — السيرفر بيعمله لوحده أول ما يشتغل، ده للتوثيق بس
create table if not exists apache.rc_cand (id bigserial primary key, stage text not null, nid text not null default '', phone text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), done_on date, data jsonb not null);
create index if not exists rc_cand_stage_idx on apache.rc_cand (stage);
create index if not exists rc_cand_nid_idx on apache.rc_cand (nid);
create index if not exists rc_cand_done_idx on apache.rc_cand (done_on);
alter table apache.rc_cand enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on apache.rc_cand from anon, authenticated'; end if;
end $$;

-- v38: الأوتوميشن اليومي (تذكيرات الحضور والتسليم + ملخص الصبح) — بيشغّل السيرفر كل ربع ساعة حتى لو محدش فاتح الموقع
-- create extension if not exists pg_cron;
-- create extension if not exists pg_net;
-- select cron.schedule('apache-cron', '*/15 * * * *', $$ select net.http_post(url := 'https://vapzbbivmambpfqbeavg.supabase.co/functions/v1/api', body := '{"method":"POST","path":"/api/cron"}'::jsonb, headers := '{"Content-Type":"application/json"}'::jsonb) $$);

-- v39: نظام الموارد البشرية (بيتعمل لوحده برضه أول ما السيرفر يشتغل)

create table if not exists apache.hr_kv (ws text not null, name text not null, value text not null, ver text not null, size integer not null default 0,
  updated_at timestamptz not null default now(), updated_by text not null default '', primary key (ws, name));
create table if not exists apache.hr_hist (n bigserial primary key, ws text not null, name text not null, value text not null,
  at timestamptz not null default now(), by text not null default '');
create index if not exists hr_hist_idx on apache.hr_hist (ws, name, n);
alter table apache.hr_kv enable row level security;
alter table apache.hr_hist enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on apache.hr_kv, apache.hr_hist from anon, authenticated';
  end if;
end $$;
