// @ts-nocheck
/**
 * إدارة شركة طلبات - شركة أباتشي — سيرفر Supabase (Edge Function اسمها api)
 * ------------------------------------------------------------------------
 * v22: البيانات بقت في قاعدة بيانات Supabase (Postgres) بدل جوجل شيت — أسرع بكتير في الحفظ والمسح والتحميل.
 * نفس مسارات Code.gs القديمة بالظبط (الصفحات بتكلّم /functions/v1/api بنفس الطريقة)، ونفس قواعد الصلاحيات:
 *   - مفيش أي جدول مفتوح للمتصفح: الجداول في schema اسمها apache، والسيرفر ده بس اللي بيقرا ويكتب فيها.
 *   - admin (مدير النظام) | user (محرر) | viewer (مشاهد مربوط بجهة) — والسيرفر هو اللي بيتأكد من كل طلب.
 *
 * الجداول (بتتعمل لوحدها أول مرة، أو من ملف supabase.sql):
 *   apache.kv        كل مجموعة بيانات (couriers / orgUnits / monthlyTargets / dailyHours ...) = صف فيه JSON
 *   apache.report    السحبة: صف لكل مندوب في كل يوم (التاريخ + الإيدي + الأرقام)
 *   apache.users     الحسابات (الهاش بس، مفيش باسوردات)
 *   apache.audit     سجل الحسابات
 *   apache.meta      أرقام النسخ والإعدادات الداخلية
 *   apache.sessions / apache.fails   الجلسات وحماية التخمين
 *
 * النشر: Supabase > Edge Functions > Deploy a new function > Via Editor > الاسم api > الصق الملف ده كله > Deploy
 *        وبعدين من تفاصيل الفنكشن: اقفل «Enforce JWT verification» (الحماية بتتم هنا جوه الكود بالتوكن).
 */
import postgres from 'npm:postgres@3.4.5';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const DB_URL = Deno.env.get('SUPABASE_DB_URL') || Deno.env.get('DATABASE_URL') || '';
const sql = postgres(DB_URL, { prepare: false, ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL) ? false : 'prefer', max: 4, idle_timeout: 30, connect_timeout: 15, onnotice: () => {} });

var NOT_LOGGED = 'غير مسجل الدخول';
var SESSION_SEC = 24 * 3600;
var FAIL_MAX = 5, LOCK_SEC = 30;
var ROLES = ['admin', 'user', 'viewer', 'custom', 'recruit'];  // v38: recruit = حساب نظام الاستقطاب بس (مسوّق / تحضير / تواصل / مسؤول تسويق)  // user = محرر ، viewer = مشاهد لجهة واحدة ، custom = صلاحيات مخصصة لكل قسم (v37)
var SCOPE_TYPES = ['supervisor', 'office', 'followup', 'zone', 'hub', 'areaManager', 'governorate', 'ops', 'perf'];
var ALL_SCOPE = '*';                                  // مشاهد «كل الفريق» (مثلاً فريق المتابعة كله)
var STR_FIELDS = { id: 1, emp: 1, empId: 1, nationalId: 1, phone: 1 };   // دايماً نص حتى لو اتكتب رقم
var NAME_RE = /^[\w.-]{1,64}$/;
var HASH_RE = /^[0-9a-f]{32}:[0-9a-f]{64}$/;
var TZ = 'Africa/Cairo';
var LAZY = { dailyHours: 1, walletSnap: 1 };                         // مجموعات كبيرة: بتتقري من القاعدة وقت الطلب بس

/* ================= الجداول ================= */
var SCHEMA_SQL = `
create schema if not exists apache;
create table if not exists apache.meta (key text primary key, value text not null);
create table if not exists apache.users (
  id integer primary key, username text not null, full_name text not null default '', role text not null,
  national_id text not null default '', pass_hash text not null, created_at text not null default '',
  scope_type text not null default '', scope_name text not null default '');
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
`;
var schemaReady = null;
function ensureSchema() {
  if (!schemaReady) schemaReady = sql.unsafe(SCHEMA_SQL + CHAT_SQL + RC_SQL + HR_SQL).then(function () { return true; }, function (e) { schemaReady = null; throw e; });
  return schemaReady;
}

/* ================= أدوات ================= */
function fail(m) { throw new Error(m); }
function sha(s) { return createHash('sha256').update(String(s)).digest('hex'); }
function safeEq(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  var d = 0;
  for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function same(a, b) { return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }
function newVer() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }
function isPlain(o) { return o !== null && typeof o === 'object' && !Array.isArray(o); }
function clone(v) { return v == null ? v : structuredClone(v); }
function cairoDate(d, withDay) {
  var p = {}; new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d || new Date()).forEach(function (x) { p[x.type] = x.value; });
  return p.year + '-' + p.month + (withDay ? '-' + p.day : '');
}
// JSON جاهز من القاعدة (بيتجمّع في Postgres نفسه)
function raw(text) { return JSON.parse(text); }

/* ================= حالة الطلب الحالي =================
   كل طلب بيتنفذ لوحده (واحد ورا التاني جوه السيرفر)، وكل الكتابة بتتعمل في transaction واحدة في الآخر.
   S = لقطة من القاعدة للطلب ده: meta + users + المجموعات (من الذاكرة لو متغيرتش). */
var S = null;
var MEM = { kv: new Map(), calc: new Map(), ridx: null };
var AUDIT_BY = '', AUDIT_HOW = '';

async function loadSnap(db) {
  var meta = {}, users, kvs;
  (await db`select key, value from apache.meta`).forEach(function (r) { meta[r.key] = r.value; });
  users = (await db`select id, username, full_name, role, national_id, pass_hash, created_at, scope_type, scope_name, phone, pass_enc from apache.users order by id`).map(function (r) {
    return { id: Number(r.id), username: r.username, fullName: r.full_name || '', role: ROLES.indexOf(r.role) >= 0 ? r.role : 'viewer',
      nationalId: r.national_id || '', passHash: r.pass_hash, createdAt: r.created_at || '', scopeType: r.scope_type || '', scopeName: r.scope_name || '', phone: r.phone || '', passEnc: r.pass_enc || '' };
  });
  kvs = await db`select name, ver, size from apache.kv`;
  var names = {}, need = [];
  kvs.forEach(function (r) {
    names[r.name] = r.ver;
    var m = MEM.kv.get(r.name);
    if (!LAZY[r.name] && (!m || m.ver !== r.ver)) need.push(r.name);
  });
  if (need.length) {
    (await db`select name, ver, value::text as v from apache.kv where name = any(${need})`).forEach(function (r) {
      MEM.kv.set(r.name, { ver: r.ver, value: JSON.parse(r.v) });
    });
  }
  Array.from(MEM.kv.keys()).forEach(function (n) { if (!(n in names)) MEM.kv.delete(n); });
  S = { db: db, meta: meta, metaDirty: {}, users: users, usersDirty: false, names: names, kvDirty: new Map(), audit: [], memAfter: [], monthRaw: {} };
  await loadReportIndex(db);
}

async function flush(db) {
  var k;
  for (k in S.metaDirty) {
    var v = S.meta[k];
    if (v == null) await db`delete from apache.meta where key = ${k}`;
    else await db`insert into apache.meta (key, value) values (${k}, ${String(v)}) on conflict (key) do update set value = excluded.value`;
  }
  for (var e of S.kvDirty) {
    var name = e[0], val = e[1];
    if (val === null) { await db`delete from apache.kv where name = ${name}`; S.memAfter.push([name, null]); continue; }
    var txt = JSON.stringify(val), ver = newVer();
    await db`insert into apache.kv (name, value, ver, size, updated_at) values (${name}, ${txt}::text::json, ${ver}, ${txt.length}, now())
             on conflict (name) do update set value = excluded.value, ver = excluded.ver, size = excluded.size, updated_at = now()`;
    S.memAfter.push([name, LAZY[name] ? null : { ver: ver, value: val }]);
  }
  if (S.usersDirty) {
    var ids = S.users.map(function (u) { return Number(u.id); });
    await db`delete from apache.users where not (id = any(${ids}::int[]))`;
    if (S.users.length) {
      var rows = S.users.map(function (u) {
        return { id: Number(u.id), username: String(u.username), full_name: String(u.fullName || ''), role: String(u.role), national_id: String(u.nationalId || ''),
          pass_hash: String(u.passHash), created_at: String(u.createdAt || ''), scope_type: String(u.scopeType || ''), scope_name: String(u.scopeName || ''), phone: String(u.phone || ''), pass_enc: String(u.passEnc || '') };
      });
      await db`insert into apache.users ${db(rows)} on conflict (id) do update set username = excluded.username, full_name = excluded.full_name,
               role = excluded.role, national_id = excluded.national_id, pass_hash = excluded.pass_hash, created_at = excluded.created_at,
               scope_type = excluded.scope_type, scope_name = excluded.scope_name, phone = excluded.phone, pass_enc = excluded.pass_enc`;
    }
  }
  if (S.audit.length) {
    var ar = S.audit.map(function (r) { return { at: String(r[0] || ''), by: String(r[1] || ''), action: String(r[2] || ''), user_id: String(r[3] == null ? '' : r[3]), username: String(r[4] || ''), details: String(r[5] || '') }; });
    await db`insert into apache.audit ${db(ar)}`;
  }
}
function afterCommit() {
  S.memAfter.forEach(function (x) { if (x[1]) MEM.kv.set(x[0], x[1]); else MEM.kv.delete(x[0]); });
}

/* ---------- الخصائص (بدل PropertiesService) ---------- */
function props() {
  return {
    getProperty: function (k) { return S.meta[k] == null ? null : S.meta[k]; },
    setProperty: function (k, v) { S.meta[k] = String(v); S.metaDirty[k] = 1; },
    deleteProperty: function (k) { delete S.meta[k]; S.meta[k] = null; S.metaDirty[k] = 1; },
    getProperties: function () { var o = {}; Object.keys(S.meta).forEach(function (k) { if (S.meta[k] != null) o[k] = S.meta[k]; }); return o; }
  };
}
/* v26: كلمة المرور المقروءة للمدير — AES-256-GCM. المفتاح في السيرفر بس (APACHE_PASS_KEY أو مفتاح عشوائي في apache.meta)
   والدخول نفسه لسه بالهاش (PBKDF2). محدش يقدر يفك التشفير غير السيرفر، ومش بيرجّعها غير لمدير النظام. */
function passKey(create) {
  var env = (typeof Deno !== 'undefined' && Deno.env.get('APACHE_PASS_KEY')) || '';
  if (env) return createHash('sha256').update(env).digest();
  var p = props(), k = p.getProperty('PASS_KEY');
  if (!k) { if (!create) return null; k = randomBytes(32).toString('base64'); p.setProperty('PASS_KEY', k); }
  return Buffer.from(k, 'base64');
}
function encPw(plain) {
  plain = String(plain == null ? '' : plain).slice(0, 200);
  if (!plain) return '';
  var iv = randomBytes(12), c = createCipheriv('aes-256-gcm', passKey(true), iv);
  var ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + ct.toString('base64');
}
function decPw(enc) {
  try {
    var p = String(enc || '').split(':'); if (p.length !== 4 || p[0] !== 'v1') return '';
    var key = passKey(false); if (!key) return '';
    var dc = createDecipheriv('aes-256-gcm', key, Buffer.from(p[1], 'base64'));
    dc.setAuthTag(Buffer.from(p[2], 'base64'));
    return Buffer.concat([dc.update(Buffer.from(p[3], 'base64')), dc.final()]).toString('utf8');
  } catch (e) { return ''; }
}
// الهاش + النسخة المشفّرة مع بعض. لو الصفحة مبعتتش الباسورد نفسه (نسخة قديمة) النسخة المشفّرة بتتمسح عشان متبقاش غلط
function setPw(u, d) {
  u.passHash = String(d.passHash);
  u.passEnc = d.passPlain ? encPw(d.passPlain) : '';
}
// تليفون مصري: 01xxxxxxxxx → 201xxxxxxxxx (صيغة واتساب)
function cleanPhone(s) {
  var t = String(s == null ? '' : s).replace(/[٠-٩]/g, function (c) { return c.charCodeAt(0) - 0x0660; }).replace(/[^\d]/g, '');
  if (t.indexOf('00') === 0) t = t.slice(2);
  if (/^1\d{9}$/.test(t)) t = '20' + t;
  if (/^01\d{9}$/.test(t)) t = '2' + t;
  return t.slice(0, 15);
}
function bump(name) { var v = newVer(); props().setProperty('v:' + name, v); return v; }

/* ---------- كاش الحسابات التقيلة (في ذاكرة السيرفر، بالنسخة) ---------- */
function bigGet(key) { var h = MEM.calc.get(key); return h == null ? null : h; }
function bigPut(key, str) {
  if (MEM.calc.size > 40) MEM.calc.delete(MEM.calc.keys().next().value);
  MEM.calc.set(key, str);
}

/* ---------- المجموعات ---------- */
// نفس شكل البيانات اللي كان بيرجع من الشيت: الحقول الفاضية بتتشال، والإيدي/التليفون/الرقم القومي نص دايماً
function normalize(value) {
  if (Array.isArray(value) && value.length && value.every(isPlain)) {
    return value.map(function (o) {
      var r = {};
      Object.keys(o).forEach(function (k) {
        var v = o[k];
        if (v === undefined || v === null || v === '') return;
        if (typeof v === 'number') { if (!isFinite(v)) return; if (STR_FIELDS[k]) v = String(v); }
        r[k] = v;
      });
      return r;
    }).filter(function (o) { return Object.keys(o).length; });
  }
  return value;
}
function hasCollection(name) { return S.kvDirty.has(name) ? S.kvDirty.get(name) !== null : (name in S.names); }
function readCollection(name) {
  if (S.kvDirty.has(name)) { var d = S.kvDirty.get(name); return d === null ? undefined : clone(d); }
  if (!(name in S.names)) return undefined;
  var m = MEM.kv.get(name);
  if (!m || m.ver !== S.names[name]) fail('خطأ داخلي: المجموعة ' + name + ' متحمّلتش');
  return clone(m.value);
}
async function readCollectionAsync(name) {
  if (S.kvDirty.has(name) || !LAZY[name]) return readCollection(name);
  if (!(name in S.names)) return undefined;
  var r = await S.db`select value::text as v from apache.kv where name = ${name}`;
  return r.length ? JSON.parse(r[0].v) : undefined;
}
async function readCollectionText(name) {      // للمجموعات الكبيرة: JSON جاهز من غير فك
  if (S.kvDirty.has(name) || !LAZY[name]) { var v = readCollection(name); return v === undefined ? undefined : JSON.stringify(v); }
  if (!(name in S.names)) return undefined;
  var r = await S.db`select value::text as v from apache.kv where name = ${name}`;
  return r.length ? r[0].v : undefined;
}
var colRead = readCollection;
function writeCollection(name, value) {
  if (value === null || value === undefined) { S.kvDirty.set(name, null); return; }
  S.kvDirty.set(name, normalize(clone(value)));
}
function deleteCollection(name) { S.kvDirty.set(name, null); }
function listCollections() {
  var out = {};
  Object.keys(S.names).forEach(function (n) { out[n] = 1; });
  S.kvDirty.forEach(function (v, n) { if (v === null) delete out[n]; else out[n] = 1; });
  return Object.keys(out).filter(function (n) { return NAME_RE.test(n) && n.charAt(0) !== '_'; }).sort();
}

/* ---------- المستخدمين ---------- */
function readUsers() { return S.users.map(function (u) { return Object.assign({}, u); }); }
function writeUsers(list) {
  try { auditUsers(readUsers(), list); } catch (e) {}
  S.users = list.map(function (u) { return Object.assign({}, u); });
  S.usersDirty = true;
}

/* ================= الجلسات وحماية التخمين (جداول، عشان تفضل بين الطلبات) ================= */
async function newSession(uid) {
  var t = (randomUUID() + randomUUID()).replace(/-/g, '');
  await S.db`insert into apache.sessions (token_hash, user_id, expires_at) values (${sha(t)}, ${uid}, now() + make_interval(secs => ${SESSION_SEC}))`;
  return t;
}
async function authUser(token) {
  if (!token) fail(NOT_LOGGED);
  var r = await S.db`select user_id from apache.sessions where token_hash = ${sha(token)} and expires_at > now()`;
  if (!r.length) fail(NOT_LOGGED);
  var uid = Number(r[0].user_id);
  var u = S.users.filter(function (x) { return x.id === uid; })[0];
  if (!u) fail(NOT_LOGGED);
  return Object.assign({}, u);
}
async function checkLock(k) {
  var r = await sql`select 1 from apache.fails where k = ${sha(k)} and locked_until > now()`;
  if (r.length) fail('مقفل مؤقتاً. انتظر ' + LOCK_SEC + ' ثانية');
}
// بيتكتب برّه الـ transaction عشان العدّاد يفضل محفوظ حتى لو الطلب فشل
async function regFail(k) {
  var h = sha(k);
  var r = await sql`insert into apache.fails (k, n, expires_at) values (${h}, 1, now() + interval '10 minutes')
    on conflict (k) do update set n = case when apache.fails.expires_at < now() then 1 else apache.fails.n + 1 end, expires_at = now() + interval '10 minutes'
    returning n`;
  var n = Number(r[0].n);
  if (n >= FAIL_MAX) { await sql`update apache.fails set n = 0, locked_until = now() + make_interval(secs => ${LOCK_SEC}) where k = ${h}`; return 0; }
  return FAIL_MAX - n;
}
async function clearFail(k) { await sql`delete from apache.fails where k = ${sha(k)}`; }

/* ================= السحبة: الأعمدة ================= */
var REPORT_COLS = ['date', 'id', 'planned', 'worked', 'shifts', 'breakH', 'late', 'earlyOut', 'noShow', 'excused',
  'orders', 'ordersDone', 'deliv', 'delivDone', 'lostH', 'lostEarn', 'notif', 'accepted', 'cancelled', 'gpsPick', 'gpsDrop'];
var REPORT_DB = ['date', 'id', 'planned', 'worked', 'shifts', 'break_h', 'late', 'early_out', 'no_show', 'excused',
  'orders', 'orders_done', 'deliv', 'deliv_done', 'lost_h', 'lost_earn', 'notif', 'accepted', 'cancelled', 'gps_pick', 'gps_drop'];
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function loadReportIndex(db) {
  var ver = props().getProperty('v:report') || '0';
  if (MEM.ridx && MEM.ridx.ver === ver) return;
  var rows = await db`select date::text as d, count(*)::int as n from apache.report group by date order by date`;
  MEM.ridx = { ver: ver, val: { ver: ver, cols: REPORT_COLS, dates: rows.map(function (r) { return { date: r.d, n: Number(r.n) }; }) } };
}
function reportIndex() { return JSON.parse(JSON.stringify(MEM.ridx.val)); }
var AUDIT_LBL = { username: 'اسم المستخدم', fullName: 'الاسم', role: 'الصلاحية', nationalId: 'الرقم القومي', phone: 'التليفون', scopeType: 'نوع الجهة', scopeName: 'الجهة' };
var ENC_TAG = '#enc:';
function snapUser(u) { var o = {}; Object.keys(AUDIT_LBL).forEach(function (k) { o[AUDIT_LBL[k]] = u[k] == null ? '' : String(u[k]); }); if (u.passEnc) o['كلمة المرور'] = ENC_TAG + u.passEnc; o['اتعمل'] = u.createdAt || ''; return o; }
function auditAdd(rows) { if (rows.length) S.audit = S.audit.concat(rows); }

function auditUsers(before, after) {
  var at = new Date().toISOString(), by = AUDIT_BY || '—', rows = [], bi = {}, ai = {};
  before.forEach(function (u) { bi[u.id] = u; }); after.forEach(function (u) { ai[u.id] = u; });
  after.forEach(function (u) {
    var o = bi[u.id];
    if (!o) { rows.push([at, by, 'إضافة حساب' + (AUDIT_HOW ? ' (' + AUDIT_HOW + ')' : ''), u.id, u.username, JSON.stringify(snapUser(u))]); return; }
    var ch = [];
    Object.keys(AUDIT_LBL).forEach(function (k) { if (String(o[k] == null ? '' : o[k]) !== String(u[k] == null ? '' : u[k])) ch.push({ f: AUDIT_LBL[k], from: String(o[k] == null ? '' : o[k]), to: String(u[k] == null ? '' : u[k]) }); });
    if (o.passHash !== u.passHash) ch.push({ f: 'كلمة المرور', from: o.passEnc ? ENC_TAG + o.passEnc : '••••', to: u.passEnc ? ENC_TAG + u.passEnc : 'اتغيّرت' });
    if (ch.length) rows.push([at, by, (AUDIT_HOW || 'تعديل حساب'), u.id, u.username, JSON.stringify({ changes: ch, now: snapUser(u) })]);
  });
  before.forEach(function (o) { if (!ai[o.id]) rows.push([at, by, 'حذف حساب', o.id, o.username, JSON.stringify(snapUser(o))]); });
  auditAdd(rows);
}
async function auditRead(d) {
  var n = Math.max(50, Math.min(3000, Number(d.limit) || 1000));
  var r = await S.db`select at, by, action, user_id, username, details from apache.audit order by n desc limit ${n}`;
  // الباسوردات في السجل متخزنة متشفّرة، وبتتفك هنا بس (السجل للمدير بس)
  var unEnc = function (s) { return String(s || '').indexOf(ENC_TAG) < 0 ? s : String(s).replace(/#enc:(v1:[A-Za-z0-9+\/=]+:[A-Za-z0-9+\/=]+:[A-Za-z0-9+\/=]+)/g, function (_, e) { var p = decPw(e); return p ? JSON.stringify(p).slice(1, -1) : '(مش متاحة)'; }); };
  return { rows: r.map(function (x) { return { at: x.at, by: x.by, action: x.action, userId: x.user_id === '' ? '' : (isFinite(+x.user_id) ? +x.user_id : x.user_id), username: x.username, details: unEnc(x.details) }; }) };
}

var RESET_WORD = 'امسح كل حاجة';
var SERVER_VER = 39;   // الصفحات بتتأكد إن السيرفر متحدّث قبل العمليات المهمة
async function systemReset(me, d) {
  var nw = function (s) { return String(s || '').replace(/[ةه]/g, 'ه').replace(/[أإآ]/g, 'ا').replace(/\s+/g, ' ').trim(); };   // «حاجه» = «حاجة»
  if (nw(d.confirm) !== nw(RESET_WORD)) fail('اكتب «' + RESET_WORD + '» عشان تأكد');
  var names = listCollections();
  names.forEach(function (n) { deleteCollection(n); });
  await S.db`delete from apache.report`;
  await S.db`delete from apache.rc_cand`;   // v38: مرشحين الاستقطاب
  names.concat(['report', 'couriers', 'reportCouriers', 'dailyHours', 'orgUnits', MT_NAME, 'fleetSettings', 'supervisorFleet', 'hubTargets']).forEach(bump);
  var nu = 0;
  if (d.users) {
    AUDIT_HOW = 'حذف مع إعادة الضبط';
    var keep = readUsers().filter(function (u) { return u.id === me.id; });
    nu = readUsers().length - keep.length;
    writeUsers(keep);
  }
  auditAdd([[new Date().toISOString(), AUDIT_BY || me.username, 'إعادة ضبط السيستم', me.id, me.username, JSON.stringify({ 'اتمسح': names.length + ' مجموعة بيانات + السحبة', 'حسابات اتمسحت': nu })]]);
  return { success: true, collections: names.length, users: nu };
}

function publicUser(u) {
  var o = { id: u.id, username: u.username, name: u.fullName || u.username, role: u.role };
  if (u.role === 'viewer') { o.scopeType = u.scopeType; o.scopeName = u.scopeName; }
  if (u.role === 'custom') o.perms = permsOf(u);
  if (u.role === 'recruit') { o.scopeType = u.scopeType; o.scopeName = u.scopeName; o.sub = RC_SUB[u.scopeType] || ''; }
  o.systems = userSystems(u);
  return o;
}
// v39: الأنظمة اللي الحساب يقدر يدخلها (صفحة الترحيب بتعرضها بس): ops = إدارة تشغيل طلبات ، rc = إدارة مرشحين طلبات ، hr = الموارد البشرية
function userSystems(u) {
  var s = [], p = u.role === 'custom' ? permsOf(u) : {};
  if (u.role === 'admin' || u.role === 'user' || u.role === 'viewer' || OPS_SECTIONS.some(function (k) { return p[k]; })) s.push('ops');
  if (u.role === 'admin' || u.role === 'recruit' || (u.role === 'viewer' && ['supervisor', 'office', 'areaManager'].indexOf(u.scopeType) >= 0)) s.push('rc');
  if (u.role === 'admin' || HR_SECS.some(function (k) { return p[k]; })) s.push('hr');
  return s;
}
function nextUserId(users) {
  var p = props(), n = Number(p.getProperty('nextId')) || 0;
  var m = users.reduce(function (a, u) { return Math.max(a, u.id); }, 0) + 1;
  if (n < m) n = m;
  p.setProperty('nextId', String(n + 1));
  return n;
}

/* ================= الجلسات وحماية التخمين ================= */
function requireAdmin(me) { if (me.role !== 'admin') fail('صلاحية المدير فقط'); }
function requireEditor(me) {
  if (me.role === 'admin' || me.role === 'user') return;
  if (me.role === 'custom' && customAllow(me, CUR_KEY, CUR_PATH)) return;
  fail(me.role === 'custom' ? 'صلاحيتك في القسم ده للعرض بس (أو مش مسموحلك بيه)' : 'الحساب ده للمشاهدة فقط');
}
/* ---------- v37: الصلاحيات المخصصة (custom) ----------
   المدير بيختار لكل قسم: مش مسموح / عرض / تعديل. بتتخزن في scope_name زي «custody:e,wallets:e,bookings:v».
   السيرفر هو اللي بيحكم: أي طلب كتابة لازم القسم بتاعه يبقى «تعديل»، والقراية لازم القسم «عرض» على الأقل. */
var PERM_SECTIONS = ['dashboard', 'couriers', 'shifts', 'performance', 'targets', 'bookings', 'custody', 'wallets', 'hrEmp', 'hrPay', 'hrExp', 'hrDoc', 'hrPol', 'hrB'];   // v39: hr* = أقسام نظام الموارد البشرية (hrB = النظام الثاني)
var OPS_SECTIONS = ['dashboard', 'couriers', 'shifts', 'performance', 'targets', 'bookings', 'custody', 'wallets'];
var LEGACY_SECTIONS = ['dashboard', 'couriers', 'shifts', 'performance', 'targets'];
var CUR_KEY = '', CUR_PATH = '';
function permsOf(u) {
  var o = {}; if (!u || u.role !== 'custom') return o;
  String(u.scopeName || '').split(',').forEach(function (x) { var p = x.split(':'); if (PERM_SECTIONS.indexOf(p[0]) >= 0 && (p[1] === 'v' || p[1] === 'e')) o[p[0]] = p[1]; });
  return o;
}
function permCan(me, sec, lvl) { if (me.role === 'admin' || me.role === 'user') return true; var p = permsOf(me)[sec]; return lvl === 'e' ? p === 'e' : p === 'v' || p === 'e'; }
// كل مجموعة بيانات بتتكتب من أنهي قسم (رفع السحبة بيحدّث المناديب كمان، فمسموح لقسم السحبة)
var PERM_COL = { couriers: ['couriers', 'shifts'], orgUnits: ['couriers'], fleetSettings: ['couriers'], supervisorFleet: ['couriers'], hubTracking: ['couriers'], bulkSeen: ['couriers'],
  autoReactivated: ['shifts', 'couriers'], reportCouriers: ['shifts'], dailyHours: ['shifts'], monthlyTargets: ['targets'], hubTargets: ['targets'] };
function customAllow(me, key, path) {
  var P = permsOf(me), anyLegacy = LEGACY_SECTIONS.some(function (k) { return P[k]; });
  var method = key.split(' ')[0];
  if (key === 'POST /api/ops/moves' || key === 'POST /api/ops/items') return P.custody === 'e';
  if (key === 'POST /api/ops/wallet') return P.wallets === 'e';
  if (key === 'GET /api/rc/newcomers') return !!P.couriers;      // v38: المستجدين من الاستقطاب
  if (key === 'POST /api/rc/link') return P.couriers === 'e';
  if (/^\/api\/rc\//.test(path)) return false;
  if (method === 'GET') return anyLegacy;
  var dm = /^\/api\/(data|patch)\/([^/]+)$/.exec(path);
  if (dm) { var secs = PERM_COL[decodeURIComponent(dm[2])] || LEGACY_SECTIONS; return secs.some(function (k) { return P[k] === 'e'; }); }
  if (/^\/api\/report\//.test(path) || key === 'POST /api/chat/sysreport') return P.shifts === 'e';
  if (/^\/api\/mt\//.test(path)) return P.targets === 'e';
  if (key === 'POST /api/org/rename') return P.couriers === 'e';
  return false;
}
var CUSTOM_BASIC = { 'POST /api/batch': 1, 'GET /api/me': 1, 'GET /api/account': 1, 'POST /api/account': 1, 'GET /api/ops/data': 1, 'GET /api/version': 1, 'GET /api/vers': 1 };
// المشاهد: مسموح له بمسارات محددة بس (أي حاجة تانية مرفوضة من السيرفر حتى لو حد عدّل الصفحة)
var VIEWER_ROUTES = { 'POST /api/batch': 1, 'GET /api/me': 1, 'GET /api/account': 1, 'POST /api/account': 1, 'GET /api/mt/view': 1, 'GET /api/mt/riders': 1, 'GET /api/ops/data': 1,
  'GET /api/rc/boot': 1, 'GET /api/rc/perf': 1, 'GET /api/rc/list': 1 };   // v38: المشرف والمكتب ومدير المقر بيشوفوا تعييناتهم في الاستقطاب
var RC_BASIC = { 'POST /api/batch': 1, 'GET /api/me': 1, 'GET /api/account': 1, 'POST /api/account': 1, 'GET /api/version': 1 };

/* ================= البيانات: قراءة/كتابة مجموعة ================= */
// كل الكتابة بقت في transaction واحدة مقفولة (pg_advisory_xact_lock) — فالـ withLock بقت مجرد تنفيذ
function withLock(fn) { return fn(); }
var READ_KEYS = { 'POST /api/batch': 1, 'POST /api/login-salt': 1 };

async function route(req, meIn) {
  var method = String(req.method || '').toUpperCase();
  var path = String(req.path || '').split('?')[0];
  var data = req.data || {};
  var key = method + ' ' + path;

  // ---- مسارات عامة ----
  if (key === 'GET /api/status') return { initialized: readUsers().length > 0, ver: SERVER_VER, backend: 'supabase' };
  if (key === 'POST /api/init') return withLock(function () { return initAdmin(data); });
  if (key === 'POST /api/login-salt') return loginSalt(data);
  if (key === 'POST /api/login') return login(data);
  if (key === 'POST /api/reset-password') { AUDIT_BY = String(data.username || '') + ' (نسي الباسورد — بالرقم القومي)'; AUDIT_HOW = 'استرجاع كلمة المرور'; return resetPassword(data); }
  if (key === 'POST /api/logout') {
    if (req.token) await S.db`delete from apache.sessions where token_hash = ${sha(req.token)} or expires_at < now()`;
    return { success: true };
  }
  // v22: نقل البيانات من جوجل شيت — مسموح لو القاعدة لسه فاضية (أول تشغيل) أو للمدير
  if (key === 'POST /api/migrate') {
    var mm = null;
    if (readUsers().length) { mm = await authUser(req.token); requireAdmin(mm); AUDIT_BY = (mm.fullName ? mm.fullName + ' — ' : '') + mm.username; }
    else AUDIT_BY = 'نقل من جوجل شيت';
    return migrateStart(data);
  }

  // ---- لازم تسجيل دخول ----
  var me = meIn || await authUser(req.token);
  AUDIT_BY = (me.fullName ? me.fullName + ' — ' : '') + me.username; AUDIT_HOW = '';
  if (me.role === 'viewer' && !VIEWER_ROUTES[key]) fail('الحساب ده للمشاهدة فقط: مسموح له يشوف التارجت والمحقق بتاعه بس');
  if (me.role === 'recruit' && !RC_BASIC[key] && !/^\/api\/rc\//.test(path)) fail('الحساب ده لنظام الاستقطاب بس');
  CUR_KEY = key; CUR_PATH = path;
  if (me.role === 'custom' && !CUSTOM_BASIC[key] && !customAllow(me, key, path)) fail('مش مسموحلك بالقسم ده — اطلب من المدير يزوّد صلاحيتك');

  // ---- كذا قراءة في طلب واحد (كل طلب جوّه بيتأكد من صلاحياته لوحده) ----
  if (key === 'POST /api/batch') {
    var reqs = Array.isArray(data.reqs) ? data.reqs.slice(0, 60) : [], res = [];
    for (var qi = 0; qi < reqs.length; qi++) {
      var q = reqs[qi];
      try {
        if (!q || String(q.method || 'GET').toUpperCase() !== 'GET') fail('الطلبات المجمّعة للقراءة بس');
        res.push({ ok: true, result: await route({ method: 'GET', path: String(q.path || ''), data: q.data || {}, token: req.token }, me) });
      } catch (e) { res.push({ ok: false, error: String((e && e.message) || e) }); }
    }
    return { res: res };
  }
  if (key === 'GET /api/me') return { user: publicUser(me) };
  if (key === 'GET /api/account') return { username: me.username, fullName: me.fullName || '', nationalId: me.nationalId, phone: me.phone || '' };
  if (key === 'POST /api/account') { AUDIT_HOW = 'عدّل حسابه بنفسه'; return withLock(function () { return updateAccount(me, data); }); }

  if (path === '/api/users' || path === '/api/users/bulk' || /^\/api\/users\/\d+$/.test(path)) {
    requireAdmin(me);
    if (key === 'GET /api/users') {
      return { users: readUsers().map(function (u) {
        return { id: u.id, username: u.username, fullName: u.fullName || '', role: u.role, createdAt: u.createdAt,
          scopeType: u.role === 'viewer' || u.role === 'custom' || u.role === 'recruit' ? u.scopeType : '', scopeName: u.role === 'viewer' || u.role === 'custom' || u.role === 'recruit' ? u.scopeName : '',
          perms: u.role === 'custom' ? permsOf(u) : undefined,
          phone: u.phone || '', hasNid: !!u.nationalId, pw: u.passEnc ? decPw(u.passEnc) : '' }; }) };
    }
    if (key === 'POST /api/users') return withLock(function () { return addUser(data); });
    if (key === 'POST /api/users/bulk') { AUDIT_HOW = 'حساب لكل جهة'; return withLock(function () { return addUsersBulk(data); }); }
    var m = /^\/api\/users\/(\d+)$/.exec(path);
    if (m && method === 'DELETE') return withLock(function () { return delUser(me, Number(m[1])); });
    if (m && method === 'PUT') return withLock(function () { return editUser(me, Number(m[1]), data); });
  }

  // ---- v34: الحجوزات والعهدة والمخزن والمحافظ (المشاهد بيشوف مناديب جهته بس) ----
  if (key === 'GET /api/ops/data') return opsData(me, data);
  if (key === 'POST /api/ops/moves') { requireEditor(me); return opsMoves(me, data); }
  if (key === 'POST /api/ops/items') { requireEditor(me); return opsItems(data); }
  if (key === 'POST /api/ops/wallet') { requireEditor(me); return opsWallet(me, data); }

  // ---- التارجت الشهري ----
  if (key === 'GET /api/mt/view') return mtView(me, data);
  if (key === 'GET /api/mt/riders') return mtRiders(me, data);
  if (key === 'GET /api/mt/entities') { requireEditor(me); return mtEntities(); }
  if (key === 'GET /api/version') return { ver: SERVER_VER, backend: 'supabase' };
  if (key === 'GET /api/audit') { requireAdmin(me); return auditRead(data); }
  if (key === 'POST /api/admin/reset') { requireAdmin(me); return systemReset(me, data); }
  if (key === 'POST /api/org/rename') { requireEditor(me); var orr = orgRename(data); orr.recruit = await rcOrgRename(data); return orr; }
  // ---- v38: نظام الاستقطاب ----
  if (/^\/api\/rc\//.test(path)) return rcRoute(me, key, data);
  if (key === 'POST /api/mt/fix') { requireEditor(me); return withLock(function () { return mtFix(me, data); }); }

  // ---- أرقام النسخ بس (للفحص الدوري بدل ما نقرا البيانات كلها) ----
  if (key === 'GET /api/vers') {
    var all = props().getProperties(), vers = {};
    (Array.isArray(data.names) ? data.names.slice(0, 60) : []).forEach(function (n) { n = String(n); vers[n] = all['v:' + n] || '0'; });
    return { vers: vers };
  }
  // ---- حفظ التعديلات بس (السجلات اللي اتغيرت) بدل ما نكتب المجموعة كلها ----
  var pm = /^\/api\/patch\/([^/]+)$/.exec(path);
  if (pm && method === 'POST') {
    var pn = decodeURIComponent(pm[1]);
    if (!NAME_RE.test(pn) || pn.charAt(0) === '_') fail('اسم مجموعة بيانات غير صالح');
    requireEditor(me);
    if (LAZY[pn]) return { stale: true };
    return patchCollection(pn, data);
  }

  var dm = /^\/api\/data\/([^/]+)$/.exec(path);
  if (dm) {
    var name = decodeURIComponent(dm[1]);
    if (!NAME_RE.test(name) || name.charAt(0) === '_') fail('اسم مجموعة بيانات غير صالح');
    if (method === 'GET') return getData(name, data.ver);
    if (method === 'PUT') {
      requireEditor(me);
      writeCollection(name, data.value === undefined ? null : data.value);
      return { success: true, ver: bump(name) };
    }
  }

  // ---- السحبة (تقرير الأداء اليومي) ----
  if (key === 'GET /api/report/index') return reportIndex();
  if (key === 'GET /api/report/rows') return reportRows(data);
  if (key === 'POST /api/report/put') { requireEditor(me); return reportPut(data); }
  if (key === 'POST /api/report/finish') { requireEditor(me); return reportFinish(data); }
  if (key === 'POST /api/report/rebuild') { requireEditor(me); return { success: true, info: await rebuildDaily(data.basis) }; }
  if (key === 'POST /api/report/delete') { requireAdmin(me); return reportDelete(data); }

  if (key === 'GET /api/backup') {
    requireAdmin(me);
    var kv = {}, names = listCollections();
    for (var bi = 0; bi < names.length; bi++) { var bt = await readCollectionText(names[bi]); if (bt !== undefined && bt !== 'null') kv[names[bi]] = raw(bt); }
    return { users: readUsers(), kv: kv, nextId: Number(props().getProperty('nextId')) || 0, by: me.fullName || me.username };
  }
  if (key === 'POST /api/restore') { requireAdmin(me); return restore(data); }
  // v22: كل السحبة (للتصدير لإكسل/شيت) — للمدير والمحرر
  if (key === 'GET /api/report/all') { requireEditor(me); return reportAll(data); }
  // v29: تنبيه الشات بعد رفع السحبة
  if (key === 'POST /api/chat/sysreport') { requireEditor(me); return chatReportAlert(me, data); }

  fail('غير موجود');
}

async function getData(name, since) {
  var ver = props().getProperty('v:' + name) || '0';
  if (since && since === ver) return { notModified: true, ver: ver };
  if (LAZY[name]) { var t = await readCollectionText(name); return { value: t === undefined ? null : raw(t), ver: ver }; }
  var v = colRead(name);
  return { value: v === undefined ? null : v, ver: ver };
}

// بيطبّق التعديلات على المجموعة (بالـ id). لو حد تاني عدّل قبلك (النسخة اتغيرت) بيرجّع stale والمتصفح بيجيب آخر نسخة.
function patchCollection(name, d) {
  var cur = props().getProperty('v:' + name) || '0';
  if (String(d.base || '') !== cur) return { stale: true };
  var up = (Array.isArray(d.upsert) ? d.upsert : []).filter(isPlain);
  var rm = (Array.isArray(d.remove) ? d.remove : []).map(String);
  if (!up.every(function (o) { return o.id != null && String(o.id) !== ''; })) return { stale: true };
  var old = colRead(name);
  if (!Array.isArray(old)) return { stale: true };
  var pos = {}, okIds = old.every(function (o, i) {
    if (!isPlain(o) || o.id == null || String(o.id) === '' || pos.hasOwnProperty(String(o.id))) return false;
    pos[String(o.id)] = i; return true;
  });
  if (!okIds) return { stale: true };
  var rmSet = {}; rm.forEach(function (k) { rmSet[k] = 1; });
  var next = old.slice(), add = [];
  up.forEach(function (o) { var k = String(o.id); if (pos.hasOwnProperty(k)) next[pos[k]] = o; else add.push(o); });
  next = next.filter(function (o) { return !rmSet[String(o.id)]; }).concat(add);
  writeCollection(name, next);
  return { success: true, ver: bump(name), rows: up.length + rm.length, fast: true };
}

/* ---------- الحسابات ---------- */
function initAdmin(d) {
  if (readUsers().length) fail('النظام مُعدّ بالفعل');
  var username = String(d.username || '').trim();
  if (!username) fail('اسم المستخدم مطلوب');
  if (!/^\d{14}$/.test(String(d.nationalId))) fail('الرقم القومي يجب أن يكون 14 رقماً');
  if (!HASH_RE.test(String(d.passHash))) fail('كلمة مرور غير صالحة');
  writeUsers([{ id: 1, username: username, fullName: String(d.fullName || '').trim(), role: 'admin',
    nationalId: String(d.nationalId), passHash: String(d.passHash), passEnc: encPw(d.passPlain), phone: cleanPhone(d.phone), createdAt: new Date().toISOString() }]);
  props().setProperty('nextId', '2');
  return { success: true };
}

// الهاش بيتحسب في المتصفح (PBKDF2) بنفس السولت المخزّن — السيرفر بيقارن بس
function loginSalt(d) {
  var username = String(d.username || '').trim();
  var u = readUsers().filter(function (x) { return same(x.username, username); })[0];
  if (u) return { salt: u.passHash.split(':')[0] };
  var p = props(), secret = p.getProperty('SECRET');
  if (!secret) { secret = randomUUID(); p.setProperty('SECRET', secret); }
  return { salt: sha(username.toLowerCase() + secret).slice(0, 32) };   // سولت وهمي ثابت (عشان مانفضحش وجود المستخدم)
}

async function login(d) {
  var username = String(d.username || '').trim(), k = 'login|' + username.toLowerCase();
  await checkLock(k);
  var u = readUsers().filter(function (x) { return same(x.username, username); })[0];
  var stored = u ? u.passHash.split(':')[1] : '';
  if (u && stored && d.proof && safeEq(d.proof, stored)) {
    await clearFail(k);
    return { success: true, user: publicUser(u), token: await newSession(u.id) };
  }
  var left = await regFail(k);
  fail(left <= 0 ? 'تجاوزت الحد المسموح. الحساب مقفل لمدة ' + LOCK_SEC + ' ثانية' : 'بيانات خاطئة. متبقي ' + left + ' محاولات');
}

async function resetPassword(d) {
  var username = String(d.username || '').trim(), k = 'reset|' + username.toLowerCase();
  await checkLock(k);
  if (!HASH_RE.test(String(d.passHash))) fail('كلمة مرور غير صالحة');
  var users = readUsers();
  var u = users.filter(function (x) { return same(x.username, username); })[0];
  if (!u || !u.nationalId || u.nationalId !== String(d.nationalId || '').trim()) {   // حساب جهة من غير رقم قومي: الباسورد يتغير من المدير بس
    await regFail(k);
    fail('اسم المستخدم أو الرقم القومي غير صحيح');
  }
  setPw(u, d);
  writeUsers(users);
  await clearFail(k);
  return { success: true, user: publicUser(u), token: await newSession(u.id) };
}

function updateAccount(me, d) {
  if (!/^\d{14}$/.test(String(d.nationalId))) fail('الرقم القومي يجب أن يكون 14 رقماً');
  var username = String(d.username || '').trim();
  if (!username) fail('اسم المستخدم مطلوب');
  var users = readUsers();
  if (users.some(function (u) { return u.id !== me.id && same(u.username, username); })) fail('اسم المستخدم مستخدم بالفعل');
  var u = users.filter(function (x) { return x.id === me.id; })[0];
  u.username = username;
  u.fullName = String(d.fullName || '').trim();
  u.nationalId = String(d.nationalId);
  if (d.phone !== undefined) u.phone = cleanPhone(d.phone);
  if (d.passHash) { if (!HASH_RE.test(String(d.passHash))) fail('كلمة مرور غير صالحة'); setPw(u, d); }
  writeUsers(users);
  return { success: true, user: publicUser(u) };
}

// الصلاحية: admin / user (محرر) / viewer (مشاهد لجهة واحدة)
function cleanScope(role, d) {
  if (role === 'custom') {   // v37: الصلاحيات المخصصة
    var src = d.perms && typeof d.perms === 'object' ? d.perms : permsOf({ role: 'custom', scopeName: d.scopeName }), parts = [];
    PERM_SECTIONS.forEach(function (k) { var v = src[k]; if (v === 'v' || v === 'e') parts.push(k + ':' + v); });
    if (!parts.length) fail('اختار قسم واحد على الأقل يقدر يشوفه أو يعدّل فيه');
    return { scopeType: 'perms', scopeName: parts.join(',') };
  }
  if (role === 'recruit') {   // v38: حساب الاستقطاب مربوط بنوعه واسمه في سجلات الاستقطاب
    var rt = String(d.scopeType || ''), rn = String(d.scopeName || '').trim().replace(/\s+/g, ' ');
    if (!RC_SUB[rt]) fail('اختار نوع حساب الاستقطاب (مسوّق / تحضير / تواصل / مسؤول تسويق)');
    if (!rn) fail('اختار الاسم من سجلات الاستقطاب');
    if (RC_SUB[rt] !== 'mgr' && !rcStaffList().some(function (x) { return x.type === RC_SUB[rt] && nkey(x.name) === nkey(rn); })) fail('الاسم «' + rn + '» مش متسجل في سجلات الاستقطاب');
    return { scopeType: rt, scopeName: rn.slice(0, 200) };
  }
  if (role !== 'viewer') return { scopeType: '', scopeName: '' };
  var t = String(d.scopeType || ''), n = String(d.scopeName || '').trim();
  if (SCOPE_TYPES.indexOf(t) < 0) fail('اختار نوع الجهة اللي المشاهد مربوط بيها');
  if (!n) fail('اختار اسم الجهة اللي المشاهد هيشوف تارجتها');
  n = n === ALL_SCOPE ? n : splitScope(n).join(' | ');      // ممكن أكتر من اسم (مثلاً مكتب ليه كذا فرع) مفصولين بـ |
  if (!n || n.length > 2000) fail('أسماء الجهة طويلة جداً');
  return { scopeType: t, scopeName: n };
}
function splitScope(n) { return String(n || '').split('|').map(function (x) { return x.trim(); }).filter(Boolean); }
function addUser(d) {
  var username = String(d.username || '').trim(), role = d.role || 'user';
  if (!username || !HASH_RE.test(String(d.passHash))) fail('اسم المستخدم وكلمة مرور (6+ أحرف) مطلوبان');
  if (!((role === 'viewer' || role === 'custom' || role === 'recruit') && !d.nationalId) && !/^\d{14}$/.test(String(d.nationalId))) fail('الرقم القومي يجب أن يكون 14 رقماً');
  if (ROLES.indexOf(role) < 0) fail('دور غير صالح');
  var sc = cleanScope(role, d);
  var users = readUsers();
  if (users.some(function (u) { return same(u.username, username); })) fail('اسم المستخدم مستخدم بالفعل');
  users.push({ id: nextUserId(users), username: username, fullName: String(d.fullName || '').trim(), role: role,
    nationalId: String(d.nationalId || ''), passHash: String(d.passHash), passEnc: encPw(d.passPlain), phone: cleanPhone(d.phone),
    createdAt: new Date().toISOString(), scopeType: sc.scopeType, scopeName: sc.scopeName });
  writeUsers(users);
  return { success: true };
}
// v10: حسابات الجهات مرة واحدة (مشاهد لكل مشرف / متابعة / مكتب / مقر ...). الباسوردات بتتعمل وتتشفّر في متصفح المدير،
// والسيرفر بيستلم الهاش بس. اللي اسم المستخدم بتاعه موجود أو جهته ليها حساب بيتساب زي ما هو.
function addUsersBulk(d) {
  var list = Array.isArray(d.users) ? d.users.slice(0, 400) : [];
  if (!list.length) fail('مفيش حسابات');
  var users = readUsers(), made = [], skipped = [];
  list.forEach(function (x) {
    var username = String(x && x.username || '').trim();
    try {
      if (!username || !HASH_RE.test(String(x.passHash))) fail('بيانات ناقصة');
      if (users.some(function (u) { return same(u.username, username); })) fail('اسم المستخدم موجود');
      var sc = cleanScope('viewer', x);
      if (users.some(function (u) { return u.role === 'viewer' && u.scopeType === sc.scopeType && nkey(u.scopeName) === nkey(sc.scopeName); })) fail('الجهة دي ليها حساب');
      users.push({ id: nextUserId(users), username: username, fullName: String(x.fullName || '').trim().slice(0, 120), role: 'viewer',
        nationalId: '', passHash: String(x.passHash), passEnc: encPw(x.passPlain), phone: cleanPhone(x.phone),
        createdAt: new Date().toISOString(), scopeType: sc.scopeType, scopeName: sc.scopeName });
      made.push(username);
    } catch (e) { skipped.push({ username: username, why: String(e.message || e) }); }
  });
  if (made.length) writeUsers(users);
  return { success: true, made: made, skipped: skipped };
}

// تعديل مستخدم (المدير بس): الاسم / الصلاحية / الجهة / كلمة مرور جديدة اختياري — بيسري فوراً على الجلسات المفتوحة
function editUser(me, id, d) {
  var users = readUsers(), u = users.filter(function (x) { return x.id === id; })[0];
  if (!u) fail('المستخدم مش موجود');
  var role = d.role || u.role;
  if (ROLES.indexOf(role) < 0) fail('دور غير صالح');
  if (id === me.id && role !== 'admin') fail('مينفعش تشيل صلاحية المدير من حسابك');
  if (u.role === 'admin' && role !== 'admin' && users.filter(function (x) { return x.role === 'admin'; }).length < 2) fail('لازم يفضل مدير نظام واحد على الأقل');
  var sc = cleanScope(role, d);
  if (d.username !== undefined) {
    var un = String(d.username).trim();
    if (!un) fail('اسم المستخدم مطلوب');
    if (users.some(function (x) { return x.id !== id && same(x.username, un); })) fail('اسم المستخدم مستخدم بالفعل');
    u.username = un;
  }
  if (d.fullName !== undefined) u.fullName = String(d.fullName).trim();
  if (d.nationalId) { if (!/^\d{14}$/.test(String(d.nationalId))) fail('الرقم القومي يجب أن يكون 14 رقماً'); u.nationalId = String(d.nationalId); }
  if (d.phone !== undefined) u.phone = cleanPhone(d.phone);
  if (d.passHash) { if (!HASH_RE.test(String(d.passHash))) fail('كلمة مرور غير صالحة'); setPw(u, d); }
  u.role = role; u.scopeType = sc.scopeType; u.scopeName = sc.scopeName;
  writeUsers(users);
  return { success: true };
}

function delUser(me, id) {
  if (id === me.id) fail('لا يمكنك حذف حسابك الحالي');
  writeUsers(readUsers().filter(function (u) { return u.id !== id; }));
  return { success: true };
}

/* ---------- الاستعادة من نسخة احتياطية (نفس صيغة نسخ النظام القديم) ---------- */
async function restore(d) {
  var users = d.users, kv = d.kv;
  if (!Array.isArray(users) || !users.length || !kv || typeof kv !== 'object' || Array.isArray(kv)) fail('بنية النسخة غير صالحة');
  var okUser = function (u) {
    return u && isFinite(u.id) && String(u.username || '').trim() && ROLES.indexOf(u.role) >= 0 && HASH_RE.test(String(u.passHash));
  };
  if (!users.every(okUser)) fail('بيانات المستخدمين في النسخة غير صالحة');
  if (!users.some(function (u) { return u.role === 'admin'; })) fail('النسخة مفيهاش حساب مدير');
  var names = Object.keys(kv);
  if (!names.every(function (n) { return NAME_RE.test(n) && n.charAt(0) !== '_'; })) fail('أسماء المجموعات في النسخة غير صالحة');

  names.forEach(function (n) { writeCollection(n, kv[n]); bump(n); });
  listCollections().forEach(function (n) { if (names.indexOf(n) < 0) { deleteCollection(n); bump(n); } });
  writeUsers(users.map(function (u) {
    return { id: Number(u.id), username: String(u.username), fullName: String(u.fullName || ''), role: u.role,
      nationalId: String(u.nationalId || ''), passHash: String(u.passHash), createdAt: String(u.createdAt || ''),
      phone: cleanPhone(u.phone), passEnc: /^v1:/.test(String(u.passEnc || '')) ? String(u.passEnc) : '',
      scopeType: u.role === 'viewer' ? String(u.scopeType || '') : '', scopeName: u.role === 'viewer' ? String(u.scopeName || '') : '' };
  }));
  var maxId = users.reduce(function (a, u) { return Math.max(a, Number(u.id)); }, 0);
  props().setProperty('nextId', String(Math.max(Number(d.nextId) || 0, maxId + 1)));
  return { success: true };
}
/* ================= السحبة (تقرير الأداء اليومي) =================
   تاب _report : أعمدة ثابتة (REPORT_COLS). التاريخ والإيدي نص، والباقي أرقام.
   - put     : بيضيف صفوف (ولو أول دفعة فيها replace بيمسح الأيام دي الأول عشان مفيش تكرار)
   - finish  : بيحدّث بيانات المناديب اللي ظهروا في السحبة (reportCouriers) ويعيد بناء الساعات اليومية (dailyHours)
   - rows    : بيرجّع صفوف فترة (from..to) واختياري مندوب واحد (id)
   - index   : الأيام الموجودة وعدد الصفوف في كل يوم */
/* ================= السحبة (تقرير الأداء اليومي) =================
   جدول apache.report : صف لكل مندوب في كل يوم. التاريخ والإيدي نص، والباقي أرقام.
   - put     : بيضيف صفوف (ولو فيها replace بيمسح الأيام دي الأول عشان مفيش تكرار)
   - finish  : بيحدّث بيانات المناديب اللي ظهروا في السحبة (reportCouriers) ويعيد بناء الساعات اليومية (dailyHours)
   - rows    : بيرجّع صفوف فترة (from..to) واختياري مندوب واحد (id)
   - index   : الأيام الموجودة وعدد الصفوف في كل يوم */
function realDate(s) {
  s = String(s || '');
  if (!DATE_RE.test(s)) return false;
  var y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10);
  return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
// 2026-02-31 ← آخر يوم في الشهر (الصفحات ساعات بتبعت -31 لأي شهر)
function clampDate(s) {
  s = String(s || '');
  if (!DATE_RE.test(s) || realDate(s)) return s;
  var y = +s.slice(0, 4), m = Math.min(12, Math.max(1, +s.slice(5, 7)));
  var last = new Date(Date.UTC(y, m, 0)).getUTCDate(), d = Math.min(Math.max(1, +s.slice(8, 10)), last);
  return y + '-' + ('0' + m).slice(-2) + '-' + ('0' + d).slice(-2);
}

async function reportRows(d) {
  var from = clampDate(d.from), to = clampDate(d.to), id = d.id ? String(d.id).trim() : '';
  if (!realDate(from) || !realDate(to)) fail('فترة غير صالحة');
  var cols = REPORT_DB.slice(2).map(function (c) { return 'r.' + c; }).join(', ');
  var q = 'select coalesce(json_agg(json_build_array(r.date::text, r.id, ' + cols + ') order by r.date, r.id), \'[]\')::text as j ' +
    'from apache.report r where r.date >= $1::date and r.date <= $2::date' + (id ? ' and r.id = $3' : '');
  var res = await S.db.unsafe(q, id ? [from, to, id] : [from, to]);
  return { ver: props().getProperty('v:report') || '0', cols: REPORT_COLS, rows: raw(res[0].j) };
}
// v22: كل السحبة مرة واحدة (للتصدير) — بالشهر عشان الرد ميبقاش ضخم
async function reportAll(d) {
  var month = String(d.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) fail('اختار شهر');
  return reportRows({ from: month + '-01', to: month + '-31' });
}

async function reportPut(d) {
  var rows = d.rows, n = REPORT_COLS.length, removed = 0;
  if (!Array.isArray(rows)) fail('بيانات السحبة غير صالحة');
  if (Array.isArray(d.replace) && d.replace.length) {
    var ds = d.replace.map(String).filter(realDate);
    if (ds.length) removed = (await S.db`delete from apache.report where date = any(${ds}::date[])`).count;
  }
  var vals = [];
  rows.forEach(function (r) {
    if (!Array.isArray(r) || r.length !== n) fail('صف في السحبة عدد أعمدته غلط');
    var dt = String(r[0]), id = String(r[1]).trim();
    if (!realDate(dt) || !/^[\w.-]{1,40}$/.test(id)) return;
    var row = [dt, id];
    for (var j = 2; j < n; j++) { var v = r[j]; row.push(v === null || v === '' || v === undefined || !isFinite(+v) ? null : +v); }
    vals.push(row);
  });
  for (var i = 0; i < vals.length; i += 5000) {
    var part = JSON.stringify(vals.slice(i, i + 5000));
    var sel = REPORT_DB.map(function (c, k) { return k === 0 ? '(e->>0)::date' : k === 1 ? '(e->>1)' : '(e->>' + k + ')::float8'; }).join(', ');
    await S.db.unsafe('insert into apache.report (' + REPORT_DB.join(', ') + ') select ' + sel + ' from json_array_elements($1::text::json) e', [part]);
  }
  return { success: true, added: vals.length, removed: removed, ver: bump('report') };
}

function vehNorm(v) { var t = String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
  if (/^(bike|motor ?bike|motorcycle|scooter|مكن|مكنه|مكنة|موتوسيكل|موتور)$/i.test(t)) return 'Bike';
  if (/^(bicycle|bicycles|cycle|walker|walkers|walk|عجل|عجله|عجلة|مشي|ووكر)$/i.test(t)) return 'Bicycle';
  return t; }
// people = [{ id, name, zone, vehicle, phone, governorate, supervisor, hub, status, contractEnd, weeks, date }]
async function reportFinish(d) {
  var people = Array.isArray(d.people) ? d.people : [];
  var list = readCollection('reportCouriers') || [];
  if (!Array.isArray(list)) list = [];
  var map = {};
  list.forEach(function (x) { if (x && x.id != null) map[String(x.id)] = x; });
  var F = ['name', 'zone', 'vehicle', 'phone', 'governorate', 'supervisor', 'hub', 'status', 'contractEnd', 'weeks'];
  people.forEach(function (p) {
    if (!p || !p.id) return;
    var id = String(p.id).trim(), dt = String(p.date || ''), e = map[id];
    if (!/^[\w.-]{1,40}$/.test(id)) return;
    if (!e) e = map[id] = { id: id, firstDate: dt, lastDate: dt };
    if (dt && (!e.firstDate || dt < e.firstDate)) e.firstDate = dt;
    var newer = !e.lastDate || dt >= e.lastDate;
    if (dt && newer) e.lastDate = dt;
    F.forEach(function (k) {
      var v = p[k]; if (v === undefined || v === null || v === '') return;
      if (k === 'vehicle') v = vehNorm(v);
      if (newer || e[k] === undefined || e[k] === '') e[k] = typeof v === 'number' ? v : String(v).slice(0, 200);
    });
  });
  var out = Object.keys(map).map(function (k) { return map[k]; });
  if (out.length) { writeCollection('reportCouriers', out); bump('reportCouriers'); }
  return { success: true, couriers: out.length, info: await rebuildDaily(d.basis) };
}

// الساعات اليومية لكل مندوب من السحبة: booked = الساعات المخططة | actual = ساعات العمل الفعلية
// الساعات اليومية لكل مندوب من السحبة = ساعات العمل الفعلية (بتتجمع في القاعدة نفسها)
async function rebuildDaily(basis) {
  basis = 'actual';   // v10: الساعات المحققة = ساعات العمل الفعلية دايماً (اتشال اختيار «المخططة»)
  var rows = await S.db`select id, json_object_agg(d, h order by d)::text as hours, min(d) as f, max(d) as l from (
      select id, date::text as d, round(sum(worked)::numeric, 2)::float8 as h from apache.report where worked > 0 group by id, date) s group by id`;
  var dd = await S.db`select count(distinct date)::int as n, min(date)::text as f, max(date)::text as l from apache.report where worked > 0`;
  var cs = readCollection('couriers') || [], rc = readCollection('reportCouriers') || [], cm = {}, rm = {};
  if (Array.isArray(cs)) cs.forEach(function (c) { if (c && c.id != null) cm[String(c.id)] = c; });
  if (Array.isArray(rc)) rc.forEach(function (c) { if (c && c.id != null) rm[String(c.id)] = c; });
  var out = rows.map(function (x) {
    var id = String(x.id).trim(), c = cm[id] || {}, r = rm[id] || {};
    return { empId: id, name: String(c.name || r.name || ''), supervisor: String(c.supervisor || ''), hub: String(c.hub || ''),
      status: String(c.status || 'شغال'), registered: !!cm[id], hours: JSON.parse(x.hours) };
  });
  writeCollection('dailyHours', out.length ? out : null);
  bump('dailyHours');
  var di = dd[0] || {};
  return { basis: basis, employees: out.length, days: Number(di.n) || 0, from: di.f || '', to: di.l || '' };
}

async function reportDelete(d) {
  var ds = (Array.isArray(d.dates) ? d.dates : []).map(String).filter(realDate);
  if (!ds.length) fail('اختار أيام للمسح');
  var removed = (await S.db`delete from apache.report where date = any(${ds}::date[])`).count;
  bump('report');
  // المناديب اللي مبقوش في أي يوم في السحبة بيتشالوا من «مناديب السحبة» (فمش هيفضلوا ظاهرين في التنبيهات)
  var left = {};
  (await S.db`select distinct id from apache.report`).forEach(function (r) { left[String(r.id).trim()] = 1; });
  var rc = readCollection('reportCouriers');
  if (Array.isArray(rc)) {
    var keep = rc.filter(function (c) { return c && left[String(c.id).trim()]; });
    if (keep.length !== rc.length) { writeCollection('reportCouriers', keep.length ? keep : null); bump('reportCouriers'); }
  }
  return { success: true, removed: removed, info: await rebuildDaily() };
}

/* ================= v22: نقل البيانات من جوجل شيت (النظام القديم) =================
   المتصفح بيسحب نسخة كاملة من Code.gs القديم (الحسابات + كل المجموعات + سجل الحسابات) ويبعتها هنا مرة واحدة،
   وبعدين بيبعت السحبة شهر بشهر على /api/report/put، وفي الآخر /api/report/rebuild. */
async function migrateStart(d) {
  var users = d.users, kv = d.kv;
  if (!Array.isArray(users) || !users.length || !kv || typeof kv !== 'object' || Array.isArray(kv)) fail('بيانات النقل غير صالحة');
  await restore({ users: users, kv: kv, nextId: d.nextId });
  await S.db`delete from apache.report`;
  bump('report');
  if (Array.isArray(d.audit) && d.audit.length) {
    await S.db`delete from apache.audit`;
    S.audit = [];
    var rows = d.audit.slice(0, 5000).reverse().filter(isPlain).map(function (r) {
      return [String(r.at || ''), String(r.by || ''), String(r.action || ''), r.userId == null ? '' : String(r.userId), String(r.username || ''), typeof r.details === 'string' ? r.details : JSON.stringify(r.details || '')];
    });
    S.audit = rows;
  }
  auditAdd([[new Date().toISOString(), AUDIT_BY || 'نقل', 'نقل البيانات من جوجل شيت إلى Supabase', '', '', JSON.stringify({ 'حسابات': users.length, 'مجموعات بيانات': Object.keys(kv).length })]]);
  // جلسة دخول لحساب المدير اللي عمل النقل (عشان يكمّل رفع السحبة)
  var all = readUsers(), who = String(d.asUser || '').trim();
  var u = all.filter(function (x) { return x.role === 'admin' && who && same(x.username, who); })[0] || all.filter(function (x) { return x.role === 'admin'; })[0];
  return { success: true, users: all.length, collections: Object.keys(kv).length, token: await newSession(u.id), user: publicUser(u) };
}

var MT_NAME = 'monthlyTargets', ORG_NAME = 'orgUnits';
var MT_TYPES = ['followup', 'zone', 'supervisor', 'office', 'hub', 'areaManager', 'governorate', 'ops', 'perf'];
// v17: ops = مسؤول تشغيل (تارجته على إجمالي ساعات الشركة كلها) | perf = مسؤول أداء (بيتحاسب على متوسط UTR للشركة كلها)
var MT_ALL_TYPES = { ops: 1, perf: 1 };
var MT_LINK_DEFAULT = { zone: 'zone', supervisor: 'supervisor', office: 'office', followup: 'zone', hub: 'hub', areaManager: 'areaManager', governorate: 'governorate' };
var MT_LINK_FIELDS = ['supervisor', 'hub', 'followUp', 'zone', 'areaManager', 'governorate', 'office'];
// الحقل اللي في سجل المناديب لكل نوع جهة (المكتب = عمود «المكتب»، أو مجموعة مشرفين لو اتحددوا)
var MT_TYPE_FIELD = { zone: 'zone', supervisor: 'supervisor', hub: 'hub', followup: 'followUp', areaManager: 'areaManager', governorate: 'governorate', office: 'office' };
var MT_NAME_FIELD = function (ty) { return MT_TYPE_FIELD[ty] || 'person'; };

// مفتاح مطابقة الأسماء: يتجاهل المسافات والنقطتين والهمزات والتاء المربوطة و"ال" في الأول (للمقرات والزونات والمحافظات)
function nkey(s, field) {
  var t = String(s == null ? '' : s).toLowerCase()
    .replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x0660; })
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '')
    .replace(/مهندسيين/g, 'مهندسين').replace(/[\s:：_\-.,،()]+/g, '');
  if (field === 'hub' || field === 'zone' || field === 'governorate') {
    t = t.replace(/^مقر/, '').replace(/^محافظه/, '').replace(/^ال/, '');
    if (PLACE_ALIAS[t]) t = PLACE_ALIAS[t];
  }
  return t;
}
// أسماء أماكن بالإنجليزي في الشيت (زي Alexandria في عمود الزون) = نفس المكان بالعربي
var PLACE_ALIAS = { alexandria: 'اسكندريه', alex: 'اسكندريه', cairo: 'قاهره', giza: 'جيزه', maadi: 'معادي', nasrcity: 'مدينهنصر',
  heliopolis: 'مصرالجديده', october: 'اكتوبر', '6thofoctober': 'اكتوبر', sheikhzayed: 'شيخزايد', zayed: 'شيخزايد', shubra: 'شبرا',
  helwan: 'حلوان', mohandessin: 'مهندسين', mohandeseen: 'مهندسين', haram: 'هرم', tahrir: 'تحرير', palmhills: 'بالمهيلز', ainshams: 'عينشمس', obour: 'عبور', mokattam: 'مقطم' };
// «هيكل» الاسم: بيتجاهل «ال» وكلمة مكتب/مقر وحروف المد (ا و ي) — عشان «سامح الشبل : مهندسين» = «سامح شبل : المهندسيين» و«بافلي» = «بافيلي»
function skel(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x0660; })
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '')
    .replace(/[:：_\-.,،()|\/]+/g, ' ').split(/\s+/).filter(Boolean)
    .map(function (w) { return w.length > 3 ? w.replace(/^ال/, '') : w; })
    .filter(function (w) { return w !== 'مكتب' && w !== 'مقر' && w !== 'و'; })
    .join('').replace(/[اوي]/g, '');
}
function personPart(s) { var t = String(s == null ? '' : s), i = t.search(/[:：]/); return i > 0 ? t.slice(0, i) : t; }
// قاموس أسماء السجل لحقل معيّن: مطابقة بالاسم بالظبط، وبعدين بالهيكل، وبعدين بالشخص (لو التارجت مكتوب فيه اسم الشخص من غير المنطقة)
function nameIndex(values, field) {
  var ex = {}, sk = {}, pe = {};
  var add = function (m, k, v) { if (k) (m[k] || (m[k] = {}))[v] = 1; };
  Object.keys(values).forEach(function (k) {
    var v = values[k];
    ex[k] = k; add(sk, skel(v), k); add(pe, skel(personPart(v)), k);
  });
  return function (name) {
    var k = nkey(name, field);
    if (!k) return [];
    if (ex[k]) return [k];
    var s1 = skel(name);
    if (s1 && sk[s1]) return Object.keys(sk[s1]);
    if (field === 'hub' || field === 'zone' || field === 'governorate') return [];
    if (s1 && !/[:：]/.test(String(name)) && pe[s1]) return Object.keys(pe[s1]);
    return [];
  };
}
// v11: مطابقة «قريبة» للأسماء اللي مكتوبة بشكل مختلف (حرف زيادة/ناقص، كلمة زيادة زي «شبرا» و«شبرا الخيمة»)
function lev(a, b) {
  if (a === b) return 0;
  var m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  var prev = [], cur = [], i, j;
  for (j = 0; j <= n; j++) prev[j] = j;
  for (i = 1; i <= m; i++) {
    cur = [i];
    for (j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function lratio(a, b) { return a && b ? 1 - lev(a, b) / Math.max(a.length, b.length) : 0; }
function placeTxt(v) { var k = nkey(v, 'zone'); return PLACE_ALIAS[k] ? PLACE_ALIAS[k] : (/^[a-z0-9 ]+$/i.test(String(v)) ? k : String(v)); }
function toks(s) { return String(s == null ? '' : s).split(/[\s:：_\-.,،()|\/]+/).map(skel).filter(Boolean); }
// درجة التشابه من 0 لـ 1
function nameSim(a, b, place) {
  if (place) { a = placeTxt(a); b = placeTxt(b); }
  var sa = skel(a), sb = skel(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  var s = lratio(sa, sb), ta = toks(a), tb = toks(b);
  if (ta.length && tb.length) {
    var sh = ta.length <= tb.length ? ta : tb, lo = sh === ta ? tb : ta, hit = 0;
    sh.forEach(function (w) { if (lo.some(function (x) { return x === w || (Math.min(w.length, x.length) >= 3 && lratio(w, x) >= 0.75); })) hit++; });
    var cover = hit / sh.length, all = hit / lo.length;
    s = Math.max(s, sh.length >= 2 && cover === 1 ? Math.max(0.85, all) : (cover + all) / 2 * 0.9);
  }
  return Math.round(s * 100) / 100;
}
var PLACE_F = { hub: 1, zone: 1, governorate: 1 };
function splitList(v) {
  var arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(/[|،,\n]/);
  return arr.map(function (x) { return String(x).trim(); }).filter(Boolean);
}
function mtLinks(t) {
  var by = MT_LINK_FIELDS.indexOf(t.linkBy) >= 0 ? t.linkBy : (MT_LINK_DEFAULT[t.type] || 'supervisor');
  var arr = splitList(t.links);
  if (!arr.length) {   // من غير ربط: المتابعة بالزون بتاعها (ولو مفيش زون باسم الموظف)، والباقي بالاسم
    if (by === 'zone' && String(t.zone || '').trim()) arr = [String(t.zone).trim()];
    else if (by === 'zone' && t.type === 'followup') { by = 'followUp'; arr = [String(t.name)]; }
    else if (t.name) arr = [String(t.name)];
  }
  return { by: by, keys: arr.map(function (x) { return nkey(x, by); }) };
}
function mtAllTargets() {
  var v = colRead(MT_NAME);
  return Array.isArray(v) ? v.filter(function (t) { return t && t.month && t.type && t.name; }) : [];
}
function orgUnits() {
  var v = colRead(ORG_NAME);
  return Array.isArray(v) ? v.filter(function (u) { return u && u.type && String(u.name || '').trim(); }) : [];
}
function mtVer() {
  var p = props();
  return [MT_NAME, ORG_NAME, 'report', 'couriers', 'reportCouriers', 'fleetSettings'].map(function (n) { return p.getProperty('v:' + n) || '0'; }).join('.');
}
// الحساب يشوف صفوف نوعه بس اللي اسمها من ضمن أسماء جهته (ممكن أكتر من اسم مفصولين بـ |)
function sameScope(me, t) {
  if (t.type !== me.scopeType) return false;
  if (me.scopeName === ALL_SCOPE) return true;
  var tf = MT_TYPE_FIELD[t.type], tk = nkey(t.name, tf), ts = skel(t.name);
  return splitScope(me.scopeName).some(function (n) { return nkey(n, tf) === tk || (ts && skel(n) === ts); });
}
function curMonth() { return cairoDate(new Date(), false); }

// شهور فيها سحبة أو تارجت
function mtMonths(targets) {
  var months = {};
  targets.forEach(function (t) { months[String(t.month)] = 1; });
  reportIndex().dates.forEach(function (x) { months[x.date.slice(0, 7)] = 1; });
  return Object.keys(months).sort();
}

async function mtView(me, d) {
  var month = String(d.month || '');
  var all = mtAllTargets();
  var mine = me.role === 'viewer' ? all.filter(function (t) { return sameScope(me, t); }) : all;
  var ml = mtMonths(mine);
  if (!/^\d{4}-\d{2}$/.test(month)) {   // الافتراضي: الشهر الحالي لو فيه سحبة أو تارجت، وإلا آخر شهر قبله
    var cur = curMonth();
    var past = ml.filter(function (x) { return x <= cur; });
    month = past.length ? past[past.length - 1] : (ml.length ? ml[ml.length - 1] : cur);
  }
  await preMonth(month);
  var res = mtCompute(month);
  var out = { month: month, months: ml, basis: res.basis, dates: res.dates, daysInMonth: res.daysInMonth, rows: stripIds(res.rows), total: res.total, typeTot: res.typeTot };
  if (me.role !== 'viewer') {   // v20: عشان الصفحة تقول بوضوح لو الشيت فاضي (مفيش سحبة / مفيش جهات)
    var ri = reportIndex(), cs = colRead('couriers');
    out.stats = { ver: SERVER_VER, reportDays: ri.dates.length, firstDay: ri.dates.length ? ri.dates[0].date : '', lastDay: ri.dates.length ? ri.dates[ri.dates.length - 1].date : '',
      orgUnits: orgUnits().length, couriers: Array.isArray(cs) ? cs.length : 0, targets: all.length };
  }
  if (me.role === 'viewer') {
    out.rows = stripIds(res.rows.filter(function (t) { return sameScope(me, t); })).map(function (r) {   // الاقتراحات فيها أسماء جهات تانية
      if (r.match) { r.match = JSON.parse(JSON.stringify(r.match)); delete r.match.sug; } return r; });
    out.scope = { type: me.scopeType, name: me.scopeName };
    out.under = underRows(me, res.rows, month);
    delete out.total; delete out.typeTot;
  } else out.unmatched = res.unmatched;
  return out;
}

// v14: الهيكلة (محافظة ← مقر بمديره ← زون؛ والمتابعة بزوناتها) — المقر والمحافظة ومدير المقر والمتابعة بتوع أي مندوب بتتحسب من الزون
function buildStruct() {
  var S = { hubs: {}, zones: {}, zoneFu: {}, fuList: {}, fuShift: {}, has: false };
  var units = orgUnits();
  units.forEach(function (u) { if (u.type === 'hub') S.hubs[nkey(u.name, 'hub')] = u; });
  units.forEach(function (u) { if (u.type === 'zone') { S.zones[nkey(u.name, 'zone')] = u; S.has = true; } });
  // v17: الزون ممكن يبقى ليه موظف متابعة نهاري وموظف ليلي — المندوب بيتنسب للنهاري (عشان ما يتحسبش مرتين)، والليلي بيشوف نفس الزونات
  units.forEach(function (u) { if (u.type !== 'followup') return; var nm = String(u.name).trim(), sh = String(u.shift || '').trim() === 'ليلي' ? 'ليلي' : 'نهاري';
    S.fuShift[nkey(nm, 'followUp')] = sh;
    splitList(u.zones).forEach(function (z) { var k = nkey(z, 'zone'), l = S.fuList[k] || (S.fuList[k] = []); if (!l.some(function (x) { return x.shift === sh; })) l.push({ name: nm, shift: sh }); }); });
  Object.keys(S.fuList).forEach(function (k) { var l = S.fuList[k].sort(function (a, b) { return (a.shift === 'ليلي') - (b.shift === 'ليلي'); }); S.zoneFu[k] = l[0].name; });
  return S;
}
function zoneDerive(S, zone) {
  var z = S.zones[nkey(zone, 'zone')]; if (!z) return null;
  var h = S.hubs[nkey(z.hub, 'hub')] || {};
  return { zone: String(z.name).trim(), hub: String(h.name || z.hub || '').trim(), governorate: String(h.governorate || '').trim(),
    areaManager: String(h.manager || '').trim(), followUp: S.zoneFu[nkey(z.name, 'zone')] || '' };
}
function deriveRec(S, c) {
  if (!S.has || !c) return c;
  var zi = zoneDerive(S, c.zone); if (!zi) return c;
  var o = {}; Object.keys(c).forEach(function (k) { o[k] = c[k]; });
  Object.keys(zi).forEach(function (k) { o[k] = zi[k]; });
  return o;
}
// بيانات المناديب (السجل أولاً، وبعدين آخر سحبة) + ساعات ومؤشرات الشهر من السحبة
function mtMonthData(month) {
  var ck = 'mtd3:' + month + ':' + mtVer(), hit = bigGet(ck);
  if (hit) return JSON.parse(hit);
  var res = mtMonthDataRaw(month);
  try { bigPut(ck, JSON.stringify(res), 21600); } catch (e) {}
  return res;
}
var MT_MK = { planned: 2, worked: 3, shifts: 4, breakH: 5, late: 6, noShow: 8, excused: 9, orders: 10, ordersDone: 11, deliv: 12, delivDone: 13, lostH: 14, notif: 16, accepted: 17, cancelled: 18 };
// v22: أرقام الشهر بتتجمع في القاعدة نفسها (مندوب × يوم) قبل الحساب
async function preMonth(month) {
  if (S.monthRaw[month] || bigGet('mtd3:' + month + ':' + mtVer())) return;
  var cols = Object.keys(MT_MK).map(function (k) { var c = REPORT_DB[MT_MK[k]]; return 'sum(' + c + ') filter (where ' + c + ' > 0) as ' + c; }).join(', ');
  S.monthRaw[month] = await S.db.unsafe('select id, date::text as d, ' + cols + ' from apache.report where date >= $1::date and date <= $2::date group by id, date',
    [month + '-01', clampDate(month + '-31')]);
}
function mtMonthDataRaw(month) {
  var basis = 'actual';   // v10: المحقق دايماً من ساعات العمل الفعلية
  var y = Number(month.slice(0, 4)), mo = Number(month.slice(5, 7));
  var dim = new Date(y, mo, 0).getDate();
  var info = {};
  var rc = colRead('reportCouriers') || [], cs = colRead('couriers') || [];
  if (Array.isArray(rc)) rc.forEach(function (c) { if (c && c.id != null) info[String(c.id).trim()] = { supervisor: c.supervisor, hub: c.hub, zone: c.zone, governorate: c.governorate, name: c.name, reg: false }; });
  if (Array.isArray(cs)) cs.forEach(function (c) {
    if (!c || c.id == null) return;
    var id = String(c.id).trim(), o = info[id] || (info[id] = {});
    o.reg = true;
    ['supervisor', 'hub', 'followUp', 'zone', 'areaManager', 'governorate', 'office', 'name', 'vehicle', 'status'].forEach(function (k) { if (c[k] != null && String(c[k]).trim() !== '' && String(c[k]).trim() !== '#N/A') o[k] = c[k]; });
  });
  var ST = buildStruct();
  if (ST.has) Object.keys(info).forEach(function (id) { var zi = zoneDerive(ST, info[id].zone); if (zi) Object.keys(zi).forEach(function (k) { info[id][k] = zi[k]; }); });
  var hrs = {}, dset = {}, met = {};
  // مؤشرات الأداء من السحبة (بنفس معادلات تقرير طلبات): بتتجمع لكل مندوب على الشهر
  var MK = { planned: 2, worked: 3, shifts: 4, breakH: 5, late: 6, noShow: 8, excused: 9, orders: 10, ordersDone: 11, deliv: 12, delivDone: 13, lostH: 14, notif: 16, accepted: 17, cancelled: 18 };
  var RR = S.monthRaw[month];
  if (!RR) fail('خطأ داخلي: بيانات الشهر متحمّلتش');
  RR.forEach(function (r) {
    var dt = r.d, id = String(r.id).trim(); if (!id) return;
    dset[dt] = 1;
    var m = met[id] || (met[id] = {});
    Object.keys(MK).forEach(function (k) { var v = Number(r[REPORT_DB[MK[k]]]); if (v > 0) m[k] = (m[k] || 0) + v; });
    var h = Number(r.worked);
    if (!(h > 0)) return;
    var e = hrs[id] || (hrs[id] = {});
    e[dt] = (e[dt] || 0) + h;
  });
  Object.keys(met).forEach(function (id) { if (!hrs[id]) hrs[id] = {}; });
  return { basis: basis, dim: dim, info: info, hrs: hrs, met: met, dates: Object.keys(dset).sort() };
}

// كل جهات «إدارة طلبات» (المحفوظة + الأسماء اللي في سجل المناديب) كصفوف من غير تارجت
function mtEntityRows(month, targets) {
  var have = {}, out = [], hasOrg = {};
  targets.forEach(function (t) { have[t.type + '|' + nkey(t.name, MT_TYPE_FIELD[t.type])] = 1; });
  orgUnits().forEach(function (u) { hasOrg[u.type] = 1; if (u.type === 'hub' && String(u.manager || '').trim()) hasOrg.areaManager = 1; });
  var push = function (u, derived) {
    var ty = String(u.type), f = MT_TYPE_FIELD[ty], k = ty + '|' + nkey(u.name, f);
    if (MT_TYPES.indexOf(ty) < 0 || have[k]) return;
    if (derived && hasOrg[ty]) return;   // v19: النوع ده متسجّل في إدارة طلبات = الصفوف من إدارة طلبات بس
    have[k] = 1;
    var r = { id: 'e:' + k, month: month, type: ty, name: String(u.name).trim(), hub: u.hub || '', zone: '', noTarget: true, derived: !!derived };
    if (MT_ALL_TYPES[ty]) { r.linkBy = 'all'; r.links = []; }
    else if (ty === 'office' && splitList(u.supervisors).length) { r.linkBy = 'supervisor'; r.links = splitList(u.supervisors); }
    else if (ty === 'followup' && splitList(u.zones).length) { r.linkBy = 'zone'; r.links = splitList(u.zones); r.shift = String(u.shift || '').trim() === 'ليلي' ? 'ليلي' : 'نهاري'; }
    else { r.linkBy = f; r.links = [r.name]; }
    out.push(r);
  };
  orgUnits().forEach(function (u) { push(u, false); if (u.type === 'hub' && String(u.manager || '').trim()) push({ type: 'areaManager', name: u.manager }, false); });
  var ST = buildStruct();
  [colRead('couriers') || []].forEach(function (list) {
    if (Array.isArray(list)) list.forEach(function (c) {
      if (!c || /اقال|إقال/.test(String(c.status || ''))) return;
      c = deriveRec(ST, c);
      Object.keys(MT_TYPE_FIELD).forEach(function (ty) {
        var v = String(c[MT_TYPE_FIELD[ty]] == null ? '' : c[MT_TYPE_FIELD[ty]]).trim();
        if (v && v !== '#N/A') push({ type: ty, name: v, hub: ty === 'supervisor' ? c.hub : '' }, true);
      });
    });
  });
  return out;
}

// لكل نوع جهة: الحقول اللي اسمها ممكن يتطابق عليها في سجل المناديب بالترتيب
// المكتب: الأول فرع المكتب في عمود المشرف (زي «مكتب خالد هلال : عين شمس»)، ولو مش موجود يبقى صاحب المكتب في عمود «المكتب»
var MT_TRY = { zone: ['zone'], supervisor: ['supervisor'], office: ['supervisor', 'office'], hub: ['hub'], areaManager: ['areaManager'], governorate: ['governorate'], followup: ['followUp'] };

function mtCompute(month) {
  var ck = 'mt8:' + month + ':' + mtVer(), hit = bigGet(ck);
  if (hit) return JSON.parse(hit);

  var targets = mtAllTargets().filter(function (t) { return String(t.month) === month; });
  var list = targets.concat(mtEntityRows(month, targets));
  var D = mtMonthData(month), info = D.info, hrs = D.hrs, met = D.met, dl = D.dates;

  // أسماء السجل لكل حقل (للمطابقة الذكية)
  var vals = {}, resolvers = {};
  MT_LINK_FIELDS.forEach(function (f) { vals[f] = {}; });
  Object.keys(info).forEach(function (id) { var c = info[id]; MT_LINK_FIELDS.forEach(function (f) { var v = String(c[f] == null ? '' : c[f]).trim(); if (v && v !== '#N/A') { var k = nkey(v, f); if (k && !vals[f][k]) vals[f][k] = v; } }); });
  var resolve = function (f, name) { if (!resolvers[f]) resolvers[f] = nameIndex(vals[f], f); return resolvers[f](name); };

  // ساعات ومناديب كل اسم في السجل (عشان الاقتراحات)
  var vstat = {};
  Object.keys(hrs).forEach(function (id) {
    var c = info[id] || {}, e = hrs[id], th = 0;
    Object.keys(e).forEach(function (dt) { th += e[dt]; });
    if (!(th > 0)) return;
    MT_LINK_FIELDS.forEach(function (f) { var k = nkey(c[f], f); if (!k || !vals[f][k]) return; var s0 = vstat[f + '|' + k] || (vstat[f + '|' + k] = { h: 0, r: 0, ids: [] }); s0.h += th; s0.r++; s0.ids.push(id); });
  });

  var FU_Z = {}, FU_SH = {};
  orgUnits().forEach(function (u) { if (u.type === 'followup') { var k = nkey(u.name, 'followUp'); FU_Z[k] = splitList(u.zones); FU_SH[k] = String(u.shift || '').trim() === 'ليلي' ? 'ليلي' : 'نهاري'; } });
  // ربط كل تارجت بأسماء السجل: الربط المكتوب بإيد المدير أولاً، وإلا الاسم/الزون بالمطابقة الذكية
  var link = list.map(function (t, i) {
    var explicit = splitList(t.links).length > 0, by, keys = [], miss = [], fields;
    var addTo = function (f, ks) { ks.forEach(function (k) { if (keys.indexOf(f + '|' + k) < 0) keys.push(f + '|' + k); }); };
    if (MT_ALL_TYPES[t.type]) return { by: 'all', all: true, keys: [], miss: [], fields: [], auto: [], sug: [] };
    if (!explicit && t.type === 'followup' && !String(t.zone || '').trim() && FU_Z[nkey(t.name, 'followUp')]) {   // v17: موظف متابعة متسجّل في إدارة طلبات = بزوناته
      by = 'zone'; fields = ['zone'];
      FU_Z[nkey(t.name, 'followUp')].forEach(function (z) { var r = resolve('zone', z); if (r.length) addTo('zone', r); else miss.push(z); });
    } else if (explicit) {
      by = MT_LINK_FIELDS.indexOf(t.linkBy) >= 0 ? t.linkBy : (MT_LINK_DEFAULT[t.type] || 'supervisor'); fields = [by];
      splitList(t.links).forEach(function (v) { var r = resolve(by, v); if (r.length) addTo(by, r); else miss.push(v); });
    } else if (t.type === 'followup' && String(t.zone || '').trim()) {
      by = 'zone'; fields = ['zone'];
      var rz = resolve('zone', t.zone); if (rz.length) addTo('zone', rz); else miss.push(String(t.zone).trim());
    } else {
      var tries = MT_TRY[t.type] || [MT_LINK_DEFAULT[t.type] || 'supervisor']; fields = tries;
      for (var q = 0; q < tries.length && !keys.length; q++) { by = tries[q]; addTo(by, resolve(by, t.name)); }
      if (!keys.length) { by = tries[0]; miss.push(String(t.name)); }
    }
    return { by: by, keys: keys, miss: miss, fields: fields, auto: [], sug: [] };
  });
  // v11: اللي ملقيناهوش بالظبط: لو فيه اسم واحد بس قريب منه ومحدش واخده = يتربط لوحده (ويظهر في «مراجعة الأسماء» للتأكيد)
  var claimed = {}, covered = {}, famK = function (ty) { return ty === 'office' ? 'supervisor' : ty; };
  list.forEach(function (t, i) { if (!t.noTarget) link[i].keys.forEach(function (fk) {
    claimed[famK(t.type) + '#' + fk] = 1; var cv = covered[famK(t.type)] || (covered[famK(t.type)] = {});
    ((vstat[fk] || {}).ids || []).forEach(function (id) { cv[id] = 1; }); }); });
  // الاسم «مأخوذ» لو تارجت تاني واخده، أو أغلب مناديبه محسوبين على تارجت تاني من نفس العيلة (زي صاحب مكتب فروعه ليها تارجت)
  var isTaken = function (fk, ty) { if (claimed[famK(ty) + '#' + fk]) return true; var ids = (vstat[fk] || {}).ids || [], cv = covered[famK(ty)] || {};
    return ids.length > 0 && ids.filter(function (id) { return cv[id]; }).length / ids.length >= 0.5; };
  var PERSON_F = { supervisor: 1, office: 1, followUp: 1, areaManager: 1 };
  // في أسماء الأشخاص لازم اسم الشخص نفسه يبقى قريب (مش بس المنطقة)
  var personOk = function (a, b) {   // كل كلمات الاسم الأقصر موجودة في التاني (بحرف زيادة/ناقص)، أو الاسمين شبه بعض جداً
    var ta = toks(a), tb = toks(b); if (!ta.length || !tb.length) return false;
    var sh = ta.length <= tb.length ? ta : tb, lo = sh === ta ? tb : ta;
    if (sh.every(function (w) { return lo.some(function (x) { return x === w || (Math.min(w.length, x.length) >= 3 && lratio(w, x) >= 0.75); }); })) return true;
    return lratio(skel(a), skel(b)) >= 0.8;
  };
  var simOf = function (a, b, f) { if (PERSON_F[f] && !personOk(personPart(a), personPart(b))) return 0; return nameSim(a, b, PLACE_F[f]); };
  list.forEach(function (t, i) {
    var L = link[i]; if (t.noTarget || !L.miss.length) return;
    L.miss = L.miss.filter(function (v) {
      var cands = [];
      L.fields.forEach(function (f) { Object.keys(vals[f]).forEach(function (k) {
        var sc = simOf(v, vals[f][k], f); if (sc >= 0.45 && vstat[f + '|' + k]) cands.push({ f: f, k: k, s: sc }); }); });
      cands.sort(function (a, b) { return b.s - a.s || (vstat[b.f + '|' + b.k] || { h: 0 }).h - (vstat[a.f + '|' + a.k] || { h: 0 }).h; });
      var b0 = cands[0], b1 = cands[1];
      if (b0 && b0.s >= 0.8 && (!b1 || b1.s < b0.s - 0.1) && !isTaken(b0.f + '|' + b0.k, t.type)) {
        if (!L.keys.length) L.by = b0.f;
        if (b0.f === L.by) {
          L.keys.push(b0.f + '|' + b0.k); claimed[famK(t.type) + '#' + b0.f + '|' + b0.k] = 1;
          L.auto.push({ from: v, to: vals[b0.f][b0.k], by: b0.f, score: b0.s });
          return false;
        }
      }
      cands.slice(0, 4).forEach(function (c) { var st = vstat[c.f + '|' + c.k] || { h: 0, r: 0 };
        L.sug.push({ miss: v, name: vals[c.f][c.k], by: c.f, score: c.s, hours: Math.round(st.h), riders: st.r, taken: isTaken(c.f + '|' + c.k, t.type) }); });
      return true;
    });
  });
  var idx = {}, allT = [];
  link.forEach(function (L, i) { if (L.all) allT.push(i); });
  link.forEach(function (L, i) { L.keys.forEach(function (fk) { var m = idx[fk] || (idx[fk] = []); if (m.indexOf(i) < 0) m.push(i); }); });

  var acc = list.map(function () { return { hours: 0, daily: {}, riders: {}, ridersDaily: {}, m: {} }; });
  var un = { supervisor: {}, hub: {}, followUp: {}, zone: {} };
  // v11: المندوب يبقى «مش داخل في تارجت» بس لو مفيش ولا تارجت من نفس العيلة بيحسبه (مش لكل عمود لوحده)
  var FAM = [{ k: 'supervisor', t: { supervisor: 1, office: 1 }, f: ['supervisor', 'office'] }, { k: 'followup', t: { followup: 1, zone: 1 }, f: ['zone', 'followUp'] }, { k: 'hub', t: { hub: 1 }, f: ['hub'] }];
  FAM.forEach(function (F) { F.has = targets.some(function (t) { return F.t[t.type]; }); });
  var tot = { hours: 0, riders: 0, unreg: 0, m: {} };
  Object.keys(hrs).forEach(function (id) {
    var c = info[id] || {}, e = hrs[id], th = 0, hitT = {}, mm = met[id] || {};
    Object.keys(e).forEach(function (dt) { th += e[dt]; });
    tot.hours += th; if (th > 0) tot.riders++; if (!c.reg) tot.unreg++;
    Object.keys(mm).forEach(function (k) { tot.m[k] = (tot.m[k] || 0) + mm[k]; });
    MT_LINK_FIELDS.forEach(function (f) {
      var k = nkey(c[f], f), l2 = k && idx[f + '|' + k];
      if (l2) l2.forEach(function (ti) { hitT[ti] = 1; });
    });
    allT.forEach(function (ti) { hitT[ti] = 1; });
    if (th > 0) FAM.forEach(function (F) {
      if (!F.has || Object.keys(hitT).some(function (ti) { return !list[ti].noTarget && F.t[list[ti].type]; })) return;
      for (var z = 0; z < F.f.length; z++) {
        var f = F.f[z], v = String(c[f] == null ? '' : c[f]).trim();
        if (!v || v === '#N/A') continue;
        var uf = un[f] ? f : 'supervisor', k = nkey(v, f), u = un[uf][k] || (un[uf][k] = { name: v, by: f, hours: 0, riders: 0 });
        u.hours += th; u.riders++; return;
      }
    });
    Object.keys(hitT).forEach(function (ti) {
      var a = acc[ti];
      Object.keys(mm).forEach(function (k) { a.m[k] = (a.m[k] || 0) + mm[k]; });
      if (!Object.keys(e).length) return;
      a.riders[id] = 1;
      Object.keys(e).forEach(function (dt) {
        a.hours += e[dt];
        a.daily[dt] = (a.daily[dt] || 0) + e[dt];
        a.ridersDaily[dt] = (a.ridersDaily[dt] || 0) + 1;
      });
    });
  });

  // v13: عدد المناديب لكل جهة = المسجلين في إدارة طلبات (مش مقالين) المربوطين بيها — نفس رقم «المناديب (شغال)»
  var LEFT_RE = /اقال|إقال|مفصول|terminat|fired|left/i, regCnt = list.map(function () { return 0; }), regIds = list.map(function () { return []; });
  Object.keys(info).forEach(function (id) {
    var c = info[id]; if (!c.reg || LEFT_RE.test(String(c.status || ''))) return;
    var hit = {};
    MT_LINK_FIELDS.forEach(function (f) { var k = nkey(c[f], f), l = k && idx[f + '|' + k]; if (l) l.forEach(function (ti) { hit[ti] = 1; }); });
    allT.forEach(function (ti) { hit[ti] = 1; });
    Object.keys(hit).forEach(function (ti) { regCnt[ti]++; regIds[ti].push(id); });
  });

  // جهة من غير تارجت مناديبها أغلبهم داخلين في تارجت من نفس النوع (زي صاحب مكتب فروعه ليها تارجت) = مش بنكررها
  // المشرف والمكتب أخوات: فروع المكاتب مكتوبة في عمود المشرف، ومشرفين الشركة مكتوبين في عمود المكتب
  var withT = {}, anyOff = {}, SIB = { supervisor: ['supervisor', 'office'], office: ['office', 'supervisor'] };
  list.forEach(function (t, i) {
    var ids0 = Object.keys(acc[i].riders);
    if (!t.noTarget) (SIB[t.type] || [t.type]).forEach(function (ty) { var s2 = withT[ty] || (withT[ty] = {}); ids0.forEach(function (id) { s2[id] = 1; }); });
    if (t.type === 'office') ids0.forEach(function (id) { anyOff[id] = 1; });
  });
  // تارجتين بيتحسبوا على نفس الناس (اسم متكرر بكتابة مختلفة) = تحذير
  var owner = {};
  list.forEach(function (t, i) { if (t.noTarget) return; var sh0 = t.type === 'followup' ? (t.shift || FU_SH[nkey(t.name, 'followUp')] || 'نهاري') : '';   // v17: نهاري وليلي على نفس الزون = عادي
    link[i].keys.forEach(function (fk) { var o = t.type + sh0 + '#' + fk; if (owner[o] === undefined) owner[o] = i; else if (owner[o] !== i) link[i].dup = list[owner[o]].name; }); });

  var r2 = function (x) { return Math.round(x * 100) / 100; };
  var rmap = function (o) { var o2 = {}; Object.keys(o).forEach(function (k) { o2[k] = r2(o[k]); }); return o2; };
  var rows = [];
  list.forEach(function (t, i) {
    var a = acc[i], o = {}, L = link[i], ids = Object.keys(a.riders);
    if (t.noTarget && t.derived) {   // v19: جهات إدارة طلبات المسجّلة بتظهر دايماً (حتى لو لسه مالهاش ساعات)
      if (t.derived && !(a.hours > 0)) return;
      if (!(a.hours > 0) && !regCnt[i]) return;   // v13: جهة محفوظة مالهاش ولا مندوب ولا ساعات (زي اسم قديم اتغيّر) = مش بتظهر
      var s3 = withT[t.type] || {}, inT = ids.filter(function (id) { return s3[id]; }).length;
      if (ids.length && inT / ids.length >= 0.5) return;
      if (t.type === 'supervisor' && /مكتب/.test(t.name) && ids.length && ids.filter(function (id) { return anyOff[id]; }).length / ids.length >= 0.5) return;   // فرع مكتب = بيظهر في المكاتب
    }
    Object.keys(t).forEach(function (k) { o[k] = t[k]; });
    var days = dl.length, rsum = 0;
    Object.keys(a.ridersDaily).forEach(function (dt) { rsum += a.ridersDaily[dt]; });
    o.ach = { hours: r2(a.hours), days: days, riders: ids.length,
      avgRiders: days ? r2(rsum / days) : 0, avgDaily: days ? r2(a.hours / days) : 0,
      daily: rmap(a.daily), ridersDaily: a.ridersDaily, m: rmap(a.m) };
    o.couriers = regCnt[i]; o.couriersNet = '';
    if (t.type === 'followup') o.shift = t.shift || FU_SH[nkey(t.name, 'followUp')] || 'نهاري';
    if (L.all) o.match = { by: 'all', names: ['كل الشركة'], miss: [] }; else
    o.match = { by: L.by, names: L.keys.map(function (fk) { var p = fk.indexOf('|'); return vals[fk.slice(0, p)][fk.slice(p + 1)] || fk.slice(p + 1); }), miss: L.miss };
    if (L.auto.length) o.match.auto = L.auto;
    if (L.sug.length) o.match.sug = L.sug;
    if (L.dup) o.match.dup = L.dup;
    o._ids = ids; o._reg = regIds[i];
    rows.push(o);
  });
  // اقتراح أقرب تارجت لكل اسم مالوش تارجت
  var famOf = { supervisor: FAM[0], office: FAM[0], zone: FAM[1], followUp: FAM[1], hub: FAM[2] };
  var near = function (name, f) {
    var F = famOf[f], out = [];
    targets.forEach(function (t) {
      if (!F.t[t.type] || t.id == null) return;
      var lbl = f === 'zone' && t.type !== 'zone' ? (t.zone || '') : t.name, sc = lbl ? simOf(name, lbl, f) : 0;
      splitList(t.links).forEach(function (x) { sc = Math.max(sc, simOf(name, x, f)); });
      if (sc >= 0.5) out.push({ id: t.id, name: t.name, score: sc });
    });
    return out.sort(function (a, b) { return b.score - a.score; }).slice(0, 2);
  };
  var unmatched = { none: FAM.filter(function (F) { return !F.has && F.k !== 'hub'; }).map(function (F) { return F.k; }) };
  Object.keys(un).forEach(function (f) {
    unmatched[f] = Object.keys(un[f]).map(function (k) { var u = un[f][k]; return { name: u.name, by: u.by, hours: r2(u.hours), riders: u.riders }; })
      .sort(function (a, b) { return b.hours - a.hours; }).slice(0, 60);
    unmatched[f].forEach(function (u) { var nr = near(u.name, u.by); if (nr.length) u.near = nr; });
  });
  // v17: إجمالي كل نوع من غير تكرار (موظف متابعة نهاري وليلي على نفس الزون = المندوب بيتحسب مرة واحدة)
  var typeTot = {};
  rows.forEach(function (o) { var T = typeTot[o.type] || (typeTot[o.type] = { ids: {}, reg: {} });
    o._ids.forEach(function (id) { T.ids[id] = 1; }); (o._reg || []).forEach(function (id) { T.reg[id] = 1; }); });
  Object.keys(typeTot).forEach(function (ty) { var T = typeTot[ty], h = 0, ids = Object.keys(T.ids);
    ids.forEach(function (id) { var e = hrs[id] || {}; Object.keys(e).forEach(function (dt) { h += e[dt]; }); });
    typeTot[ty] = { hours: r2(h), riders: ids.length, couriers: Object.keys(T.reg).length }; });
  deriveFromZones(rows, D.dim);   // v33: المتابعة والمقرات ومديرين المقرات والمحافظات والتشغيل = مجموع تارجت الزونات
  var res = { basis: D.basis, dates: dl, daysInMonth: D.dim, rows: rows, unmatched: unmatched, typeTot: typeTot,
    total: { hours: r2(tot.hours), riders: tot.riders, unreg: tot.unreg, m: rmap(tot.m) } };
  try { bigPut(ck, JSON.stringify(res), 21600); } catch (e) {}
  return res;
}
// v33 (قرار الإدارة 2/12): التارجت بيتكتب بإيد للزونات والمشرفين والمكاتب بس (ساعات + أوردرات + بونص).
// المتابعة = مجموع زوناتها | المقر = مجموع زوناته | مدير المقر = مجموع زونات مقراته | المحافظة = مجموع زونات مقراتها | التشغيل = كل الزونات
// البونص بس هو اللي بيتكتب بإيد للجهات دي. مسؤول الأداء (UTR) بيفضل يدوي.
var TGT_F = ['t1Daily', 't1Monthly', 't2Daily', 't2Monthly', 'o1Daily', 'o1Monthly', 'o2Daily', 'o2Monthly'];
var ZONE_SUM_TYPES = { followup: 1, hub: 1, areaManager: 1, governorate: 1, ops: 1 };
function deriveFromZones(rows, dim) {
  var num = function (v) { var x = Number(v); return isFinite(x) && x > 0 ? x : 0; };
  var zt = {};
  rows.forEach(function (r) {
    if (r.type !== 'zone' || r.noTarget) return;
    var o = {};
    ['t1', 't2', 'o1', 'o2'].forEach(function (p) { var d = num(r[p + 'Daily']), m = num(r[p + 'Monthly']); o[p + 'Daily'] = d || (m ? m / dim : 0); o[p + 'Monthly'] = m || d * dim; });
    zt[nkey(r.name, 'zone')] = { name: String(r.name).trim(), t: o };
  });
  var units = orgUnits(), hubs = units.filter(function (u) { return u.type === 'hub'; }), zones = units.filter(function (u) { return u.type === 'zone'; });
  var zonesOfHubs = function (hs) { var hk = {}; hs.forEach(function (h) { hk[nkey(h.name, 'hub')] = 1; });
    return zones.filter(function (z) { return hk[nkey(z.hub, 'hub')]; }).map(function (z) { return z.name; }); };
  var fuZ = {}; units.forEach(function (u) { if (u.type === 'followup') fuZ[nkey(u.name, 'followUp')] = splitList(u.zones); });
  rows.forEach(function (r) {
    if (!ZONE_SUM_TYPES[r.type]) return;
    var zl;
    if (r.type === 'followup') zl = fuZ[nkey(r.name, 'followUp')] || (String(r.zone || '').trim() ? [r.zone] : []);
    else if (r.type === 'hub') zl = zonesOfHubs(hubs.filter(function (h) { return nkey(h.name, 'hub') === nkey(r.name, 'hub'); }));
    else if (r.type === 'areaManager') zl = zonesOfHubs(hubs.filter(function (h) { return nkey(h.manager, 'areaManager') === nkey(r.name, 'areaManager'); }));
    else if (r.type === 'governorate') zl = zonesOfHubs(hubs.filter(function (h) { return nkey(h.governorate, 'governorate') === nkey(r.name, 'governorate'); }));
    else zl = zones.map(function (z) { return z.name; });
    var sum = {}, used = [], seen = {}, miss = [];
    TGT_F.forEach(function (f) { sum[f] = 0; });
    zl.forEach(function (z) { var k = nkey(z, 'zone'); if (seen[k]) return; seen[k] = 1; var e = zt[k]; if (!e) { miss.push(String(z).trim()); return; } used.push(e.name); TGT_F.forEach(function (f) { sum[f] += e.t[f]; }); });
    TGT_F.forEach(function (f) { r[f] = sum[f] > 0 ? Math.round(sum[f] * 10) / 10 : ''; });
    r.auto = true; r.autoZones = used; r.autoZonesAll = zl.length; r.autoMissing = miss;
    r.noTarget = !(sum.t1Monthly > 0);
  });
}
// v11: «مراجعة الأسماء»: تأكيد ربط / تعديل اسم التارجت (ولو اسم الجهة اتغيّر، حسابات الجهة دي بتتعدّل معاه)
function mtFix(me, d) {
  var items = (Array.isArray(d.items) ? d.items : []).filter(isPlain).slice(0, 300);
  if (!items.length) fail('مفيش تعديلات');
  var list = colRead(MT_NAME);
  if (!Array.isArray(list)) fail('مفيش تارجت محفوظ');
  var pos = {}, up = {}, ren = [];
  list.forEach(function (t, i) { if (isPlain(t) && t.id != null) pos[String(t.id)] = i; });
  items.forEach(function (it) {
    var id = String(it.id), i = pos[id];
    if (i === undefined) fail('التارجت ده مش موجود — حدّث الصفحة');
    var t = up[id] || (up[id] = JSON.parse(JSON.stringify(list[i])));
    if (it.action === 'link') {
      var by = String(it.by || '');
      if (MT_LINK_FIELDS.indexOf(by) < 0) fail('نوع ربط غير صالح');
      var vs = splitList(it.values).slice(0, 100).map(function (x) { return x.slice(0, 200); });
      if (!vs.length) fail('مفيش أسماء للربط');
      t.linkBy = by; t.links = vs;
    } else if (it.action === 'rename') {
      var v = String(it.value == null ? '' : it.value).trim().slice(0, 200), f = it.field === 'zone' ? 'zone' : 'name';
      if (!v) fail('الاسم الجديد فاضي');
      var old = String(t[f] || ''), ls = splitList(t.links);
      if (ls.length === 1 && (nkey(ls[0]) === nkey(old) || skel(ls[0]) === skel(old))) t.links = [];
      if (f === 'name' && nkey(v) !== nkey(old)) ren.push({ type: t.type, from: old, to: v });
      t[f] = v;
    } else fail('إجراء غير معروف');
  });
  var r = patchCollection(MT_NAME, { base: props().getProperty('v:' + MT_NAME) || '0', upsert: Object.keys(up).map(function (k) { return up[k]; }) });
  if (r.stale) fail('حصل تعارض في الحفظ — حدّث الصفحة وجرب تاني');
  var nu = 0;
  if (ren.length) {
    var users = readUsers();
    users.forEach(function (u) {
      if (u.role !== 'viewer' || !u.scopeName || u.scopeName === ALL_SCOPE) return;
      var ch = false, names = splitScope(u.scopeName).map(function (n) {
        for (var j = 0; j < ren.length; j++) if (ren[j].type === u.scopeType && (nkey(n) === nkey(ren[j].from) || skel(n) === skel(ren[j].from))) { ch = true; return ren[j].to; }
        return n;
      });
      if (ch) { u.scopeName = names.join(' | '); nu++; }
    });
    if (nu) writeUsers(users);
  }
  return { success: true, saved: Object.keys(up).length, users: nu, ver: r.ver };
}
// v13: تغيير اسم جهة = بيتغيّر في كل حتة مرة واحدة (المناديب، جهات إدارة طلبات، التارجت، الربط، حسابات الدخول) ومفيش اسم قديم بيفضل
var ORG_FIELD = { supervisor: 'supervisor', office: 'office', followup: 'followUp', hub: 'hub', areaManager: 'areaManager', governorate: 'governorate', zone: 'zone' };
function orgRename(d) {
  var ty = String(d.type || ''), f = ORG_FIELD[ty];
  if (!f) fail('نوع جهة غير صالح');
  var from = String(d.from == null ? '' : d.from).trim(), to = String(d.to == null ? '' : d.to).trim().slice(0, 200);
  if (!from || !to) fail('الاسم مطلوب');
  var fk = nkey(from, f), same = function (v) { return v != null && String(v).trim() !== '' && nkey(v, f) === fk; };
  if (!fk || fk === nkey(to, f) && String(from) === String(to)) return { success: true, couriers: 0, units: 0, targets: 0, users: 0 };
  var out = { success: true, couriers: 0, units: 0, targets: 0, users: 0 };
  var patch = function (name, fn) {
    var list = colRead(name); if (!Array.isArray(list)) return 0;
    var up = [], rm = [];
    list.forEach(function (o) { if (!isPlain(o) || o.id == null) return; var r = fn(JSON.parse(JSON.stringify(o))); if (r === 'rm') rm.push(String(o.id)); else if (r) up.push(r); });
    if (!up.length && !rm.length) return 0;
    var r2 = patchCollection(name, { base: props().getProperty('v:' + name) || '0', upsert: up, remove: rm });
    if (r2.stale) fail('حصل تعارض في الحفظ — حدّث الصفحة وجرب تاني');
    return up.length + rm.length;
  };
  // المناديب (والسحبة) اللي مكتوب عندهم الاسم القديم
  out.couriers = patch('couriers', function (c) { if (same(c[f])) { c[f] = to; return c; } return null; });
  if (f === 'supervisor' || f === 'hub' || f === 'zone' || f === 'governorate') patch('reportCouriers', function (c) { if (same(c[f])) { c[f] = to; return c; } return null; });
  // جهات إدارة طلبات: السجل اللي بيتعدّل بياخد الاسم الجديد، وأي سجل تاني بالاسم القديم بيتشال (بعد ما بياخد منه البيانات الناقصة)
  var keep = String(d.id || ''), units = colRead(ORG_NAME), olds = Array.isArray(units) ? units.filter(function (u) { return isPlain(u) && u.type === ty && same(u.name) && String(u.id) !== keep; }) : [];
  out.units = patch(ORG_NAME, function (u) {
    var ch = false;
    if (u.type === ty && same(u.name)) { if (keep && String(u.id) !== keep) return 'rm'; u.name = to; ch = true; }
    if (keep && String(u.id) === keep) { olds.forEach(function (o) { Object.keys(o).forEach(function (k) { if (k !== 'id' && k !== 'name' && (u[k] == null || u[k] === '' || (Array.isArray(u[k]) && !u[k].length))) { u[k] = o[k]; ch = true; } }); }); if (u.name !== to && same(u.name)) { u.name = to; ch = true; } }
    if (f === 'supervisor' && Array.isArray(u.supervisors) && u.supervisors.some(same)) { u.supervisors = u.supervisors.map(function (x) { return same(x) ? to : x; }); ch = true; }
    if (f === 'zone' && u.zones && splitList(u.zones).some(same)) { u.zones = splitList(u.zones).map(function (x) { return same(x) ? to : x; }); ch = true; }
    if (f === 'hub' && u.type === 'zone' && same(u.hub)) { u.hub = to; ch = true; }                       // v14: الزونات اللي تحت المقر
    if (f === 'governorate' && u.type === 'hub' && same(u.governorate)) { u.governorate = to; ch = true; }  // v14: المقرات اللي في المحافظة
    return ch ? u : null;
  });
  // التارجت الشهري: اسم الجهة نفسها + أي ربط مكتوب فيه الاسم القديم
  out.targets = patch(MT_NAME, function (t) {
    var ch = false;
    if (t.type === ty && same(t.name)) { t.name = to; ch = true; }
    if (f === 'zone' && t.type === 'followup' && same(t.zone)) { t.zone = to; ch = true; }
    var by = MT_LINK_FIELDS.indexOf(t.linkBy) >= 0 ? t.linkBy : MT_LINK_DEFAULT[t.type];
    if (by === f && splitList(t.links).some(same)) { t.links = splitList(t.links).map(function (x) { return same(x) ? to : x; }); ch = true; }
    return ch ? t : null;
  });
  // حسابات الدخول المربوطة بالجهة دي
  var users = readUsers(), nu = 0;
  users.forEach(function (u) {
    if (u.role !== 'viewer' || u.scopeType !== ty || !u.scopeName || u.scopeName === ALL_SCOPE) return;
    var ch = false, names = splitScope(u.scopeName).map(function (n) { if (same(n)) { ch = true; return to; } return n; });
    if (ch) { u.scopeName = names.join(' | '); nu++; }
  });
  if (nu) writeUsers(users);
  out.users = nu;
  return out;
}
// v14: اللي «تحت» الحساب: المتابعة تشوف زوناتها ومشرفينها ومكاتبها، المقر يشوف زوناته ومشرفينه ومكاتبه، وهكذا
var UNDER = { governorate: ['hub', 'areaManager', 'zone', 'office', 'supervisor'], hub: ['zone', 'office', 'supervisor'], areaManager: ['zone', 'office', 'supervisor'],
  followup: ['zone', 'office', 'supervisor'], zone: ['office', 'supervisor'], ops: ['hub'], perf: ['hub'] };
function scopeAllow(me, rows) {
  var allow = {};
  rows.filter(function (t) { return sameScope(me, t); }).forEach(function (t) { (t._ids || []).concat(t._reg || []).forEach(function (id) { allow[id] = 1; }); });
  return allow;
}
function underRows(me, rows, month) {
  var types = UNDER[me.scopeType]; if (!types) return [];
  var allow = scopeAllow(me, rows), D = null, out = [];
  var r2 = function (x) { return Math.round(x * 100) / 100; };
  rows.forEach(function (t) {
    if (types.indexOf(t.type) < 0) return;
    var ids = t._ids || [], reg = t._reg || [];
    var inI = ids.filter(function (id) { return allow[id]; }), inR = reg.filter(function (id) { return allow[id]; });
    if (!inI.length && !inR.length) return;
    var o = {}; Object.keys(t).forEach(function (k) { if (k !== '_ids' && k !== '_reg' && k !== 'match') o[k] = t[k]; });
    if (inI.length < ids.length || inR.length < reg.length) {   // الجهة ماسكة زونات تانية برّه الحساب: بنحسب الجزء اللي تحته بس
      D = D || mtMonthData(month);
      var a = { hours: 0, daily: {}, ridersDaily: {}, m: {} }, rc = 0, days = (t.ach && t.ach.days) || D.dates.length, rsum = 0;
      inI.forEach(function (id) {
        var e = D.hrs[id] || {}, mm = D.met[id] || {};
        Object.keys(mm).forEach(function (k) { a.m[k] = (a.m[k] || 0) + mm[k]; });
        if (!Object.keys(e).length) return; rc++;
        Object.keys(e).forEach(function (dt) { a.hours += e[dt]; a.daily[dt] = (a.daily[dt] || 0) + e[dt]; a.ridersDaily[dt] = (a.ridersDaily[dt] || 0) + 1; });
      });
      Object.keys(a.ridersDaily).forEach(function (dt) { rsum += a.ridersDaily[dt]; });
      var rm = function (x) { var y = {}; Object.keys(x).forEach(function (k) { y[k] = r2(x[k]); }); return y; };
      o.ach = { hours: r2(a.hours), days: days, riders: rc, avgRiders: days ? r2(rsum / days) : 0, avgDaily: days ? r2(a.hours / days) : 0, daily: rm(a.daily), ridersDaily: a.ridersDaily, m: rm(a.m) };
      o.couriers = inR.length; o.partial = true;
    }
    out.push(o);
  });
  return out;
}
function stripIds(rows) { return rows.map(function (r) { var o = {}; Object.keys(r).forEach(function (k) { if (k !== '_ids' && k !== '_reg') o[k] = r[k]; }); return o; }); }

// أداء كل مندوب في الشهر (الحساب المربوط بجهة بيشوف مناديب جهته بس — نفس المناديب اللي اتحسبوا في المحقق بتاعه بالظبط)
async function mtRiders(me, d) {
  var month = String(d.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) month = curMonth();
  await preMonth(month);
  var D = mtMonthData(month), allow = null;
  if (me.role === 'viewer') {
    allow = scopeAllow(me, mtCompute(month).rows);
  }
  var r2 = function (x) { return Math.round(x * 100) / 100; };
  var F = ['planned', 'worked', 'shifts', 'late', 'noShow', 'excused', 'ordersDone', 'deliv', 'delivDone', 'notif', 'accepted', 'cancelled', 'lostH'];
  var out = [];
  Object.keys(D.hrs).forEach(function (id) {
    if (allow && !allow[id]) return;
    var c = D.info[id] || {}, e = D.hrs[id], m = D.met[id] || {};
    var h = 0; Object.keys(e).forEach(function (dt) { h += e[dt]; });
    out.push([id, String(c.name || ''), c.reg ? 1 : 0, String(c.supervisor || ''), String(c.hub || ''), String(c.followUp || ''), String(c.zone || ''),
      String(c.areaManager || ''), String(c.governorate || ''), Object.keys(e).length, r2(h)].concat(F.map(function (k) { return r2(m[k] || 0); })));
  });
  return { month: month, basis: D.basis, dates: D.dates, cols: ['id', 'name', 'reg', 'supervisor', 'hub', 'followUp', 'zone', 'areaManager', 'governorate', 'days', 'hours'].concat(F), rows: out };
}

// الأسماء الموجودة في «إدارة طلبات» وسجل المناديب (عشان المدير يختار منها وهو بيربط التارجت أو المستخدم)
function mtEntities() {
  var sets = {};
  MT_LINK_FIELDS.forEach(function (f) { sets[f] = {}; });
  var add = function (f, v) { v = String(v == null ? '' : v).trim(); if (v && v !== '#N/A') { var k = nkey(v, f); if (k && !sets[f][k]) sets[f][k] = v; } };
  [colRead('couriers') || [], colRead('reportCouriers') || []].forEach(function (list) {
    if (Array.isArray(list)) list.forEach(function (c) { if (c) MT_LINK_FIELDS.forEach(function (f) { add(f, c[f]); }); });
  });
  var tn = {}, addT = function (ty, nm) { nm = String(nm || '').trim(); if (!nm) return; var s = tn[ty] || (tn[ty] = {}); var k = nkey(nm, MT_TYPE_FIELD[ty]); if (!s[k]) s[k] = nm; };
  orgUnits().forEach(function (u) { addT(u.type, u.name); var f = MT_TYPE_FIELD[u.type]; if (f) add(f, u.name); });
  mtAllTargets().forEach(function (t) { addT(t.type, t.name); });
  Object.keys(MT_TYPE_FIELD).forEach(function (ty) { var f = MT_TYPE_FIELD[ty]; Object.keys(sets[f]).forEach(function (k) { addT(ty, sets[f][k]); }); });
  var out = {};
  Object.keys(sets).forEach(function (f) { out[f] = Object.keys(sets[f]).map(function (k) { return sets[f][k]; }).sort(); });
  out.targets = {};
  MT_TYPES.forEach(function (ty) { out.targets[ty] = Object.keys(tn[ty] || {}).map(function (k) { return tn[ty][k]; }).sort(); });
  out.offices = orgUnits().filter(function (u) { return u.type === 'office'; }).map(function (u) { return { name: u.name, hub: u.hub || '', supervisors: splitList(u.supervisors) }; });
  // v19: أسماء إدارة طلبات المسجّلة لكل نوع — التارجت بيتضاف ليهم بس
  out.org = {};
  orgUnits().forEach(function (u) { var l = out.org[u.type] || (out.org[u.type] = []); l.push(String(u.name).trim());
    if (u.type === 'hub' && String(u.manager || '').trim()) (out.org.areaManager || (out.org.areaManager = [])).push(String(u.manager).trim()); });
  out.followups = orgUnits().filter(function (u) { return u.type === 'followup'; }).map(function (u) { return { name: u.name, zones: splitList(u.zones) }; });
  return out;
}


/* =====================================================================================
   v34: الحجوزات + العهدة والمخزن + المحافظ الإلكترونية
   - المجموعات: stockItems (الأصناف) · stockMoves (حركات المخزن والعهدة والمدفوعات) · walletSnap (آخر ملف محافظ) · walletHist (إجماليات كل ملف)
   - المحرر والمدير بيشوفوا كل حاجة ويكتبوا؛ المشاهد (مشرف/مكتب/مقر/...) بيشوف مناديب جهته بس (قراية بس)
   ===================================================================================== */
// v37: الحقول اللي الصفحات محتاجاها بس، وبتتبعت جدول (أعمدة + صفوف) مش كائنات — الرد بقى أصغر بكتير وأسرع على الموبايل
var OPS_C_FIELDS = ['id', 'name', 'supervisor', 'office', 'hub', 'zone', 'areaManager', 'status', 'vehicle', 'lastWorkDate', 'contractDate'];
function opsScopeFn(me) {
  if (me.role !== 'viewer' || MT_ALL_TYPES[me.scopeType]) return null;
  var f = MT_TYPE_FIELD[me.scopeType];
  if (!f) return function () { return false; };
  if (me.scopeName === ALL_SCOPE) return function (c) { return String(c[f] || '').trim() !== ''; };
  var names = splitScope(me.scopeName), keys = {}, sks = {};
  names.forEach(function (n) { keys[nkey(n, f)] = 1; var k = skel(n); if (k) sks[k] = 1; });
  return function (c) { var v = String(c[f] || '').trim(); if (!v) return false; if (keys[nkey(v, f)]) return true; var k = skel(v); return !!(k && sks[k]); };
}
// مفتاح الوحدة (مشرف أو مكتب) زي ما بيتخزن في الحركات: «s:اسم» أو «o:اسم»
function opsUnitKey(t, n) { return (t === 'office' ? 'o:' : 's:') + nkey(n, t === 'office' ? 'office' : 'supervisor'); }
function opsCourierUnit(c) { return String(c.supervisor || '').trim() ? opsUnitKey('supervisor', c.supervisor) : String(c.office || '').trim() ? opsUnitKey('office', c.office) : ''; }
// رصيد المخزن لكل صنف من كل الحركات (المشاهد بيشوف إجماليات المخزن من غير تفاصيل الجهات التانية)
// v36: المخزن بيتحسب بالحالة (جديد / مستعمل / تالف) — المفتاح «صنف|مقاس» للجديد و«صنف|مقاس|u» للمستعمل و«|d» للتالف
var OPS_COND = { u: 1, d: 1 };
function opsWK(m) { return m.item + (OPS_COND[m.cond] ? '|' + m.cond : ''); }
function opsWarehouse(moves) {
  var w = {};
  var g = function (k) { return w[k] || (w[k] = { in: 0, out: 0, back: 0, co: 0, sup: 0, cour: 0 }); };
  moves.forEach(function (m) {
    if (!m || !m.item) return;
    // حركة المخزن (وارد/صرف/مرتجع) بالحالة، واللي مع المشرفين والمناديب بالصنف بس (القطعة اللي معاهم مالهاش حالة لحد ما ترجع)
    var q = Number(m.qty) || 0, x = g(opsWK(m)), y = g(m.item);
    if (m.type === 'in') x.in += q;
    else if (m.type === 'issueSup') { x.out += q; y.sup += q; }
    else if (m.type === 'issueCourier') { if (m.src === 'wh') x.out += q; else y.sup -= q; y.cour += q; }
    else if (m.type === 'retStore') { x.back += q; if (m.from === 'sup') y.sup -= q; else y.cour -= q; }
    else if (m.type === 'retSup') { y.cour -= q; y.sup += q; }
    else if (m.type === 'retCompany') x.co += q;
  });
  return w;
}
async function opsData(me, d) {
  var parts = {}; (Array.isArray(d.parts) ? d.parts : String(d.parts || '').split(',')).forEach(function (p) { parts[String(p).trim()] = 1; });
  var fn = opsScopeFn(me), all = colRead('couriers') || [];
  if (!Array.isArray(all)) all = [];
  var mine = fn ? all.filter(function (c) { return c && fn(c); }) : all.filter(function (c) { return c && c.id != null; });
  var ids = {}, units = {};
  mine.forEach(function (c) { ids[String(c.id).trim()] = 1; var u = opsCourierUnit(c); if (u) units[u] = 1; });
  if (fn && (me.scopeType === 'supervisor' || me.scopeType === 'office') && me.scopeName !== ALL_SCOPE) splitScope(me.scopeName).forEach(function (n) { units[opsUnitKey(me.scopeType, n)] = 1; });
  var sec = String(d.sec || '');
  var out = { viewer: !!fn, editor: me.role === 'custom' ? permCan(me, sec, 'e') : me.role !== 'viewer', scope: fn ? { type: me.scopeType, name: me.scopeName } : null, ver: SERVER_VER };
  if (me.role === 'custom') {   // v37: كل جزء بيتبعت بس لو القسم بتاعه مسموح
    if (parts.custody && !permCan(me, 'custody', 'v')) fail('مش مسموحلك بالعهدة والمخزن');
    if (parts.wallets && !permCan(me, 'wallets', 'v')) fail('مش مسموحلك بالمحافظ');
    if (parts.rows && !permCan(me, 'bookings', 'v')) fail('مش مسموحلك بالحجوزات');
    out.perms = permsOf(me);
  }

  var org = orgUnits();
  out.hubs = org.filter(function (u) { return u.type === 'hub'; }).map(function (u) { return { name: u.name, manager: u.manager || '', governorate: u.governorate || '' }; });
  out.units = org.filter(function (u) { return (u.type === 'supervisor' || u.type === 'office') && (!fn || units[opsUnitKey(u.type, u.name)]); })
    .map(function (u) { return { type: u.type, name: u.name, hub: u.hub || '', manager: u.manager || '', zones: splitList(u.zones) }; });
  out.dates = ((MEM.ridx && MEM.ridx.val.dates) || []).map(function (x) { return x.date; });
  if (parts.last) {   // آخر يوم شغل لكل مندوب من السحبة (ساعات فعلية أو أوردرات)
    var lr = await S.db`select id, max(date)::text as d from apache.report where worked > 0 or orders_done > 0 group by id`;
    out.last = {}; lr.forEach(function (r) { if (!fn || ids[String(r.id)]) out.last[String(r.id)] = r.d; });
  }
  if (parts.custody) {
    var moves = colRead('stockMoves'); if (!Array.isArray(moves)) moves = [];
    out.items = colRead('stockItems') || null;
    out.wh = opsWarehouse(moves);
    out.moves = fn ? moves.filter(function (m) { return m && ((m.cid && ids[String(m.cid)]) || (m.unit && units[m.unit])); }) : moves;
  }
  if (parts.wallets) {
    var snap = await readCollectionAsync('walletSnap');
    if (snap && Array.isArray(snap.rows) && fn) snap.rows = snap.rows.filter(function (r) { return ids[String(r[0])]; });
    out.wallet = snap || null;
    var hist = colRead('walletHist'); if (!Array.isArray(hist)) hist = [];
    out.walletHist = fn ? [] : hist;
  }
  if (parts.rows) {
    var rr = await reportRows({ from: d.from, to: d.to || d.from });
    if (fn) rr.rows = rr.rows.filter(function (r) { return ids[String(r[1])]; });
    out.rows = rr.rows; out.cols = rr.cols;
  }
  // v37: المناديب المقالين (أغلب السجل) بيتبعتوا بس لو ليهم عهدة / محفظة / صفوف في الفترة — الرد أصغر 4 مرات تقريباً
  var need = {};
  (out.moves || []).forEach(function (m) { if (m && m.cid) need[String(m.cid)] = 1; });
  ((out.wallet && out.wallet.rows) || []).forEach(function (r) { need[String(r[0])] = 1; });
  (out.rows || []).forEach(function (r) { need[String(r[1])] = 1; });
  var gone = /اقال|إقال|مفصول|terminat|fired|left/i, dict = [], di = {};
  var D = function (v) { v = v == null ? '' : String(v); if (v === '') return ''; if (!(v in di)) { di[v] = dict.length; dict.push(v); } return di[v]; };
  var DICT_F = { supervisor: 1, office: 1, hub: 1, zone: 1, areaManager: 1, status: 1, vehicle: 1 };
  out.ccols = OPS_C_FIELDS; out.cdict = dict;
  out.crows = mine.filter(function (c) { return !gone.test(String(c.status || '')) || need[String(c.id).trim()]; })
    .map(function (c) { return OPS_C_FIELDS.map(function (k) { return k === 'id' ? String(c.id).trim() : DICT_F[k] ? D(c[k]) : (c[k] == null ? '' : String(c[k])); }); });
  out.cdictF = Object.keys(DICT_F);
  return out;
}

/* ---------- v35: تسجيل حركات العهدة على السيرفر (ذرّي) ----------
   كل الكتابة بتتعمل جوه transaction مقفولة، فلو اتنين سجّلوا في نفس اللحظة محدش بيمسح حركة التاني.
   والسيرفر نفسه بيتأكد إن مفيش مكان (المخزن / مشرف / مندوب) رصيده يبقى بالسالب بسبب الحركة. */
var OPS_TYPES = { in: 1, issueSup: 1, issueCourier: 1, retStore: 1, retSup: 1, retCompany: 1, pay: 1, refund: 1, openRecv: 1, openRet: 1 };
var OPS_ITEM_RE = /^[A-Za-z0-9_-]{1,40}\|[A-Za-z0-9_-]{0,10}$/;
function opsR2(v) { return Math.round(Number(v) * 100) / 100; }
function opsTodayCairo() { return new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10); }
// أرصدة القطع في كل مكان: w|صنف (المخزن) · s|وحدة|صنف (مشرف) · c|مندوب|صنف (مندوب)
function opsBalances(moves) {
  var b = {}; var a = function (k, q) { b[k] = (b[k] || 0) + q; };
  moves.forEach(function (m) {
    if (!m || !m.item) return;
    var q = Number(m.qty) || 0, it = m.item, wk = 'w|' + opsWK(m);
    if (m.type === 'in') a(wk, q);
    else if (m.type === 'issueSup') { a(wk, -q); a('s|' + m.unit + '|' + it, q); }
    else if (m.type === 'issueCourier') { if (m.src === 'wh') a(wk, -q); else if (m.unit) a('s|' + m.unit + '|' + it, -q); a('c|' + m.cid + '|' + it, q); }
    else if (m.type === 'retStore') { a(wk, q); if (m.from === 'sup') a('s|' + m.unit + '|' + it, -q); else a('c|' + m.cid + '|' + it, -q); }
    else if (m.type === 'retSup') { a('c|' + m.cid + '|' + it, -q); if (m.unit) a('s|' + m.unit + '|' + it, q); }
    else if (m.type === 'retCompany') a(wk, -q);
  });
  return b;
}
// v37: أسعار طلبات الثابتة (على المندوب) — بتتعدل من «الأصناف والأسعار»، ولو الصنف ملوش سعر بيتاخد ده
var OPS_DEF_PRICE = { bagBike: 700, bagBicycle: 600, tshirt: 100, jacket: 590, helmet: 2500 };
function opsPriceMap() {
  var out = {}; Object.keys(OPS_DEF_PRICE).forEach(function (k) { out[k] = OPS_DEF_PRICE[k]; });
  var its = colRead('stockItems'); (Array.isArray(its) ? its : []).forEach(function (i) { if (i && i.id && Number(i.price) > 0) out[i.id] = opsR2(i.price); });
  return out;
}
function opsCleanMove(m, cmap, me, at, prices) {
  if (!m || typeof m !== 'object' || !OPS_TYPES[m.type]) fail('نوع حركة غير معروف');
  var o = { id: String(m.id || '').slice(0, 40), type: m.type, d: String(m.d || ''), at: at, by: me.fullName || me.username, g: String(m.g || '').slice(0, 40) };
  if (!realDate(o.d)) fail('تاريخ الحركة غلط');
  if (o.d > opsTodayCairo()) fail('مينفعش تسجل حركة بتاريخ لسه مجاش (' + o.d + ')');
  if (m.note) o.note = String(m.note).slice(0, 300);
  if (m.op) o.op = 1;
  var money = m.type === 'pay' || m.type === 'refund' || m.type === 'openRecv' || m.type === 'openRet';
  if (money) {
    var a = opsR2(m.amount);
    if (!isFinite(a) || a <= 0 || a > 10000000) fail('المبلغ لازم يبقى رقم أكبر من صفر');
    o.amount = a;
  } else {
    var item = String(m.item || '');
    if (!OPS_ITEM_RE.test(item)) fail('الصنف غلط');
    var q = Number(m.qty);
    if (!isFinite(q) || q < 1 || q > 100000 || Math.floor(q) !== q) fail('الكمية لازم تبقى رقم صحيح أكبر من صفر');
    o.item = item; o.qty = q;
    if (OPS_COND[m.cond]) o.cond = m.cond;   // من غير حالة = جديد
    if (m.price != null && m.price !== '') { var p = opsR2(m.price); if (!isFinite(p) || p < 0 || p > 1000000) fail('السعر غلط'); o.price = p; }
  }
  var needC = m.type === 'issueCourier' || m.type === 'retSup' || m.type === 'pay' || m.type === 'refund' || m.type === 'openRecv' || m.type === 'openRet' || (m.type === 'retStore' && m.from !== 'sup');
  if (needC) {
    var cid = String(m.cid == null ? '' : m.cid).trim();
    if (!/^[\w.-]{1,40}$/.test(cid)) fail('كود المندوب غلط');
    if (!m.op && !cmap[cid]) fail('المندوب ' + cid + ' مش متسجل في إدارة طلبات');
    o.cid = cid;
  }
  if (m.type === 'issueCourier') {   // السعر تلقائي من قايمة الأسعار يوم الحركة
    o.src = m.src === 'wh' ? 'wh' : 'sup';
    if (!(o.price > 0)) o.price = (prices && prices[o.item.split('|')[0]]) || 0;
    if (!(o.price > 0)) fail('الصنف ده ملوش سعر — حط سعره مرة واحدة في «الأصناف والأسعار»');
  }
  if (m.type === 'retStore') o.from = m.from === 'sup' ? 'sup' : 'c';
  if (m.co) o.co = String(m.co).slice(0, 80);
  // الوحدة (المشرف/المكتب): للمندوب بتتحسب من إدارة طلبات على السيرفر، مش من الصفحة
  if (o.cid && cmap[o.cid]) { o.unit = opsCourierUnit(cmap[o.cid]); var c = cmap[o.cid]; o.unitName = String(c.supervisor || '').trim() ? String(c.supervisor).trim() : String(c.office || '').trim() ? 'مكتب : ' + String(c.office).trim() : ''; }
  else if (m.unit) { o.unit = String(m.unit).slice(0, 120); o.unitName = String(m.unitName || '').slice(0, 120); }
  if ((m.type === 'issueSup' || (m.type === 'retStore' && o.from === 'sup')) && !/^[so]:./.test(o.unit || '')) fail('اختار المشرف أو المكتب');
  if (o.type === 'issueCourier' && o.src === 'sup' && !o.unit) fail('المندوب ده مش تحت مشرف أو مكتب — سلّمه من المخزن مباشرة');
  if (o.type === 'retSup' && !o.unit) fail('المندوب ده مش تحت مشرف');
  if (!o.unit) delete o.unit; if (!o.unitName) delete o.unitName; if (!o.g) delete o.g;
  return o;
}
async function opsMoves(me, d) {
  var cur = colRead('stockMoves'); if (!Array.isArray(cur)) cur = [];
  var all = colRead('couriers') || [], cmap = {};
  (Array.isArray(all) ? all : []).forEach(function (c) { if (c && c.id != null) cmap[String(c.id).trim()] = c; });
  var at = new Date().toISOString(), ids = {};
  cur.forEach(function (m) { if (m && m.id) ids[m.id] = 1; });
  var del = {}; (Array.isArray(d.del) ? d.del : []).forEach(function (x) { del[String(x)] = 1; });
  var add = (Array.isArray(d.add) ? d.add : []);
  if (add.length > 5000) fail('حركات كتير قوي في مرة واحدة');
  var prices = opsPriceMap();
  var clean = add.map(function (m) {
    var o = opsCleanMove(m, cmap, me, at, prices);
    if (!o.id || ids[o.id]) o.id = 'm' + randomUUID().replace(/-/g, '').slice(0, 14);
    ids[o.id] = 1; return o;
  });
  var keep = cur.filter(function (m) { return m && !del[m.id] && !(d.replaceOp && m.op); });
  if (Object.keys(del).length && keep.length + Object.keys(del).length !== cur.length && !d.replaceOp) fail('الحركة اللي عايز تمسحها مش موجودة (يمكن حد مسحها) — اعمل تحديث');
  var next = keep.concat(clean);
  // مفيش مكان رصيده ينزل تحت الصفر بسبب التعديل ده
  var b0 = opsBalances(cur), b1 = opsBalances(next), bad = [];
  Object.keys(b1).forEach(function (k) { if (b1[k] < -1e-9 && b1[k] < (b0[k] || 0) - 1e-9) bad.push(k); });
  if (bad.length) {
    var its = colRead('stockItems'), nm = { bagBicycle: 'بوتش عجل', bagBike: 'بوتش مكن', tshirt: 'تيشيرت', jacket: 'جاكيت', helmet: 'خوذة' }, un = {};
    (Array.isArray(its) ? its : []).forEach(function (i) { if (i && i.id) nm[i.id] = i.name; });
    cur.concat(clean).forEach(function (m) { if (m && m.unit && m.unitName) un[m.unit] = m.unitName; });
    var il = function (c, z) { return (nm[c] || c) + (z ? ' ' + z : ''); };
    var cl = { u: ' (مستعمل)', d: ' (تالف)' };
    var lbl = function (k) { var p = k.split('|'); return p[0] === 'w' ? 'المخزن: ' + il(p[1], p[2]) + (cl[p[3]] || '') : p[0] === 's' ? 'مع ' + (un[p[1]] || p[1].slice(2)) + ': ' + il(p[2], p[3]) : 'مع المندوب ' + p[1] + ': ' + il(p[2], p[3]); };
    fail('مينفعش: الرصيد هيبقى بالسالب — ' + bad.slice(0, 5).map(function (k) { return lbl(k) + ' (المتاح ' + (b0[k] || 0) + ')'; }).join('، '));
  }
  writeCollection('stockMoves', next.length ? next : null);
  return { success: true, added: clean.length, removed: cur.length - keep.length, ver: bump('stockMoves') };
}
function opsItems(d) {
  var list = Array.isArray(d.items) ? d.items : null; if (!list || !list.length) fail('مفيش أصناف');
  var seen = {}, out = list.map(function (it) {
    var id = String(it.id || ''); if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || seen[id]) fail('كود صنف غلط أو مكرر'); seen[id] = 1;
    var name = String(it.name || '').trim().slice(0, 60); if (!name) fail('في صنف من غير اسم');
    var sizes = (Array.isArray(it.sizes) ? it.sizes : []).map(function (s) { return String(s).trim().toUpperCase(); }).filter(Boolean);
    sizes.forEach(function (s) { if (!/^[A-Za-z0-9_-]{1,10}$/.test(s)) fail('المقاس «' + s + '» غلط — استخدم حروف إنجليزي وأرقام بس (زي XL أو 2XL)'); });
    if (sizes.length !== Object.keys(sizes.reduce(function (a, s) { a[s] = 1; return a; }, {})).length) fail('مقاس مكرر في «' + name + '»');
    var price = opsR2(it.price || 0); if (!isFinite(price) || price < 0) fail('سعر «' + name + '» غلط');
    return { id: id, name: name, sizes: sizes, price: price };
  });
  var moves = colRead('stockMoves'); if (!Array.isArray(moves)) moves = [];
  var used = {}; moves.forEach(function (m) { if (m && m.item) used[String(m.item).split('|')[0]] = 1; });
  var gone = Object.keys(used).filter(function (k) { return !seen[k]; });
  if (gone.length) fail('مينفعش تمسح صنف ليه حركات (' + gone.join('، ') + ')');
  writeCollection('stockItems', out);
  return { success: true, ver: bump('stockItems') };
}
// ملف المحافظ: آخر ملف + إجماليات كل ملف — في خطوة واحدة
async function opsWallet(me, d) {
  var date = String(d.date || ''), rows = d.rows;
  if (!realDate(date)) fail('تاريخ ملف المحافظ غلط');
  if (date > opsTodayCairo()) fail('تاريخ ملف المحافظ لسه مجاش (' + date + ')');
  if (!Array.isArray(rows) || !rows.length || rows.length > 20000) fail('صفوف الملف غلط');
  var seen = {}, clean = [];
  rows.forEach(function (r) {
    if (!Array.isArray(r)) fail('صف غلط في الملف');
    var id = String(r[0] == null ? '' : r[0]).trim(); if (!/^\d{1,20}$/.test(id)) fail('كود غلط في الملف: ' + id);
    if (seen[id]) fail('المندوب ' + id + ' مكرر في الملف'); seen[id] = 1;
    var v = [1, 2, 3, 4].map(function (i) { var x = opsR2(r[i] || 0); if (!isFinite(x) || Math.abs(x) > 10000000) fail('رقم غلط في صف ' + id); return x; });
    clean.push([id].concat(v));
  });
  var snap = await readCollectionAsync('walletSnap');
  var owe = 0, cred = 0; clean.forEach(function (r) { if (r[1] > 0) owe += r[1]; else cred += r[1]; });
  var hist = colRead('walletHist'); if (!Array.isArray(hist)) hist = [];
  hist = hist.filter(function (h) { return h && h.date !== date; }).concat([{ id: date, date: date, n: clean.length, owe: opsR2(owe), cred: opsR2(cred) }])
    .sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); }).slice(-90);
  writeCollection('walletHist', hist); bump('walletHist');
  // الملف الأقدم من الموجود بيتسجل في المقارنة بس، ومش بيحل مكان الأحدث
  var older = snap && snap.date && date < snap.date && !d.force;
  if (!older) { writeCollection('walletSnap', { date: date, at: new Date().toISOString(), by: me.fullName || me.username, file: String(d.file || '').slice(0, 120), cols: ['id', 'bal', 'cod', 'pap', 'act'], rows: clean }); bump('walletSnap'); }
  return { success: true, n: clean.length, owe: opsR2(owe), cred: opsR2(cred), older: !!older };
}

/* =====================================================================================
   v29: الشات الداخلي — موديول مشترك لكل أنظمة الشركة (الأرضية دلوقتي، وبعدين التسويق والموارد البشرية والمخازن والمصروفات)
   - جداوله في schema لوحدها اسمها chat (مش مربوطة بجداول الأرضية) — والحسابات نفسها هي apache.users (دخول واحد لكل الأنظمة)
   - الرسائل متخزنة متشفّرة (AES-256-GCM) — محدش بيقرا المحتوى غير من جوه حساب صاحبه
   - الرسايل والصور والصوت بتتمسح لوحدها بعد 30 يوم
   - التوصيل اللحظي: Supabase Realtime (قناة سرية لكل حساب) — الإشعارات والتطبيق مقفول: Web Push (الموقع/الكمبيوتر) + خدمة الأندرويد
   - أي نظام جديد يقدر يبعت تنبيه لأي حساب بـ chatNotify(ids, text, opts)
   ===================================================================================== */
var CHAT_SQL = `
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
`;
var CHAT_DAYS = 30, CHAT_MAX_TXT = 4000, CHAT_MAX_FILE = 15 * 1024 * 1024, CHAT_BUCKET = 'apache-chat';
var CH = { key: null, vapid: null, jwt: {}, dir: null, dirSig: '', org: { ver: '#', units: [] }, cleanAt: 0, seen: {}, bucket: false };
var TE = function (s) { return new TextEncoder().encode(s); };
function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64u(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return new Uint8Array(Buffer.from(s, 'base64')); }
function cat() { var n = 0, i, a = Array.prototype.map.call(arguments, function (x) { return x instanceof Uint8Array ? x : new Uint8Array(x); }); for (i = 0; i < a.length; i++) n += a[i].length; var o = new Uint8Array(n), p = 0; for (i = 0; i < a.length; i++) { o.set(a[i], p); p += a[i].length; } return o; }
function env(n) { try { return (typeof Deno !== 'undefined' && Deno.env.get(n)) || ''; } catch (e) { return ''; } }
function firstKey(n) {
  var v = env(n); if (!v) return '';
  try { var o = JSON.parse(v); if (typeof o === 'string') return o; if (Array.isArray(o)) return o[0] || ''; return o['default'] || Object.keys(o).map(function (k) { return o[k]; })[0] || ''; } catch (e) { return v; }
}
function chKeys() {
  var url = (env('SUPABASE_URL') || '').replace(/\/+$/, '');
  return { url: url, anon: env('APACHE_ANON_KEY') || env('SUPABASE_ANON_KEY') || firstKey('SUPABASE_PUBLISHABLE_KEYS'),
    svc: env('APACHE_SERVICE_KEY') || env('SUPABASE_SERVICE_ROLE_KEY') || firstKey('SUPABASE_SECRET_KEYS') };
}
function svcHeaders(k, json) {
  var h = { apikey: k.svc };
  if (/^eyJ/.test(k.svc)) h.Authorization = 'Bearer ' + k.svc;
  if (json) h['Content-Type'] = 'application/json';
  return h;
}
// شغل في الخلفية بعد ما الرد يرجع (أسرع للمستخدم)
function later(p) {
  p = Promise.resolve(p).catch(function (e) { console.error('chat bg', e); });
  try { if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) { EdgeRuntime.waitUntil(p); return Promise.resolve(); } } catch (e) {}
  return p;
}
async function metaOnce(k, make) {
  var r = await sql`select value from apache.meta where key = ${k}`;
  if (r.length) return r[0].value;
  var v = await make();
  await sql`insert into apache.meta (key, value) values (${k}, ${v}) on conflict (key) do nothing`;
  r = await sql`select value from apache.meta where key = ${k}`;
  return r[0].value;
}
/* ---------- التشفير ---------- */
async function chKey() {
  if (CH.key) return CH.key;
  var e = env('APACHE_CHAT_KEY');
  if (e) CH.key = createHash('sha256').update(e).digest();
  else CH.key = Buffer.from(await metaOnce('CHAT_KEY', function () { return randomBytes(32).toString('base64'); }), 'base64');
  return CH.key;
}
function chEnc(plain) {
  plain = String(plain == null ? '' : plain);
  if (!plain) return '';
  var iv = randomBytes(12), c = createCipheriv('aes-256-gcm', CH.key, iv);
  var ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'c1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + ct.toString('base64');
}
function chDec(s) {
  s = String(s || ''); if (!s) return '';
  var p = s.split(':'); if (p[0] !== 'c1' || p.length !== 4) return '';
  try { var d = createDecipheriv('aes-256-gcm', CH.key, Buffer.from(p[1], 'base64')); d.setAuthTag(Buffer.from(p[2], 'base64'));
    return Buffer.concat([d.update(Buffer.from(p[3], 'base64')), d.final()]).toString('utf8'); } catch (e) { return ''; }
}
function chTopic(u) { return 'ap' + createHash('sha256').update(Buffer.concat([CH.key, Buffer.from('|rt|' + u.id + '|' + (u.ph || ''))])).digest('hex').slice(0, 40); }
function chPresTopic() { return 'pr' + createHash('sha256').update(Buffer.concat([CH.key, Buffer.from('|presence')])).digest('hex').slice(0, 32); }

/* ---------- الحسابات والهيكلة: مين تحت مين ---------- */
var CH_RANK = { governorate: 1, ops: 1, perf: 1, hub: 2, areaManager: 2, followup: 3, zone: 4, office: 5, supervisor: 5 };
var CH_UNDER = { governorate: ['hub', 'areaManager', 'zone', 'office', 'supervisor'], hub: ['zone', 'office', 'supervisor'], areaManager: ['zone', 'office', 'supervisor'],
  followup: ['zone', 'office', 'supervisor'], zone: ['office', 'supervisor'], ops: ['hub', 'areaManager'], perf: ['hub', 'areaManager'] };
var CH_LBL = { governorate: 'محافظة', hub: 'مقر', areaManager: 'مدير مقر', followup: 'متابعة', zone: 'زون', office: 'مكتب', supervisor: 'مشرف', ops: 'مسؤول تشغيل', perf: 'مسؤول أداء' };
var CH_FLAGS = ['on', 'grp', 'ann', 'media', 'all'];
async function chUsers() {
  var rows = await sql`select u.id, u.username, u.full_name, u.role, u.scope_type, u.scope_name, u.pass_hash, coalesce(p.flags, '{}') as flags
    from apache.users u left join chat.perm p on p.user_id = u.id order by u.id`;
  return rows.map(function (r) {
    var role = ROLES.indexOf(r.role) >= 0 ? r.role : 'viewer', f = {};
    try { f = JSON.parse(r.flags) || {}; } catch (e) {}
    var sc = role === 'viewer' || role === 'recruit';
    return { id: Number(r.id), username: r.username, name: r.full_name || r.username, role: role, st: sc ? (r.scope_type || '') : '',
      sn: sc ? (r.scope_name || '') : '', ph: r.pass_hash, flags: f };
  });
}
// الصلاحيات: الافتراضي حسب الدور، والمدير يقدر يغيّرها لكل حساب من لوحة الشات
function chPerm(u) {
  var adm = u.role === 'admin', ed = u.role === 'user', f = u.flags || {};
  var d = { on: true, grp: true, ann: true, media: true, all: adm || ed };
  if (adm) return { on: true, grp: true, ann: true, media: true, all: true };
  CH_FLAGS.forEach(function (k) { if (typeof f[k] === 'boolean') d[k] = f[k]; });
  return d;
}
async function chOrg() {
  var r = await sql`select ver, case when ver = ${CH.org.ver} then null else value::text end as v from apache.kv where name = ${ORG_NAME}`;
  if (!r.length) { CH.org = { ver: '', units: [] }; return CH.org; }
  if (r[0].v != null) {
    var u = []; try { u = JSON.parse(r[0].v); } catch (e) {}
    CH.org = { ver: r[0].ver, units: Array.isArray(u) ? u.filter(function (x) { return x && x.type && String(x.name || '').trim(); }) : [] };
  }
  return CH.org;
}
function chNm(a, b, f) { if (!String(a || '').trim() || !String(b || '').trim()) return false; var sa = skel(a); return nkey(a, f) === nkey(b, f) || (sa && sa === skel(b)); }
function chFoot(u, units) {
  if (u.role !== 'viewer') return { all: true, z: {} };
  var t = u.st, all = u.sn === ALL_SCOPE, names = all ? [] : splitScope(u.sn), z = {};
  if (t === 'ops' || t === 'perf') return { all: true, z: z };
  var hit = function (n, f) { return all ? !!String(n || '').trim() : names.some(function (x) { return chNm(x, n, f); }); };
  var zones = units.filter(function (x) { return x.type === 'zone'; }), hubs = units.filter(function (x) { return x.type === 'hub'; });
  var addHub = function (h) { var hk = nkey(h.name, 'hub'); zones.forEach(function (zz) { if (nkey(zz.hub, 'hub') === hk) z[nkey(zz.name, 'zone')] = 1; }); };
  if (t === 'zone') zones.forEach(function (zz) { if (hit(zz.name, 'zone')) z[nkey(zz.name, 'zone')] = 1; });
  else if (t === 'hub') hubs.forEach(function (h) { if (hit(h.name, 'hub')) addHub(h); });
  else if (t === 'areaManager') hubs.forEach(function (h) { if (hit(h.manager, 'areaManager')) addHub(h); });
  else if (t === 'governorate') hubs.forEach(function (h) { if (hit(h.governorate, 'governorate')) addHub(h); });
  else if (t === 'followup' || t === 'office' || t === 'supervisor') units.forEach(function (x) {
    if (x.type === t && hit(x.name, MT_TYPE_FIELD[t] || t)) splitList(x.zones).forEach(function (zn) { z[nkey(zn, 'zone')] = 1; });
  });
  return { all: false, z: z };
}
function chMeets(a, b) {
  if (a.all) return b.all || Object.keys(b.z).length > 0;
  if (b.all) return Object.keys(a.z).length > 0;
  for (var k in a.z) if (b.z[k]) return true;
  return false;
}
function chSub(u) {
  if (u.role === 'admin') return 'مدير النظام';
  if (u.role === 'user') return 'الإدارة';
  if (u.role === 'custom') return 'الإدارة — صلاحيات مخصصة';
  if (u.role === 'recruit') return 'الاستقطاب — ' + (RC_SUB_LBL[u.st] || '') + (u.sn ? ' — ' + u.sn : '');
  var n = u.sn === ALL_SCOPE ? 'الكل' : splitScope(u.sn).join('، ');
  return (CH_LBL[u.st] || 'حساب') + (n ? ' — ' + n : '');
}
// دليل الحسابات: لكل حساب = اللي تحته + المسؤولين المباشرين عنه + الإدارة (بيتحسب مرة ويتخزن لحد ما الحسابات أو الهيكلة تتغير)
function chDir(users, org) {
  var sig = org.ver + '|' + users.map(function (u) { return [u.id, u.role, u.st, u.sn, u.name, JSON.stringify(u.flags)].join('~'); }).join('#');
  if (CH.dir && CH.dirSig === sig) return CH.dir;
  var by = {}, F = {}, under = {}, above = {};
  users.forEach(function (u) { by[u.id] = u; F[u.id] = chFoot(u, org.units); under[u.id] = []; above[u.id] = []; });
  users.forEach(function (a) {
    if (a.role !== 'viewer' || !CH_UNDER[a.st]) return;
    users.forEach(function (b) {
      if (b.id === a.id || b.role !== 'viewer' || CH_UNDER[a.st].indexOf(b.st) < 0) return;
      if (chMeets(F[a.id], F[b.id])) { under[a.id].push(b.id); above[b.id].push(a.id); }
    });
  });
  var contacts = {}, sup = {};
  users.forEach(function (u) {
    var P = chPerm(u), s = {};
    if (u.role === 'recruit' && !P.all) users.forEach(function (x) { if (x.id !== u.id && (x.role === 'admin' || x.role === 'recruit')) s[x.id] = 1; });   // v38: فريق الاستقطاب + المدير
    else if (u.role !== 'viewer' || P.all) users.forEach(function (x) { if (x.id !== u.id) s[x.id] = 1; });
    else {
      users.forEach(function (x) { if (x.role === 'admin' && x.id !== u.id) s[x.id] = 1; });
      var ab = above[u.id], best = 0;
      ab.forEach(function (id) { best = Math.max(best, CH_RANK[by[id].st] || 0); });
      sup[u.id] = ab.filter(function (id) { return (CH_RANK[by[id].st] || 0) === best; });
      sup[u.id].forEach(function (id) { s[id] = 1; });
      under[u.id].forEach(function (id) { s[id] = 1; });
    }
    contacts[u.id] = s;
  });
  CH.dir = { by: by, under: under, sup: sup, contacts: contacts };
  CH.dirSig = sig;
  return CH.dir;
}
function chCan(D, a, b) { return !!((D.contacts[a] && D.contacts[a][b]) || (D.contacts[b] && D.contacts[b][a])); }
function chUnderAll(D, me) {   // جمهور الإعلانات: كل اللي تحت الحساب (المدير والإدارة = الكل)
  var u = D.by[me.id];
  if (!u) return [];
  if (u.role === 'recruit') return u.st === 'rcMgr' ? Object.keys(D.by).map(Number).filter(function (id) { return id !== u.id && D.by[id].role === 'recruit'; }) : [];   // v38: مسؤول التسويق بيعلن لفريقه
  if (u.role !== 'viewer') return Object.keys(D.by).map(Number).filter(function (id) { return id !== u.id; });
  return D.under[u.id].slice();
}
/* ---------- الدخول ---------- */
async function chAuth(token) {
  if (!token) fail(NOT_LOGGED);
  var r = await sql`select u.id, u.username, u.full_name, u.role, u.pass_hash from apache.sessions s join apache.users u on u.id = s.user_id
    where s.token_hash = ${sha(token)} and s.expires_at > now()`;
  if (!r.length) fail(NOT_LOGGED);
  return { id: Number(r[0].id), username: r[0].username, name: r[0].full_name || r[0].username, role: r[0].role, ph: r[0].pass_hash };
}
function chSeen(id, dev) {
  var now = Date.now();
  if (CH.seen[id] && now - CH.seen[id] < 45000) return;
  CH.seen[id] = now;
  later(sql`insert into chat.seen (user_id, at, dev) values (${id}, now(), ${String(dev || '').slice(0, 20)}) on conflict (user_id) do update set at = now(), dev = case when excluded.dev = '' then chat.seen.dev else excluded.dev end`);
}
/* ---------- المسح بعد 30 يوم ---------- */
async function chClean(force) {
  if (!force && Date.now() - CH.cleanAt < 3600 * 1000) return;
  CH.cleanAt = Date.now();
  var old = await sql`delete from chat.msg where created_at < now() - make_interval(days => ${CHAT_DAYS}) returning file`;
  var files = old.map(function (r) { return r.file; }).filter(Boolean).map(function (f) { try { return JSON.parse(f).p; } catch (e) { return ''; } }).filter(Boolean);
  if (files.length) await chStorage('DELETE', '/object/' + CHAT_BUCKET, { prefixes: files }).catch(function () {});
  await sql`delete from chat.conv c where c.kind = 'group' and not exists (select 1 from chat.member m where m.conv_id = c.id)`;
  await sql`delete from chat.log where at < now() - interval '180 days'`;
  await sql`delete from chat.push where user_id not in (select id from apache.users)`;
  return { msgs: old.length, files: files.length };
}
/* ---------- التخزين (صور وصوت وملفات) — باكت خاص، بروابط مؤقتة بس ---------- */
async function chStorage(method, path, body) {
  var k = chKeys();
  if (!k.url || !k.svc) fail('الملفات محتاجة مفتاح السيرفر (SUPABASE_SERVICE_ROLE_KEY)');
  var r = await fetch(k.url + '/storage/v1' + path, { method: method, headers: svcHeaders(k, true), body: body ? JSON.stringify(body) : undefined });
  var t = await r.text(), j = null;
  try { j = JSON.parse(t); } catch (e) {}
  if (!r.ok) { var e2 = new Error('storage ' + r.status + ': ' + t.slice(0, 200)); e2.status = r.status; e2.body = j; throw e2; }
  return j;
}
async function chBucket() {
  if (CH.bucket) return;
  try { await chStorage('POST', '/bucket', { id: CHAT_BUCKET, name: CHAT_BUCKET, public: false, file_size_limit: CHAT_MAX_FILE }); }
  catch (e) { if (!(e.status === 400 || e.status === 409) || !/exist|Duplicate/i.test(String(e.message))) throw e; }
  CH.bucket = true;
}
async function chSignGet(paths) {
  if (!paths.length) return {};
  var k = chKeys(), out = {};
  var r = await chStorage('POST', '/object/sign/' + CHAT_BUCKET, { expiresIn: 6 * 3600, paths: paths });
  (Array.isArray(r) ? r : []).forEach(function (x) { if (x && x.signedURL && x.path) out[x.path] = k.url + '/storage/v1' + (x.signedURL.charAt(0) === '/' ? '' : '/') + x.signedURL; });
  return out;
}
/* ---------- الإرسال اللحظي (Realtime broadcast) ---------- */
async function chBroadcast(list) {
  var k = chKeys();
  if (!k.url || !k.svc || !list.length) return;
  for (var i = 0; i < list.length; i += 100) {
    await fetch(k.url + '/realtime/v1/api/broadcast', { method: 'POST', headers: svcHeaders(k, true),
      body: JSON.stringify({ messages: list.slice(i, i + 100).map(function (x) { return { topic: x.topic, event: x.event, payload: x.payload, private: false }; }) }) })
      .then(function (r) { if (!r.ok) return r.text().then(function (t) { console.error('broadcast', r.status, t.slice(0, 200)); }); })
      .catch(function (e) { console.error('broadcast', e); });
  }
}
/* ---------- Web Push (RFC 8291 + VAPID) — بالـ WebCrypto من غير أي مكتبة ---------- */
async function chVapid() {
  if (CH.vapid) return CH.vapid;
  var v = JSON.parse(await metaOnce('VAPID', async function () {
    var kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return JSON.stringify({ pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) });
  }));
  v.key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  CH.vapid = v;
  return v;
}
async function vapidAuth(endpoint) {
  var v = await chVapid(), aud = new URL(endpoint).origin, c = CH.jwt[aud], now = Math.floor(Date.now() / 1000);
  if (c && c.exp - now > 3600) return c.h;
  var enc = function (o) { return b64u(TE(JSON.stringify(o))); };
  var exp = now + 12 * 3600, uns = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: aud, exp: exp, sub: 'https://apache-system.vercel.app' });
  var sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, TE(uns)));
  var h = 'vapid t=' + uns + '.' + b64u(sig) + ', k=' + v.pub;
  CH.jwt[aud] = { h: h, exp: exp };
  return h;
}
async function hmac256(key, data) {
  var k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function wpEncrypt(p256dh, auth, payload) {
  var ua = unb64u(p256dh), au = unb64u(auth);
  if (ua.length !== 65 || au.length < 16) fail('اشتراك إشعارات غير صالح');
  var as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  var asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  var uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  var secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  var ikm = await hmac256(await hmac256(au, secret), cat(TE('WebPush: info'), [0], ua, asPub, [1]));
  var salt = crypto.getRandomValues(new Uint8Array(16)), prk = await hmac256(salt, ikm);
  var cek = (await hmac256(prk, cat(TE('Content-Encoding: aes128gcm'), [0, 1]))).slice(0, 16);
  var nonce = (await hmac256(prk, cat(TE('Content-Encoding: nonce'), [0, 1]))).slice(0, 12);
  var k = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, cat(payload, [2])));
  var hdr = new Uint8Array(86); hdr.set(salt, 0); new DataView(hdr.buffer).setUint32(16, 4096); hdr[20] = 65; hdr.set(asPub, 21);
  return cat(hdr, ct);
}
var PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w-]+\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com|web\.push\.apple\.com|[\w.-]+\.push\.apple\.com)$/;
async function chPush(userIds, data) {
  if (!userIds.length) return;
  var rows = await sql`select endpoint, p256dh, auth from chat.push where user_id = any(${userIds}::int[])`;
  if (!rows.length) return;
  var d = Object.assign({}, data); if (d.b && d.b.length > 300) d.b = d.b.slice(0, 300) + '…';
  var body = TE(JSON.stringify(d));
  await Promise.all(rows.map(async function (r) {
    try {
      var res = await fetch(r.endpoint, { method: 'POST', body: await wpEncrypt(r.p256dh, r.auth, body),
        headers: { TTL: '172800', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: await vapidAuth(r.endpoint) } });
      if (res.status === 404 || res.status === 410 || res.status === 403) await sql`delete from chat.push where endpoint = ${r.endpoint}`;
    } catch (e) { console.error('push', e); }
  }));
}
/* ---------- أدوات المحادثات ---------- */
function chPreview(kind, text, file) {
  if (kind === 'x') return 'اتمسحت';
  if (kind === 'i') return '📷 صورة' + (text ? ': ' + text : '');
  if (kind === 'v') return '🎤 رسالة صوتية';
  if (kind === 'f') { var n = ''; try { n = JSON.parse(file).n; } catch (e) {} return '📎 ' + (n || 'ملف'); }
  return String(text || '').replace(/⟦[^⟧]*⟧/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);   // v38: أزرار الاستقطاب متظهرش في الإشعار
}
function chMsgOut(r) {
  var f = null;
  if (r.file) { try { f = JSON.parse(r.file); } catch (e) {} }
  return { id: Number(r.id), s: Number(r.sender), k: r.kind, x: r.kind === 'x' ? '' : chDec(r.body), at: new Date(r.created_at).getTime(), r: Number(r.reply) || 0,
    f: f && r.kind !== 'x' ? { n: f.n || '', m: f.m || '', z: f.z || 0, d: f.d || 0, w: f.w || 0, h: f.h || 0, p: f.p } : null };
}
async function chMember(conv, uid) {
  var r = await sql`select c.id, c.kind, c.title, c.owner, c.dm_key, c.pins, m.last_read, m.muted from chat.conv c join chat.member m on m.conv_id = c.id and m.user_id = ${uid} where c.id = ${conv}`;
  if (!r.length) fail('المحادثة دي مش متاحة لحسابك');
  return r[0];
}
async function chLog(by, action, conv, details) {
  await sql`insert into chat.log (by_id, action, conv_id, details) values (${by}, ${action}, ${conv || 0}, ${JSON.stringify(details || {})})`;
}
function chTitle(D, c, meId, peer) {
  if (c.kind === 'dm') return peer && D.by[peer] ? D.by[peer].name : 'حساب محذوف';
  if (c.kind === 'sys') return 'تنبيهات السيستم';
  if (c.kind === 'ann') return Number(c.owner) === meId ? 'إعلاناتي' : 'إعلانات ' + (D.by[c.owner] ? D.by[c.owner].name : '');
  return c.title || 'جروب';
}
// إرسال رسالة (للكل: عادي/صورة/صوت/ملف/تنبيه) + توصيل لحظي + إشعارات
async function chPost(D, conv, sender, kind, text, file, reply, senderName) {
  var row = (await sql`insert into chat.msg (conv_id, sender, kind, body, file, reply) values (${conv.id}, ${sender}, ${kind}, ${chEnc(text)}, ${file ? JSON.stringify(file) : ''}, ${reply || 0})
    returning id, created_at`)[0];
  await sql`update chat.conv set last_at = ${row.created_at} where id = ${conv.id}`;
  if (sender) await sql`update chat.member set last_read = ${row.id} where conv_id = ${conv.id} and user_id = ${sender}`;
  var mem = await sql`select user_id, muted from chat.member where conv_id = ${conv.id}`;
  var msg = { id: Number(row.id), s: sender, k: kind, x: text, at: new Date(row.created_at).getTime(), r: reply || 0, f: file ? { n: file.n || '', m: file.m || '', z: file.z || 0, d: file.d || 0, w: file.w || 0, h: file.h || 0, p: file.p } : null };
  if (msg.f) { try { msg.f.u = (await chSignGet([msg.f.p]))[msg.f.p] || ''; } catch (e) { msg.f.u = ''; } delete msg.f.p; }   // رابط مؤقت بدل مسار الملف
  var sn = sender ? (senderName || (D.by[sender] ? D.by[sender].name : '')) : 'السيستم';
  var bc = [], pushTo = [];
  mem.forEach(function (m) {
    var u = D.by[m.user_id]; if (!u) return;
    var peer = conv.kind === 'dm' ? (Number(m.user_id) === sender ? null : sender) : null;
    var title = conv.kind === 'dm' ? sn : chTitle(D, conv, u.id, peer);
    bc.push({ topic: chTopic(u), event: 'm', payload: { c: Number(conv.id), ck: conv.kind, ct: title, sn: sn, mu: !!m.muted, m: msg } });
    if (Number(m.user_id) !== sender && !m.muted) pushTo.push(u.id);
  });
  var prev = chPreview(kind, text, file ? JSON.stringify(file) : '');
  await later(Promise.all([chBroadcast(bc), chPush(pushTo, { t: conv.kind === 'dm' || conv.kind === 'sys' ? (conv.kind === 'sys' ? 'تنبيهات السيستم' : sn) : chTitle(D, conv, -1, null),
    b: (conv.kind === 'group' || conv.kind === 'ann') && sender ? sn + ': ' + prev : prev, c: Number(conv.id), tag: 'c' + conv.id })]));
  return msg;
}
async function chEvent(D, ids, event, payload) {
  var bc = [];
  ids.forEach(function (id) { var u = D.by[id]; if (u) bc.push({ topic: chTopic(u), event: event, payload: payload }); });
  await later(chBroadcast(bc));
}
async function chMembersOf(conv) { return (await sql`select user_id from chat.member where conv_id = ${conv}`).map(function (r) { return Number(r.user_id); }); }
// جمهور الإعلانات بيتحدّث مع كل رسالة (اللي اتضاف تحت المسؤول بيوصله، واللي اتشال مبيوصلوش)
async function chAnnSync(D, conv, owner) {
  var want = chUnderAll(D, { id: owner }).concat([owner]), have = await chMembersOf(conv.id);
  var add = want.filter(function (id) { return have.indexOf(id) < 0; }), rm = have.filter(function (id) { return want.indexOf(id) < 0; });
  if (add.length) await sql`insert into chat.member ${sql(add.map(function (id) { return { conv_id: conv.id, user_id: id }; }))} on conflict do nothing`;
  if (rm.length) await sql`delete from chat.member where conv_id = ${conv.id} and user_id = any(${rm}::int[])`;
}
async function chSysConvs(ids) {
  if (!ids.length) return {};
  await sql`insert into chat.conv ${sql(ids.map(function (id) { return { kind: 'sys', title: '', owner: 0, dm_key: 'sys:' + id }; }))} on conflict (dm_key) do nothing`;
  var rows = await sql`select id, kind, title, owner, dm_key from chat.conv where dm_key = any(${ids.map(function (id) { return 'sys:' + id; })})`;
  await sql`insert into chat.member ${sql(rows.map(function (r) { return { conv_id: r.id, user_id: Number(r.dm_key.slice(4)) }; }))} on conflict do nothing`;
  var out = {}; rows.forEach(function (r) { out[Number(r.dm_key.slice(4))] = r; });
  return out;
}
// تنبيه من السيستم لحساب أو أكتر — أي نظام (الأرضية، الموارد البشرية، المخازن...) يقدر يستخدمه
async function chatNotify(texts) {   // texts = { userId: 'النص' }
  await chKey();
  var D = chDir(await chUsers(), await chOrg());
  var ids = Object.keys(texts).map(Number).filter(function (id) { return D.by[id] && String(texts[id] || '').trim(); });
  var convs = await chSysConvs(ids), n = 0;
  for (var i = 0; i < ids.length; i++) { await chPost(D, convs[ids[i]], 0, 'n', String(texts[ids[i]]).slice(0, CHAT_MAX_TXT), null, 0); n++; }
  return n;
}

/* ---------- المسارات ---------- */
var CHAT_ROUTES = {};
CHAT_ROUTES['GET /api/chat/boot'] = async function (me, d, D) {
  var k = chKeys(), P = chPerm(D.by[me.id] || me);
  var un = await sql`select count(*)::int as n from chat.msg x join chat.member m on m.conv_id = x.conv_id and m.user_id = ${me.id}
    where x.id > m.last_read and x.sender <> ${me.id} and not m.muted`;
  var v = null; try { v = (await chVapid()).pub; } catch (e) {}
  return { me: { id: me.id, name: me.name, role: me.role }, perm: P, unread: un[0].n, vapid: v, days: CHAT_DAYS,
    rt: k.url && k.anon ? { url: k.url.replace(/^http/, 'ws') + '/realtime/v1/websocket', key: k.anon, topic: chTopic(me), pres: chPresTopic() } : null };
};
CHAT_ROUTES['GET /api/chat/list'] = async function (me, d, D) {
  var rows = await sql`select c.id, c.kind, c.title, c.owner, c.last_at, c.created_at, c.pins, m.last_read, m.muted,
      (select count(*)::int from chat.msg x where x.conv_id = c.id and x.id > m.last_read and x.sender <> ${me.id}) as unread,
      (select count(*)::int from chat.member o where o.conv_id = c.id) as n,
      (select o.user_id from chat.member o where o.conv_id = c.id and o.user_id <> ${me.id} limit 1) as peer,
      (select o.last_read from chat.member o where o.conv_id = c.id and o.user_id <> ${me.id} limit 1) as peer_read,
      lm.id as lm_id, lm.sender as lm_s, lm.kind as lm_k, lm.body as lm_b, lm.file as lm_f, lm.created_at as lm_at
    from chat.member m join chat.conv c on c.id = m.conv_id
    left join lateral (select id, sender, kind, body, file, created_at from chat.msg x where x.conv_id = c.id order by id desc limit 1) lm on true
    where m.user_id = ${me.id} order by coalesce(lm.created_at, c.created_at) desc limit 400`;
  var out = [];
  rows.forEach(function (r) {
    if (r.kind === 'dm' && !r.lm_id) return;   // محادثة فاضية
    if (r.kind === 'ann' && !r.lm_id && Number(r.owner) !== me.id) return;
    var peer = r.kind === 'dm' ? Number(r.peer) : 0;
    out.push({ id: Number(r.id), k: r.kind, t: chTitle(D, r, me.id, peer), o: Number(r.owner), p: peer || 0, n: Number(r.n), u: Number(r.unread), mu: !!r.muted,
      pr: r.kind === 'dm' ? Number(r.peer_read) || 0 : 0,
      l: r.lm_id ? { id: Number(r.lm_id), s: Number(r.lm_s), sn: r.lm_s ? (D.by[r.lm_s] ? D.by[r.lm_s].name : '') : '', x: chPreview(r.lm_k, r.lm_k === 'x' ? '' : chDec(r.lm_b), r.lm_f), at: new Date(r.lm_at).getTime() } : null,
      at: new Date(r.lm_at || r.created_at).getTime() });
  });
  return { convs: out };
};
CHAT_ROUTES['GET /api/chat/contacts'] = async function (me, d, D) {
  var u = D.by[me.id], P = chPerm(u), c = D.contacts[me.id] || {}, sup = D.sup[me.id] || [], under = D.under[me.id] || [];
  var seen = {}; (await sql`select user_id, at from chat.seen`).forEach(function (r) { seen[r.user_id] = new Date(r.at).getTime(); });
  var card = function (id) { var x = D.by[id]; return { id: x.id, n: x.name, s: chSub(x), r: x.role, t: x.st, ls: seen[id] || 0, on: chPerm(x).on }; };
  var groups = [], used = {};
  var put = function (label, ids) { ids = ids.filter(function (id) { return c[id] && !used[id] && D.by[id]; }); if (!ids.length) return; ids.forEach(function (id) { used[id] = 1; });
    groups.push({ l: label, u: ids.map(card).sort(function (a, b) { return a.n.localeCompare(b.n, 'ar'); }) }); };
  var ids = Object.keys(c).map(Number);
  put('مدير النظام', ids.filter(function (id) { return D.by[id] && D.by[id].role === 'admin'; }));
  put('الإدارة', ids.filter(function (id) { return D.by[id] && (D.by[id].role === 'user' || D.by[id].role === 'custom'); }));
  put('المسؤول عنك', sup);
  put('فريق الاستقطاب', ids.filter(function (id) { return D.by[id] && D.by[id].role === 'recruit'; }));
  ['governorate', 'ops', 'perf', 'hub', 'areaManager', 'followup', 'zone', 'office', 'supervisor'].forEach(function (t) {
    put((under.length && u.role === 'viewer' ? 'تحتك — ' : '') + ({ governorate: 'المحافظات', ops: 'مسؤولين التشغيل', perf: 'مسؤولين الأداء', hub: 'المقرات', areaManager: 'مديرين المقرات',
      followup: 'المتابعة', zone: 'الزونات', office: 'المكاتب', supervisor: 'المشرفين' })[t], ids.filter(function (id) { return D.by[id] && D.by[id].st === t; }));
  });
  put('حسابات تانية', ids);
  return { groups: groups, perm: P, annN: chUnderAll(D, me).length };
};
CHAT_ROUTES['POST /api/chat/open'] = async function (me, d, D) {
  var other = Number(d.user);
  if (!D.by[other] || other === me.id) fail('الحساب ده مش موجود');
  if (!chCan(D, me.id, other)) fail('مش مسموح تكلّم الحساب ده (مش تحتك ولا مسؤول عنك)');
  if (!chPerm(D.by[other]).on) fail('الشات مقفول للحساب ده من الإدارة');
  var key = 'dm:' + Math.min(me.id, other) + ':' + Math.max(me.id, other);
  await sql`insert into chat.conv (kind, owner, dm_key) values ('dm', ${me.id}, ${key}) on conflict (dm_key) do nothing`;
  var c = (await sql`select id from chat.conv where dm_key = ${key}`)[0];
  await sql`insert into chat.member ${sql([{ conv_id: c.id, user_id: me.id }, { conv_id: c.id, user_id: other }])} on conflict do nothing`;
  return { id: Number(c.id) };
};
CHAT_ROUTES['POST /api/chat/ann/open'] = async function (me, d, D) {
  if (!chPerm(D.by[me.id]).ann) fail('الإعلانات مقفولة لحسابك من الإدارة');
  if (!chUnderAll(D, me).length) fail('الإعلانات للمسؤولين بس (مفيش حسابات تحتك)');
  var key = 'ann:' + me.id;
  var ins = await sql`insert into chat.conv (kind, owner, dm_key, title) values ('ann', ${me.id}, ${key}, '') on conflict (dm_key) do nothing returning id`;
  var c = (await sql`select id, kind, owner from chat.conv where dm_key = ${key}`)[0];
  await chAnnSync(D, c, me.id);
  if (ins.length) await chLog(me.id, 'فتح قناة إعلانات', c.id, { members: (await chMembersOf(c.id)).length });
  return { id: Number(c.id) };
};
function chCleanMembers(D, me, list) {
  var c = D.contacts[me.id] || {};
  return (Array.isArray(list) ? list : []).map(Number).filter(function (id, i, a) { return id !== me.id && D.by[id] && c[id] && a.indexOf(id) === i; }).slice(0, 300);
}
CHAT_ROUTES['POST /api/chat/group'] = async function (me, d, D) {
  if (!chPerm(D.by[me.id]).grp) fail('إنشاء الجروبات مقفول لحسابك من الإدارة');
  var title = String(d.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!title) fail('اكتب اسم الجروب');
  var mem = chCleanMembers(D, me, d.members);
  if (!mem.length) fail('اختار عضو واحد على الأقل');
  var c = (await sql`insert into chat.conv (kind, title, owner) values ('group', ${title}, ${me.id}) returning id, kind, title, owner`)[0];
  await sql`insert into chat.member ${sql([me.id].concat(mem).map(function (id) { return { conv_id: c.id, user_id: id }; }))} on conflict do nothing`;
  await chLog(me.id, 'إنشاء جروب', c.id, { title: title, members: mem });
  await chPost(D, c, 0, 's', me.name + ' عمل الجروب «' + title + '»', null, 0);
  return { id: Number(c.id) };
};
CHAT_ROUTES['POST /api/chat/group/edit'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id);
  if (c.kind !== 'group') fail('ده مش جروب');
  if (Number(c.owner) !== me.id && me.role !== 'admin') fail('صاحب الجروب بس اللي يعدّله');
  var notes = [], have = await chMembersOf(c.id);
  var title = String(d.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (title && title !== c.title) { await sql`update chat.conv set title = ${title} where id = ${c.id}`; notes.push('غيّر اسم الجروب لـ «' + title + '»'); c.title = title; }
  var add = chCleanMembers(D, me, d.add).filter(function (id) { return have.indexOf(id) < 0; });
  var rm = (Array.isArray(d.remove) ? d.remove : []).map(Number).filter(function (id) { return have.indexOf(id) >= 0 && id !== Number(c.owner); });
  if (add.length) { await sql`insert into chat.member ${sql(add.map(function (id) { return { conv_id: c.id, user_id: id }; }))} on conflict do nothing`; notes.push('ضاف ' + add.map(function (id) { return D.by[id].name; }).join('، ')); }
  if (rm.length) { await sql`delete from chat.member where conv_id = ${c.id} and user_id = any(${rm}::int[])`; notes.push('شال ' + rm.map(function (id) { return D.by[id] ? D.by[id].name : '#' + id; }).join('، ')); }
  if (notes.length) {
    await chLog(me.id, 'تعديل جروب', c.id, { title: c.title, add: add, remove: rm });
    await chPost(D, c, 0, 's', me.name + ' ' + notes.join(' و'), null, 0);
    await chEvent(D, rm, 'c', { c: Number(c.id), gone: 1 });
  }
  return { success: true };
};
CHAT_ROUTES['POST /api/chat/leave'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id);
  if (c.kind !== 'group') fail('ده مش جروب');
  if (Number(c.owner) === me.id) {   // صاحب الجروب = مسح الجروب كله
    var mem = await chMembersOf(c.id);
    await chLog(me.id, 'مسح جروب', c.id, { title: c.title, members: mem.length });
    await chDropConv(c.id);
    await chEvent(D, mem, 'c', { c: Number(c.id), gone: 1 });
    return { deleted: true };
  }
  await sql`delete from chat.member where conv_id = ${c.id} and user_id = ${me.id}`;
  await chLog(me.id, 'خروج من جروب', c.id, { title: c.title });
  await chPost(D, c, 0, 's', me.name + ' خرج من الجروب', null, 0);
  return { left: true };
};
async function chDropConv(id) {
  var files = (await sql`select file from chat.msg where conv_id = ${id} and file <> ''`).map(function (r) { try { return JSON.parse(r.file).p; } catch (e) { return ''; } }).filter(Boolean);
  await sql`delete from chat.conv where id = ${id}`;
  if (files.length) await later(chStorage('DELETE', '/object/' + CHAT_BUCKET, { prefixes: files }));
}
CHAT_ROUTES['GET /api/chat/msgs'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id), before = Number(d.before) || 0, after = Number(d.after) || 0, lim = 60;
  var rows = after ? await sql`select id, sender, kind, body, file, reply, created_at from chat.msg where conv_id = ${c.id} and id > ${after} order by id asc limit 300`
    : before ? await sql`select id, sender, kind, body, file, reply, created_at from chat.msg where conv_id = ${c.id} and id < ${before} order by id desc limit ${lim}`
    : await sql`select id, sender, kind, body, file, reply, created_at from chat.msg where conv_id = ${c.id} order by id desc limit ${lim}`;
  if (!after) rows = rows.reverse();
  var msgs = rows.map(chMsgOut);
  // الرسايل اللي بيترد عليها أو المثبّتة ومش في الصفحة دي
  var pins = []; try { pins = JSON.parse(c.pins || '[]'); } catch (e) {}
  var have = {}; msgs.forEach(function (m) { have[m.id] = 1; });
  var need = pins.concat(msgs.map(function (m) { return m.r; })).filter(function (id, i, a) { return id && !have[id] && a.indexOf(id) === i; });
  var extra = need.length ? (await sql`select id, sender, kind, body, file, reply, created_at from chat.msg where conv_id = ${c.id} and id = any(${need}::bigint[])`).map(chMsgOut) : [];
  var paths = msgs.concat(extra).filter(function (m) { return m.f && m.f.p; }).map(function (m) { return m.f.p; });
  var urls = {}; try { urls = await chSignGet(paths); } catch (e) { console.error('sign', e); }
  msgs.concat(extra).forEach(function (m) { if (m.f) { m.f.u = urls[m.f.p] || ''; delete m.f.p; } });
  var mem = await sql`select m.user_id, m.last_read from chat.member m where m.conv_id = ${c.id}`;
  var members = mem.map(function (r) { var x = D.by[r.user_id]; return { id: Number(r.user_id), n: x ? x.name : 'حساب محذوف', s: x ? chSub(x) : '', rd: Number(r.last_read) }; });
  var peer = c.kind === 'dm' ? members.filter(function (m) { return m.id !== me.id; })[0] : null;
  var out = { conv: { id: Number(c.id), k: c.kind, t: chTitle(D, c, me.id, peer ? peer.id : 0), o: Number(c.owner), mu: !!c.muted, pins: pins, p: peer ? peer.id : 0,
      ps: peer && D.by[peer.id] ? chSub(D.by[peer.id]) : '', can: c.kind === 'sys' ? false : c.kind === 'ann' ? Number(c.owner) === me.id : true },
    msgs: msgs, extra: extra, more: !after && rows.length >= lim, members: c.kind === 'ann' && Number(c.owner) !== me.id ? [] : members };
  if (peer) { var ls = await sql`select at from chat.seen where user_id = ${peer.id}`; out.conv.ls = ls.length ? new Date(ls[0].at).getTime() : 0; }
  return out;
};
CHAT_ROUTES['POST /api/chat/send'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id), P = chPerm(D.by[me.id]);
  if (!P.on) fail('الشات مقفول لحسابك من الإدارة');
  if (c.kind === 'sys') fail('ده تنبيهات السيستم — مينفعش ترد هنا');
  if (c.kind === 'ann' && Number(c.owner) !== me.id) fail('الإعلانات للقراية بس');
  if (c.kind === 'dm') { var oth = (await chMembersOf(c.id)).filter(function (id) { return id !== me.id; })[0]; if (oth && D.by[oth] && !chPerm(D.by[oth]).on) fail('الشات مقفول للحساب ده من الإدارة'); }
  var kind = String(d.kind || 't'), text = String(d.text == null ? '' : d.text).slice(0, CHAT_MAX_TXT), file = null;
  if (['t', 'i', 'v', 'f'].indexOf(kind) < 0) fail('نوع رسالة غير صالح');
  if (kind === 't' && !text.trim()) fail('الرسالة فاضية');
  if (kind !== 't') {
    if (!P.media) fail('إرسال الصور والصوت والملفات مقفول لحسابك من الإدارة');
    var f = d.file || {}, p = String(f.p || '');
    if (!new RegExp('^c' + c.id + '/' + me.id + '/[\\w.-]{8,80}$').test(p)) fail('الملف مش مرفوع صح');
    file = { p: p, n: String(f.n || '').slice(0, 120), m: String(f.m || '').slice(0, 80), z: Math.max(0, Math.min(CHAT_MAX_FILE, Number(f.z) || 0)), d: Math.max(0, Math.min(3600, Number(f.d) || 0)),
      w: Math.max(0, Math.min(10000, Number(f.w) || 0)), h: Math.max(0, Math.min(10000, Number(f.h) || 0)) };
  }
  var reply = Number(d.reply) || 0;
  if (reply && !(await sql`select 1 from chat.msg where id = ${reply} and conv_id = ${c.id}`).length) reply = 0;
  if (c.kind === 'ann') await chAnnSync(D, c, me.id);
  var m = await chPost(D, c, me.id, kind, text, file, reply, me.name);
  return { msg: m, cid: d.cid || '' };
};
CHAT_ROUTES['POST /api/chat/upload'] = async function (me, d, D) {   // رابط رفع مباشر لـ Supabase Storage (الملف مبيعديش على السيرفر)
  var c = await chMember(Number(d.conv), me.id);
  if (!chPerm(D.by[me.id]).media) fail('إرسال الصور والصوت والملفات مقفول لحسابك من الإدارة');
  if (c.kind === 'sys' || (c.kind === 'ann' && Number(c.owner) !== me.id)) fail('مينفعش تبعت هنا');
  var z = Number(d.size) || 0;
  if (z <= 0 || z > CHAT_MAX_FILE) fail('أقصى حجم للملف 15 ميجا');
  var ext = (String(d.name || '').match(/\.([a-z0-9]{1,6})$/i) || [, 'bin'])[1].toLowerCase();
  var path = 'c' + c.id + '/' + me.id + '/' + Date.now().toString(36) + randomBytes(6).toString('hex') + '.' + ext;
  await chBucket();
  var r = await chStorage('POST', '/object/upload/sign/' + CHAT_BUCKET + '/' + path, {});
  var k = chKeys(), u = String((r && (r.url || r.signedURL)) || '');
  if (!u) fail('مقدرناش نجهز رفع الملف');
  return { path: path, url: k.url + '/storage/v1' + (u.charAt(0) === '/' ? '' : '/') + u };
};
CHAT_ROUTES['POST /api/chat/read'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id), id = Number(d.id) || 0;
  var mx = (await sql`select coalesce(max(id), 0) as m from chat.msg where conv_id = ${c.id}`)[0].m;
  id = Math.min(id, Number(mx));
  if (id > Number(c.last_read)) {
    await sql`update chat.member set last_read = ${id} where conv_id = ${c.id} and user_id = ${me.id}`;
    if (c.kind === 'dm') await chEvent(D, (await chMembersOf(c.id)).filter(function (x) { return x !== me.id; }), 'r', { c: Number(c.id), u: me.id, r: id });
    else if (c.kind === 'group' || c.kind === 'ann') await chEvent(D, [Number(c.owner)].filter(function (x) { return x && x !== me.id; }), 'r', { c: Number(c.id), u: me.id, r: id });
  }
  await chEvent(D, [me.id], 'u', { c: Number(c.id), r: id });   // الأجهزة التانية لنفس الحساب تشيل علامة غير مقروء
  return { success: true };
};
CHAT_ROUTES['POST /api/chat/del'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id), id = Number(d.id);
  var r = await sql`select sender, file from chat.msg where id = ${id} and conv_id = ${c.id}`;
  if (!r.length) fail('الرسالة مش موجودة');
  if (Number(r[0].sender) !== me.id && !(c.kind === 'group' && Number(c.owner) === me.id)) fail('تقدر تمسح رسايلك بس');
  await sql`update chat.msg set kind = 'x', body = '', file = '' where id = ${id}`;
  if (r[0].file) { try { var p = JSON.parse(r[0].file).p; if (p) await later(chStorage('DELETE', '/object/' + CHAT_BUCKET, { prefixes: [p] })); } catch (e) {} }
  await chEvent(D, await chMembersOf(c.id), 'd', { c: Number(c.id), id: id });
  return { success: true };
};
CHAT_ROUTES['POST /api/chat/pin'] = async function (me, d, D) {
  var c = await chMember(Number(d.conv), me.id), id = Number(d.id), on = !!d.on;
  if (c.kind === 'sys') fail('مينفعش');
  if ((c.kind === 'group' || c.kind === 'ann') && Number(c.owner) !== me.id && me.role !== 'admin') fail('صاحب الجروب بس اللي يثبّت');
  if (!(await sql`select 1 from chat.msg where id = ${id} and conv_id = ${c.id} and kind <> 'x'`).length) fail('الرسالة مش موجودة');
  var pins = []; try { pins = JSON.parse(c.pins || '[]'); } catch (e) {}
  pins = pins.filter(function (x) { return x !== id; });
  if (on) { pins.unshift(id); pins = pins.slice(0, 3); }
  await sql`update chat.conv set pins = ${JSON.stringify(pins)} where id = ${c.id}`;
  await chEvent(D, await chMembersOf(c.id), 'p', { c: Number(c.id), pins: pins });
  return { pins: pins };
};
CHAT_ROUTES['POST /api/chat/mute'] = async function (me, d) {
  var c = await chMember(Number(d.conv), me.id);
  await sql`update chat.member set muted = ${!!d.on} where conv_id = ${c.id} and user_id = ${me.id}`;
  return { muted: !!d.on };
};
CHAT_ROUTES['POST /api/chat/push/sub'] = async function (me, d) {
  var ep = String(d.endpoint || ''), host = '';
  try { var u = new URL(ep); if (u.protocol !== 'https:') fail('x'); host = u.hostname; } catch (e) { fail('رابط إشعارات غير صالح'); }
  if (!PUSH_HOSTS.test(host)) fail('خدمة الإشعارات دي مش مدعومة');
  if (unb64u(d.p256dh).length !== 65 || unb64u(d.auth).length < 16) fail('اشتراك إشعارات غير صالح');
  await sql`insert into chat.push (endpoint, user_id, p256dh, auth, ua) values (${ep}, ${me.id}, ${String(d.p256dh)}, ${String(d.auth)}, ${String(d.ua || '').slice(0, 60)})
    on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua`;
  // مفيش أكتر من 6 أجهزة للحساب
  await sql`delete from chat.push where user_id = ${me.id} and endpoint not in (select endpoint from chat.push where user_id = ${me.id} order by created_at desc limit 6)`;
  return { success: true };
};
CHAT_ROUTES['POST /api/chat/push/unsub'] = async function (me, d) {
  await sql`delete from chat.push where endpoint = ${String(d.endpoint || '')} and user_id = ${me.id}`;
  return { success: true };
};
CHAT_ROUTES['GET /api/chat/poll'] = async function (me) {
  var r = await sql`select coalesce(max(x.id), 0) as last, count(*) filter (where x.id > m.last_read and x.sender <> ${me.id} and not m.muted)::int as unread
    from chat.member m join chat.msg x on x.conv_id = m.conv_id where m.user_id = ${me.id}`;
  return { last: Number(r[0].last), unread: Number(r[0].unread) };
};
CHAT_ROUTES['POST /api/chat/seen'] = async function () { return { success: true }; };

/* ---------- لوحة الشات للمدير: الصلاحيات + سجل الجروبات + مين بيكلّم مين + آخر ظهور — من غير أي محتوى ---------- */
CHAT_ROUTES['GET /api/chat/admin'] = async function (me, d, D) {
  if (me.role !== 'admin') fail('صلاحية المدير فقط');
  var seen = {}; (await sql`select user_id, at, dev from chat.seen`).forEach(function (r) { seen[r.user_id] = { at: new Date(r.at).getTime(), dev: r.dev }; });
  var pushN = {}; (await sql`select user_id, count(*)::int as n from chat.push group by user_id`).forEach(function (r) { pushN[r.user_id] = r.n; });
  var sent = {}; (await sql`select sender, count(*)::int as n from chat.msg where sender > 0 and created_at > now() - interval '24 hours' group by sender`).forEach(function (r) { sent[r.sender] = r.n; });
  var users = Object.keys(D.by).map(function (id) { var u = D.by[id]; return { id: u.id, n: u.name, un: u.username, s: chSub(u), r: u.role, perm: chPerm(u), flags: u.flags || {},
    ls: seen[id] ? seen[id].at : 0, dev: seen[id] ? seen[id].dev : '', push: pushN[id] || 0, sent24: sent[id] || 0, contacts: Object.keys(D.contacts[id] || {}).length, under: (D.under[id] || []).length }; });
  var groups = (await sql`select c.id, c.kind, c.title, c.owner, c.created_at, c.last_at, (select count(*)::int from chat.member m where m.conv_id = c.id) as n,
      (select count(*)::int from chat.msg x where x.conv_id = c.id) as msgs, (select array_agg(m.user_id) from chat.member m where m.conv_id = c.id) as mem
    from chat.conv c where c.kind in ('group', 'ann') order by c.created_at desc limit 500`).map(function (r) {
    return { id: Number(r.id), k: r.kind, t: r.kind === 'ann' ? 'إعلانات ' + (D.by[r.owner] ? D.by[r.owner].name : '') : r.title, o: Number(r.owner), on: D.by[r.owner] ? D.by[r.owner].name : '—',
      at: new Date(r.created_at).getTime(), last: new Date(r.last_at).getTime(), n: Number(r.n), msgs: Number(r.msgs),
      mem: (r.mem || []).map(Number).map(function (id) { return D.by[id] ? D.by[id].name : '#' + id; }) };
  });
  // مين بيكلّم مين (آخر 24 ساعة): الأطراف وعدد الرسايل ووقت آخر رسالة بس
  var talks = (await sql`select c.id, c.kind, c.title, c.owner, count(x.id)::int as n, max(x.created_at) as last, array_agg(distinct x.sender) as senders,
      (select array_agg(m.user_id) from chat.member m where m.conv_id = c.id) as mem
    from chat.msg x join chat.conv c on c.id = x.conv_id where x.created_at > now() - interval '24 hours' and x.sender > 0 group by c.id order by max(x.created_at) desc limit 300`).map(function (r) {
    var nm = function (id) { return D.by[id] ? D.by[id].name : '#' + id; };
    return { id: Number(r.id), k: r.kind, t: r.kind === 'dm' ? (r.mem || []).map(Number).map(nm).join(' ⇄ ') : (r.kind === 'ann' ? 'إعلانات ' + nm(r.owner) : r.title),
      n: Number(r.n), last: new Date(r.last).getTime(), who: (r.senders || []).map(Number).map(nm), mn: (r.mem || []).length };
  });
  var log = (await sql`select at, by_id, action, conv_id, details from chat.log order by n desc limit 300`).map(function (r) {
    var det = {}; try { det = JSON.parse(r.details); } catch (e) {}
    var nm = function (id) { return D.by[id] ? D.by[id].name : '#' + id; };
    var txt = det.title ? '«' + det.title + '»' : '';
    if (Array.isArray(det.members)) txt += ' — ' + det.members.length + ' عضو';
    else if (typeof det.members === 'number') txt += ' — ' + det.members + ' عضو';
    if (det.add && det.add.length) txt += ' — ضاف: ' + det.add.map(nm).join('، ');
    if (det.remove && det.remove.length) txt += ' — شال: ' + det.remove.map(nm).join('، ');
    if (det.user) txt += ' — ' + nm(det.user);
    return { at: new Date(r.at).getTime(), by: nm(r.by_id), a: r.action, c: Number(r.conv_id), d: txt.trim() };
  });
  var st = (await sql`select (select count(*)::int from chat.msg) as msgs, (select count(*)::int from chat.msg where file <> '') as files,
      (select count(*)::int from chat.conv where kind = 'group') as groups, (select count(*)::int from chat.push) as push,
      (select coalesce(pg_total_relation_size('chat.msg'), 0))::bigint as bytes`)[0];
  var k = chKeys();
  return { users: users, groups: groups, talks: talks, log: log, flags: CH_FLAGS, days: CHAT_DAYS,
    stats: { msgs: st.msgs, files: st.files, groups: st.groups, push: st.push, bytes: Number(st.bytes) },
    health: { realtime: !!(k.url && k.anon && k.svc), storage: !!(k.url && k.svc) } };
};
CHAT_ROUTES['POST /api/chat/admin/perm'] = async function (me, d, D) {
  if (me.role !== 'admin') fail('صلاحية المدير فقط');
  var ids = (Array.isArray(d.users) ? d.users : [d.user]).map(Number).filter(function (id) { return D.by[id] && D.by[id].role !== 'admin'; });
  if (!ids.length) fail('اختار حساب');
  var set = {}; CH_FLAGS.forEach(function (k) { if (d.flags && typeof d.flags[k] === 'boolean') set[k] = d.flags[k]; });
  for (var i = 0; i < ids.length; i++) {
    var f = Object.assign({}, D.by[ids[i]].flags || {}, set);
    if (d.reset) f = {};
    await sql`insert into chat.perm (user_id, flags) values (${ids[i]}, ${JSON.stringify(f)}) on conflict (user_id) do update set flags = excluded.flags`;
  }
  await chLog(me.id, d.reset ? 'رجّع صلاحيات الشات للافتراضي' : 'تعديل صلاحيات الشات', 0, { title: ids.length === 1 ? D.by[ids[0]].name : ids.length + ' حساب', flags: set });
  CH.dir = null;
  return { success: true, n: ids.length };
};
CHAT_ROUTES['POST /api/chat/admin/drop'] = async function (me, d, D) {
  if (me.role !== 'admin') fail('صلاحية المدير فقط');
  var r = await sql`select id, kind, title from chat.conv where id = ${Number(d.conv)} and kind in ('group', 'ann')`;
  if (!r.length) fail('الجروب مش موجود');
  var mem = await chMembersOf(r[0].id);
  await chLog(me.id, 'المدير مسح جروب', r[0].id, { title: r[0].title || 'إعلانات', members: mem.length });
  await chDropConv(r[0].id);
  await chEvent(D, mem, 'c', { c: Number(r[0].id), gone: 1 });
  return { success: true };
};
CHAT_ROUTES['POST /api/chat/admin/clean'] = async function (me) {
  if (me.role !== 'admin') fail('صلاحية المدير فقط');
  return await chClean(true);
};

async function chatHandle(req) {
  await ensureSchema();
  var method = String(req.method || '').toUpperCase(), path = String(req.path || '').split('?')[0], key = method + ' ' + path;
  var fn = CHAT_ROUTES[key];
  if (!fn) fail('غير موجود');
  var me = await chAuth(req.token);
  rcTickMaybe();
  await chKey();
  var D = chDir(await chUsers(), await chOrg());
  if (!D.by[me.id]) fail(NOT_LOGGED);
  var P = chPerm(D.by[me.id]);
  if (!P.on && !/^(GET \/api\/chat\/(boot|admin|poll))$/.test(key) && !/^POST \/api\/chat\/(push|admin)/.test(key)) fail('الشات مقفول لحسابك من الإدارة');
  chSeen(me.id, req.data && req.data.dev);
  if (Date.now() - CH.cleanAt > 3600 * 1000) later(chClean(false));
  return fn(me, req.data || {}, D);
}

/* ---------- تنبيه السحبة: أول ما سحبة جديدة تترفع، كل مسؤول يوصله أداء ناسه + المناديب اللي مش متسجلين ---------- */
async function chatReportAlert(me, d) {
  var dates = (Array.isArray(d.dates) ? d.dates : []).map(String).filter(function (x) { return DATE_RE.test(x); }).sort();
  if (!dates.length) return { sent: 0 };
  var date = dates[dates.length - 1], month = date.slice(0, 7), p = props();
  if (p.getProperty('chat:rep:' + date) && !d.force) return { sent: 0, dup: true };
  await preMonth(month);
  var D0 = mtMonthData(month), C = mtCompute(month);
  var r1 = function (x) { return Math.round(x * 10) / 10; }, fmt = function (x) { return r1(x).toLocaleString('en-US'); };
  var dayH = function (id) { return (D0.hrs[id] || {})[date] || 0; };
  var worked = Object.keys(D0.hrs).filter(function (id) { return dayH(id) > 0; });
  var LEFT = /left|resign|ترك|مستقيل|موقوف|استقال|منتهي/i;
  var users = readUsers(), texts = {};
  var line = function (ids) { return ids.map(function (id) { return (String((D0.info[id] || {}).name || id).split(/\s+/).slice(0, 2).join(' ')) + ' (' + fmt(dayH(id)) + ')'; }).join('، '); };
  var block = function (ids, regIds) {
    var w = ids.filter(function (id) { return dayH(id) > 0; }).sort(function (a, b) { return dayH(b) - dayH(a); });
    if (!w.length && !regIds.length) return '';
    var h = w.reduce(function (s, id) { return s + dayH(id); }, 0), mh = 0;
    ids.forEach(function (id) { var e = D0.hrs[id] || {}; Object.keys(e).forEach(function (dt) { mh += e[dt]; }); });
    var idle = regIds.filter(function (id) { var inf = D0.info[id] || {}; return !(dayH(id) > 0) && !LEFT.test(String(inf.status || '')); });
    var t = '👥 اشتغل ' + w.length + ' مندوب — ' + fmt(h) + ' ساعة' + (w.length ? ' (متوسط ' + fmt(h / w.length) + ')' : '');
    var k = Math.min(3, Math.floor(w.length / 2));   // الأعلى والأقل من غير تكرار
    if (w.length >= 2) t += '\n⬆️ الأعلى: ' + line(w.slice(0, k)) + '\n⬇️ الأقل: ' + line(w.slice(-k).reverse());
    if (idle.length) t += '\n⏸️ مسجّلين عندك ومشتغلوش: ' + idle.length;
    t += '\n📅 إجمالي الشهر لحد دلوقتي: ' + fmt(mh) + ' ساعة';
    return t;
  };
  var head = '📊 سحبة يوم ' + date + '\n';
  var unreg = worked.filter(function (id) { return !(D0.info[id] || {}).reg; });
  var unregTxt = unreg.length ? '\n⚠️ في السحبة ومش متسجلين في إدارة طلبات: ' + unreg.length + ' مندوب\n' + unreg.slice(0, 25).join('، ') + (unreg.length > 25 ? ' …' : '') : '\n✅ كل مناديب السحبة متسجلين';
  if (!worked.length) return { sent: 0, empty: true };
  p.setProperty('chat:rep:' + date, new Date().toISOString());
  var all = Object.keys(D0.hrs), allReg = Object.keys(D0.info).filter(function (id) { return D0.info[id].reg; });
  users.forEach(function (u) {
    if (u.role !== 'viewer' || u.scopeType === 'ops' || u.scopeType === 'perf') { texts[u.id] = head + block(all, allReg) + unregTxt; return; }
    var allow = scopeAllow(u, C.rows), ids = Object.keys(allow);
    if (!ids.length) return;
    var regs = ids.filter(function (id) { return (D0.info[id] || {}).reg; });
    var b = block(ids, regs);
    if (b) texts[u.id] = head + b;
  });
  var n = await chatNotify(texts);
  return { sent: n, date: date };
}

/* =====================================================================================
 * v38: نظام الاستقطاب (التسويق) — نظام منفصل بواجهته (/recruit)، بس نفس قاعدة البيانات ونفس الحسابات ونفس الشات
 *  - المرشحين في جدول لوحده apache.rc_cand (صف لكل مرشح) عشان يكبر سنين من غير ما يتقل
 *  - السجلات (المسوقين / التحضير / التواصل / مسؤول التسويق) في kv: rcStaff — والبونص لكل زون في rcSettings — والتارجت في rcTargets
 *  - المراحل: att (الحضور) ← ps1 (بري سكريننج حضور) ← ho (التسليمات) ← ps2 (بري سكريننج استلام) ← done (اتعيّن ومستني ID) ← linked (اتربط بإيدي طلبات)
 *              4 أيام غياب = frz (الفريز)
 *  - الرسايل التلقائية بتروح «تنبيهات السيستم» في الشات (chatNotify) وفيها أزرار حضر / محضرش / استلم
 * ===================================================================================== */
var RC_SQL = `
create table if not exists apache.rc_cand (id bigserial primary key, stage text not null, nid text not null default '', phone text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(), done_on date, data jsonb not null);
create index if not exists rc_cand_stage_idx on apache.rc_cand (stage);
create index if not exists rc_cand_nid_idx on apache.rc_cand (nid);
create index if not exists rc_cand_done_idx on apache.rc_cand (done_on);
alter table apache.rc_cand enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on apache.rc_cand from anon, authenticated'; end if;
end $$;
`;
var RC_SUB = { rcMgr: 'mgr', rcMk: 'mk', rcPrep: 'prep', rcComm: 'comm' };
var RC_SUB_OF = { mgr: 'rcMgr', mk: 'rcMk', prep: 'rcPrep', comm: 'rcComm' };
var RC_SUB_LBL = { rcMgr: 'مسؤول التسويق', rcMk: 'مسوّق', rcPrep: 'مسؤول التحضير', rcComm: 'مسؤول التواصل' };
var RC_STAFF_T = { mk: 'مسوّق', prep: 'مسؤول تحضير', comm: 'مسؤول تواصل', mgr: 'مسؤول تسويق' };
var RC_REF_LBL = { mk: 'المسوّق', supervisor: 'مشرف', office: 'مكتب 4PL', areaManager: 'مدير مقر' };
var RC_STAGE_LBL = { att: 'مرحلة الحضور', ps1: 'بري سكريننج (الحضور)', ho: 'التسليمات', ps2: 'بري سكريننج (الاستلام)', done: 'اتعيّن — مستني ID', linked: 'اتعيّن واتربط بإيدي', frz: 'الفريز' };
var RC_STAGES = Object.keys(RC_STAGE_LBL);
var RC_ITEMS = ['البوتش', 'التيشيرت', 'الجاكيت', 'الخوذة'];
var RC_MAX_MISS = 4;
var RC_ENT = { supervisor: 1, office: 1, areaManager: 1 };
var RC_TGT_T = { mk: 1, supervisor: 1, office: 1, areaManager: 1 };
var RC_OUT = [];          // رسايل الطلب الحالي (بتتبعت بعد الحفظ)
var RC_TICK = 0, RC_CRON = 0;
var RC_LINK_BASE = 'https://apache-system.vercel.app/recruit/';

/* ---------- أدوات ---------- */
function rcT(v, max) { return String(v == null ? '' : v).replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x0660; }).replace(/[۰-۹]/g, function (d) { return d.charCodeAt(0) - 0x06F0; }).replace(/\s+/g, ' ').trim().slice(0, max || 300); }
function rcToday() { return cairoDate(new Date(), true); }
function rcAddDays(d, n) { var t = Date.parse(d + 'T12:00:00Z'); return new Date(t + n * 86400000).toISOString().slice(0, 10); }
function rcDays(a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000); }
function rcIsDate(d) { if (!DATE_RE.test(String(d))) return false; var t = new Date(d + 'T12:00:00Z'); return isFinite(t) && t.toISOString().slice(0, 10) === d; }
function rcNowTxt() { return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()); }
function rcHour() { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date())) % 24; }
function rcStaffList() { var l = colRead('rcStaff'); return Array.isArray(l) ? l.filter(isPlain) : []; }
function rcSettings() { var s = colRead('rcSettings'); return isPlain(s) ? s : {}; }
function rcTargetsAll() { var l = colRead('rcTargets'); return Array.isArray(l) ? l.filter(isPlain) : []; }
function rcPhone(v) {
  var d = rcT(v).replace(/\D/g, '');
  if (!d) return '';
  if (d.indexOf('0020') === 0) d = d.slice(4); else if (d.indexOf('20') === 0 && d.length === 12) d = d.slice(2);
  if (d.length === 10 && d.charAt(0) === '1') d = '0' + d;
  return d;
}
var RC_GOV = { '01': 1, '02': 1, '03': 1, '04': 1, '11': 1, '12': 1, '13': 1, '14': 1, '15': 1, '16': 1, '17': 1, '18': 1, '19': 1, '21': 1, '22': 1, '23': 1, '24': 1, '25': 1, '26': 1, '27': 1, '28': 1, '29': 1, '31': 1, '32': 1, '33': 1, '34': 1, '35': 1, '88': 1 };
// الرقم القومي المصري: [2/3] سنة شهر يوم (6) + كود المحافظة (2) + 4 + رقم تحقق — بيرجّع تاريخ الميلاد أو رسالة الغلط
function rcNid(v) {
  var d = rcT(v).replace(/\D/g, '');
  if (!/^[23]\d{13}$/.test(d)) return { err: 'الرقم القومي لازم يبقى 14 رقم ويبدأ بـ 2 أو 3' };
  var y = (d.charAt(0) === '2' ? 1900 : 2000) + Number(d.slice(1, 3)), bd = y + '-' + d.slice(3, 5) + '-' + d.slice(5, 7);
  if (!rcIsDate(bd)) return { err: 'تاريخ الميلاد اللي في الرقم القومي مش صحيح (اتأكد من الأرقام)' };
  if (!RC_GOV[d.slice(7, 9)]) return { err: 'كود المحافظة في الرقم القومي مش صحيح (الرقمين 8 و9)' };
  var age = rcDays(bd, rcToday()) / 365.25;
  if (age < 18) return { err: 'السن أقل من 18 سنة (حسب الرقم القومي)' };
  if (age > 65) return { err: 'السن أكبر من 65 سنة (حسب الرقم القومي) — اتأكد من الرقم' };
  return { v: d, birth: bd, age: Math.floor(age), male: Number(d.charAt(12)) % 2 === 1 };
}
function rcOrg() {
  var units = orgUnits(), out = { zones: [], hubs: [], sups: [], offices: [], ams: [] }, seenAm = {};
  units.forEach(function (u) {
    var nm = String(u.name || '').trim(); if (!nm) return;
    if (u.type === 'hub') { out.hubs.push({ name: nm, manager: String(u.manager || '').trim(), gov: String(u.governorate || '').trim() });
      var m = String(u.manager || '').trim(); if (m && !seenAm[nkey(m, 'areaManager')]) { seenAm[nkey(m, 'areaManager')] = 1; out.ams.push(m); } }
    else if (u.type === 'zone') out.zones.push({ name: nm, hub: String(u.hub || '').trim() });
    else if (u.type === 'supervisor') out.sups.push({ name: nm, zones: splitList(u.zones) });
    else if (u.type === 'office') out.offices.push({ name: nm, zones: splitList(u.zones), manager: String(u.manager || '').trim() });
  });
  var hk = {}; out.hubs.forEach(function (h) { hk[nkey(h.name, 'hub')] = h; });
  out.zones.forEach(function (z) { var h = hk[nkey(z.hub, 'hub')]; z.hubMgr = h ? h.manager : ''; z.gov = h ? h.gov : ''; if (h) z.hub = h.name; });
  return out;
}
function rcFindName(list, name, field) { var k = nkey(name, field); return list.filter(function (x) { return nkey(typeof x === 'string' ? x : x.name, field) === k; })[0]; }

/* ---------- مين الحساب ده في الاستقطاب ---------- */
function rcWho(me) {
  if (me.role === 'admin') return { r: 'admin', name: me.fullName || me.username };
  if (me.role === 'recruit') {
    var r = RC_SUB[me.scopeType]; if (!r) return { r: null };
    var st = rcStaffList().filter(function (x) { return x.type === r && nkey(x.name) === nkey(me.scopeName); })[0] || null;
    if (r !== 'mgr' && !st) return { r: null, why: 'حسابك مش مربوط باسم في سجلات الاستقطاب (ممكن الاسم اتمسح) — كلّم المدير' };
    return { r: r, staff: st, name: st ? st.name : me.scopeName };
  }
  if (me.role === 'viewer' && RC_ENT[me.scopeType] && me.scopeName && me.scopeName !== ALL_SCOPE) return { r: 'ent', type: me.scopeType, names: splitScope(me.scopeName), name: me.scopeName };
  return { r: null };
}
var rcBoss = function (W) { return W.r === 'admin' || W.r === 'mgr'; };

/* ---------- المستلمين للرسايل ---------- */
// ctx = { users, staff } (بيتبعت من الطلب أو من المراجعة اليومية)
function rcUsersOf(ctx, sub, names) {
  var keys = names ? names.map(function (n) { return nkey(n); }) : null;
  return ctx.users.filter(function (u) { return u.role === 'recruit' && RC_SUB[u.scopeType] === sub && (!keys || keys.indexOf(nkey(u.scopeName)) >= 0); }).map(function (u) { return Number(u.id); });
}
function rcPrepFor(ctx, hub) {
  var hk = nkey(hub, 'hub');
  var names = ctx.staff.filter(function (x) { return x.type === 'prep' && splitList(x.hubs).some(function (h) { return nkey(h, 'hub') === hk; }); }).map(function (x) { return x.name; });
  return names.length ? rcUsersOf(ctx, 'prep', names) : [];
}
function rcMgrs(ctx) {
  var m = rcUsersOf(ctx, 'mgr');
  return m.length ? m : ctx.users.filter(function (u) { return u.role === 'admin'; }).map(function (u) { return Number(u.id); });
}
function rcMkUser(ctx, c) {
  var st = ctx.staff.filter(function (x) { return x.type === 'mk' && String(x.id) === String(c.mkId); })[0];
  return st ? rcUsersOf(ctx, 'mk', [st.name]) : [];
}
function rcPush(out, ids, text) { ids = (ids || []).filter(function (id, i, a) { return id && a.indexOf(id) === i; }); if (ids.length && text) out.push({ ids: ids, text: text }); }
async function rcSend(list) {
  for (var i = 0; i < list.length; i++) {
    var t = {}; list[i].ids.forEach(function (id) { t[id] = list[i].text; });
    try { await chatNotify(t); } catch (e) { console.error('rc notify', e); }
  }
}

/* ---------- نص الرسالة ---------- */
function rcRefTxt(c) { return (RC_REF_LBL[c.refType] || '') + (c.refType === 'mk' ? ' — ' + (c.mkName || '') : c.refName ? ' — ' + c.refName : ''); }
function rcCard(c) {
  var L = [];
  L.push('👤 ' + c.nameAr + (c.nameEn ? ' (' + c.nameEn + ')' : ''));
  L.push('🪪 الرقم القومي: ' + c.nid);
  L.push('📞 ' + c.phone + (c.phone2 ? ' — بديل: ' + c.phone2 : ''));
  L.push('🏠 السكن: ' + c.addr);
  L.push('📄 عنوان البطاقة: ' + c.nidAddr);
  L.push('📍 الزون: ' + c.zone + ' — المقر: ' + (c.hub || '—') + (c.hubMgr ? ' — مدير المقر: ' + c.hubMgr : ''));
  L.push('🤝 الترشيح: ' + rcRefTxt(c));
  L.push('🎁 بونص المندوب: ' + (c.bonus ? 'نعم — ' + c.bonusAmt + ' ج' : 'لا'));
  L.push('⏱️ الساعات اليومية المتفق عليها: ' + c.hours);
  if (c.mkName && c.refType !== 'mk') L.push('🧑‍💼 المسوّق: ' + c.mkName + (c.shift ? ' (' + c.shift + ')' : ''));
  if (c.notes) L.push('📝 ملاحظات: ' + c.notes);
  return L.join('\n');
}
function rcShort(c) { return c.nameAr + ' — ' + c.phone + ' — ' + c.zone; }
function rcLog(c, by, t) { c.log = Array.isArray(c.log) ? c.log : []; c.log.push({ at: new Date().toISOString(), by: by, t: t }); if (c.log.length > 60) c.log = c.log.slice(-60); }

/* ---------- الجدول ---------- */
function rcRow(r) { var c = JSON.parse(r.d); c.id = Number(r.id); c.stage = r.stage; return c; }
async function rcGet(id, lock) {
  id = Number(id); if (!(id > 0)) fail('مرشح غير معروف');
  var r = lock ? await S.db`select id, stage, data::text as d from apache.rc_cand where id = ${id} for update` : await S.db`select id, stage, data::text as d from apache.rc_cand where id = ${id}`;
  if (!r.length) fail('المرشح ده مش موجود (ممكن يكون اتمسح) — حدّث الصفحة');
  return rcRow(r[0]);
}
async function rcPut(c) {
  var o = {}; Object.keys(c).forEach(function (k) { if (k !== 'id') o[k] = c[k]; });
  var txt = JSON.stringify(o);
  await S.db`update apache.rc_cand set stage = ${c.stage}, nid = ${c.nid || ''}, phone = ${c.phone || ''}, done_on = ${c.doneOn || null}, updated_at = now(), data = ${txt}::text::jsonb where id = ${c.id}`;
}
function rcCanSee(W, c) {
  if (W.r === 'admin' || W.r === 'mgr' || W.r === 'comm') return true;
  if (W.r === 'mk') return String(c.mkId) === String(W.staff.id);
  if (W.r === 'prep') { var hk = nkey(c.hub, 'hub'); return splitList(W.staff.hubs).some(function (h) { return nkey(h, 'hub') === hk; }); }
  if (W.r === 'ent') return c.refType === W.type && W.names.some(function (n) { return nkey(n, W.type) === nkey(c.refName, W.type); });
  return false;
}
function rcPublic(W, c) {
  if (W.r !== 'ent') return c;
  return { id: c.id, stage: c.stage, nameAr: c.nameAr, nameEn: c.nameEn, zone: c.zone, hub: c.hub, refType: c.refType, refName: c.refName, lec: c.lec, createdOn: c.createdOn, doneOn: c.doneOn, linkedId: c.linkedId, miss: c.miss };
}

/* ---------- تنظيف بيانات المرشح والتأكد منها ---------- */
var RC_AR_RE = /^[ء-ي٠-٩ ]+$/, RC_EN_RE = /^[A-Za-z][A-Za-z .'-]*$/;
function rcClean(W, x, old) {
  x = isPlain(x) ? x : {};
  var today = rcToday(), c = old ? JSON.parse(JSON.stringify(old)) : {};
  var lec = rcT(x.lec, 10);
  if (!rcIsDate(lec)) fail('اختار تاريخ المحاضرة');
  if (!old || lec !== old.lec) {
    if (rcDays(today, lec) > 60) fail('تاريخ المحاضرة بعيد أوي (أكتر من شهرين)');
    if (rcDays(lec, today) > 7) fail('تاريخ المحاضرة فات عليه أكتر من أسبوع — اختار تاريخ المحاضرة الجاية');
  }
  var nameAr = rcT(x.nameAr, 120).replace(/[ـ]/g, '');
  if (!nameAr) fail('اكتب اسم المندوب بالعربي');
  if (!RC_AR_RE.test(nameAr)) fail('اسم المندوب بالعربي لازم يبقى حروف عربي بس');
  if (nameAr.split(' ').length < 3) fail('اكتب اسم المندوب ثلاثي على الأقل (زي البطاقة)');
  var nameEn = rcT(x.nameEn, 120).replace(/\b([a-z])/g, function (m) { return m.toUpperCase(); });
  if (!nameEn) fail('الاسم بالإنجليزي فاضي');
  if (!RC_EN_RE.test(nameEn)) fail('الاسم بالإنجليزي لازم يبقى حروف إنجليزي بس');
  if (nameEn.split(' ').length < 3) fail('الاسم بالإنجليزي لازم يبقى ثلاثي على الأقل');
  var n = rcNid(x.nid); if (n.err) fail(n.err);
  var phone = rcPhone(x.phone), phone2 = rcPhone(x.phone2);
  if (!/^01[0125]\d{8}$/.test(phone)) fail('رقم التليفون لازم يبقى 11 رقم ويبدأ بـ 010 أو 011 أو 012 أو 015');
  if (phone2 && !/^01[0125]\d{8}$/.test(phone2)) fail('الرقم البديل لازم يبقى 11 رقم ويبدأ بـ 010 أو 011 أو 012 أو 015 (أو سيبه فاضي)');
  if (phone2 && phone2 === phone) fail('الرقم البديل نفس رقم التليفون — اكتب رقم تاني أو سيبه فاضي');
  var addr = rcT(x.addr, 250), nidAddr = rcT(x.nidAddr, 250);
  if (addr.length < 5) fail('اكتب عنوان محل الإقامة بالتفصيل');
  if (nidAddr.length < 5) fail('اكتب العنوان المسجل في البطاقة');
  var org = rcOrg(), z = rcFindName(org.zones, x.zone, 'zone');
  if (!z) fail('اختار الزون من القايمة');
  if (!z.hub) fail('الزون «' + z.name + '» مش مربوط بمقر في إدارة طلبات — اربطه الأول');
  var refType = String(x.refType || ''), refName = '', mkId = '', mkName = '', shift = '';
  var mks = rcStaffList().filter(function (s) { return s.type === 'mk'; });
  if (W.r === 'mk') { mkId = String(W.staff.id); mkName = W.staff.name; shift = W.staff.shift || ''; }
  else if (x.mkId) { var m = mks.filter(function (s) { return String(s.id) === String(x.mkId); })[0]; if (!m) fail('المسوّق اللي اخترته مش موجود'); mkId = String(m.id); mkName = m.name; shift = m.shift || ''; }
  else if (old && old.mkId && !('mkId' in x)) { mkId = old.mkId; mkName = old.mkName; shift = old.shift; }
  if (!RC_REF_LBL[refType]) fail('اختار مين اللي رشّح المندوب');
  if (refType === 'mk') { if (!mkId) fail('اختار المسوّق اللي جاب المندوب'); refName = mkName; }
  else {
    var lst = refType === 'supervisor' ? org.sups : refType === 'office' ? org.offices : org.ams, hit = rcFindName(lst, x.refName, refType);
    if (!hit) fail('اختار اسم ال' + RC_REF_LBL[refType] + ' من القايمة');
    refName = typeof hit === 'string' ? hit : hit.name;
  }
  var bonus = refType === 'mk' && (x.bonus === true || x.bonus === 'yes' || x.bonus === 'نعم'), bonusAmt = 0;
  if (bonus) { bonusAmt = Number(rcT(x.bonusAmt)); if (!(bonusAmt > 0) || bonusAmt > 100000) fail('اكتب قيمة البونص (رقم أكبر من صفر)'); bonusAmt = Math.round(bonusAmt); }
  var hours = Number(rcT(x.hours));
  if (!(hours >= 1 && hours <= 16)) fail('عدد الساعات اليومية المتفق عليها لازم يبقى من 1 لـ 16');
  Object.assign(c, { lec: lec, nameAr: nameAr, nameEn: nameEn, nid: n.v, birth: n.birth, phone: phone, phone2: phone2, addr: addr, nidAddr: nidAddr,
    zone: z.name, hub: z.hub, hubMgr: z.hubMgr || '', gov: z.gov || '', refType: refType, refName: refName, mkId: mkId, mkName: mkName, shift: shift,
    bonus: bonus, bonusAmt: bonusAmt, hours: Math.round(hours * 2) / 2, notes: rcT(x.notes, 500) });
  return c;
}
// الرقم القومي/التليفون متكرر؟ (في المرشحين أو في إدارة طلبات)
async function rcDupCheck(c, selfId) {
  var LEFT = /اقال|إقال|مفصول|terminat|fired|left/i;
  var cs = colRead('couriers'), hit = Array.isArray(cs) ? cs.filter(function (k) { return isPlain(k) && String(k.nationalId || '') === c.nid; })[0] : null;
  if (hit && !LEFT.test(String(hit.status || ''))) fail('الرقم القومي ده لمندوب شغال فعلاً في إدارة طلبات (إيدي ' + hit.id + ' — ' + (hit.name || '') + ')');
  var r = await S.db`select id, stage, data->>'nameAr' as n, data->>'mkName' as m from apache.rc_cand where (nid = ${c.nid} or phone = ${c.phone}) and id <> ${selfId || 0} and stage <> 'linked' limit 1`;
  if (r.length) {
    var x = r[0];
    fail('المندوب ده متسجل قبل كده كمرشح: ' + x.n + ' — ' + (RC_STAGE_LBL[x.stage] || x.stage) + (x.m ? ' — المسوّق: ' + x.m : '') + (x.stage === 'frz' ? ' (رجّعه من قايمة الفريز بدل ما تضيفه تاني)' : ''));
  }
  return hit ? 'ملحوظة: الرقم القومي ده كان لمندوب قديم متسجل إقالة (إيدي ' + hit.id + ')' : '';
}

/* ---------- الرسايل حسب المرحلة ---------- */
function rcCtx() { return { users: readUsers(), staff: rcStaffList() }; }
function rcAskAtt(c, late) {
  return '📋 تأكيد حضور المحاضرة' + (late ? ' (متأخر في التأكيد)' : '') + '\n' + rcShort(c) + '\n📅 يوم المحاضرة: ' + c.attDate + (c.miss ? '\n⚠️ غاب قبل كده ' + c.miss + ' ' + (c.miss === 1 ? 'يوم' : 'أيام') + ' — فاضل ' + (RC_MAX_MISS - c.miss) + ' وبعدها يتحول للفريز' : '') + '\nالمندوب حضر المحاضرة؟\n⟦rc:' + c.id + ':att⟧';
}
function rcAskHo(c) { return '📦 تسليم مرفقات العمل النهارده\n' + rcShort(c) + '\n🕒 الميعاد: ' + rcHoTxt(c.hoAt) + '\n🧰 ' + (c.items || RC_ITEMS).join(' — ') + '\nلما المندوب يستلم دوس «استلم»\n⟦rc:' + c.id + ':ho⟧'; }
function rcHoTxt(v) { var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(v || '')); if (!m) return String(v || '—'); var h = +m[2], ap = h < 12 ? 'ص' : 'م'; h = h % 12 || 12; return m[1] + ' الساعة ' + h + ':' + m[3] + ' ' + ap; }

/* ---------- v38: الأوتوميشن المجدول (عام لكل الأنظمة) ----------
   Supabase Cron بيكلّم /api/cron كل 15 دقيقة (حتى لو محدش فاتح السيستم). كل نظام بيضيف شغلانته هنا:
   { name, fn } — الشغلانة نفسها مسؤولة تعرف ميعادها جه ولا لأ، وتبعت رسايلها بـ chatNotify (تنبيهات السيستم في الشات).
   نظام HR (أو أي نظام جاي) يضيف سطر في CRON_JOBS بس. */
var CRON_JOBS = [
  { name: 'recruit', label: 'الاستقطاب: تأكيد الحضور والتسليمات + ملخص الصبح', fn: function () { return rcTick(); } }
];
async function cronRun() {
  var out = [];
  for (var i = 0; i < CRON_JOBS.length; i++) {
    var j = CRON_JOBS[i];
    try { await j.fn(); out.push(j.name); } catch (e) { console.error('cron ' + j.name, e); out.push(j.name + ': ' + String((e && e.message) || e)); }
  }
  try { await sql`insert into apache.meta (key, value) values ('cron:last', ${new Date().toISOString()}) on conflict (key) do update set value = excluded.value`; } catch (e) {}
  return out;
}
/* ---------- المراجعة اليومية (رسايل التأكيد كل يوم) — بتشتغل لوحدها مع أي طلب، مرة كل 10 دقايق بالكتير ---------- */
function rcTickMaybe() { if (Date.now() - RC_TICK < 10 * 60 * 1000) return; RC_TICK = Date.now(); later(cronRun()); }   // احتياطي: لو الـ Cron مش متظبط، أي استخدام للسيستم بيشغّل الأوتوميشن
async function rcTick() {
  var hr = rcHour(); if (hr < 8 || hr >= 23) return;    // من 8 الصبح لـ 11 بالليل بس
  var today = rcToday(), out = [];
  await sql.begin(async function (tx) {
    await tx`select pg_advisory_xact_lock(84211022)`;
    var rows = await tx`select id, stage, data::text as d from apache.rc_cand where stage in ('att', 'ho')`;
    if (!rows.length) return;
    var users = (await tx`select id, role, scope_type, scope_name from apache.users`).map(function (u) { return { id: Number(u.id), role: u.role, scopeType: u.scope_type || '', scopeName: u.scope_name || '' }; });
    var sv = await tx`select value::text as v from apache.kv where name = 'rcStaff'`, staff = [];
    try { staff = sv.length ? (JSON.parse(sv[0].v) || []).filter(isPlain) : []; } catch (e) {}
    var ctx = { users: users, staff: staff };
    for (var i = 0; i < rows.length; i++) {
      var c = rcRow(rows[i]), ch = false;
      if (c.stage === 'att' && c.attDate && c.attDate <= today && c.lastAsk !== today) {
        var to = rcPrepFor(ctx, c.hub); if (!to.length) to = rcMgrs(ctx);
        rcPush(out, to, rcAskAtt(c, c.attDate < today)); c.lastAsk = today; ch = true;
      }
      if (c.stage === 'ho' && c.hoAt && String(c.hoAt).slice(0, 10) <= today && c.lastHoAsk !== today) {
        var to2 = rcPrepFor(ctx, c.hub); if (!to2.length) to2 = rcMgrs(ctx);
        rcPush(out, to2, rcAskHo(c)); c.lastHoAsk = today; ch = true;
      }
      if (ch) { var o = {}; Object.keys(c).forEach(function (k) { if (k !== 'id') o[k] = c[k]; }); await tx`update apache.rc_cand set data = ${JSON.stringify(o)}::text::jsonb where id = ${c.id}`; }
    }
    // ملخص الصبح لمسؤول التسويق (مرة واحدة في اليوم بعد 9): المتأخرين والفريز والتسليمات
    if (hr >= 9) {
      var mk = await tx`select value from apache.meta where key = 'rc:sum'`;
      if (!mk.length || mk[0].value !== today) {
        await tx`insert into apache.meta (key, value) values ('rc:sum', ${today}) on conflict (key) do update set value = excluded.value`;
        var all = rows.map(rcRow), cnt = function (f) { return all.filter(f).length; };
        var fz = await tx`select count(*)::int as n from apache.rc_cand where stage = 'frz' and data->>'frzOn' = ${rcAddDays(today, -1)}`;
        var ps = await tx`select stage, count(*)::int as n from apache.rc_cand where stage in ('ps1','ps2','done') group by stage`, psn = {}; ps.forEach(function (r) { psn[r.stage] = r.n; });
        var lines = ['☀️ ملخص الاستقطاب — ' + today,
          '📋 مرحلة الحضور: ' + cnt(function (c) { return c.stage === 'att'; }) + ' (محاضرة النهارده: ' + cnt(function (c) { return c.stage === 'att' && c.attDate === today; }) + ')',
          '⏰ متأخرين يوم: ' + cnt(function (c) { return c.stage === 'att' && c.miss === 1; }) + ' — يومين: ' + cnt(function (c) { return c.stage === 'att' && c.miss === 2; }) + ' — 3 أيام: ' + cnt(function (c) { return c.stage === 'att' && c.miss === 3; }),
          '❓ مستنيين تأكيد حضور من أيام فاتت: ' + cnt(function (c) { return c.stage === 'att' && c.attDate < today; }),
          '🧊 اتحولوا للفريز امبارح: ' + (fz[0] ? fz[0].n : 0),
          '📞 بري سكريننج: ' + ((psn.ps1 || 0) + (psn.ps2 || 0)) + ' — 📦 تسليمات النهارده: ' + cnt(function (c) { return c.stage === 'ho' && String(c.hoAt || '').slice(0, 10) === today; }) + ' — ✅ مستنيين إيدي: ' + (psn.done || 0),
          '🔗 ' + RC_LINK_BASE + 'home.html'];
        rcPush(out, rcMgrs(ctx), lines.join('\n'));
      }
    }
  });
  if (out.length) await rcSend(out);
}

/* ---------- المسارات ---------- */
async function rcRoute(me, key, d) {
  // إدارة طلبات (المتابعة): المستجدين اللي خلصوا تسليم ومستنيين إيدي طلبات
  if (key === 'GET /api/rc/newcomers') {
    if (me.role === 'viewer' || me.role === 'recruit') fail('مش مسموح');
    var nr = await S.db`select id, stage, data::text as d from apache.rc_cand where stage = 'done' order by done_on, id`;
    return { list: nr.map(rcRow), today: rcToday() };
  }
  if (key === 'POST /api/rc/link') { if (me.role === 'viewer' || me.role === 'recruit') fail('مش مسموح'); requireEditor(me); return rcLink(me, d); }

  var W = rcWho(me);
  if (!W.r) fail(W.why || 'حسابك مش ليه صلاحية على نظام الاستقطاب');
  var who = (W.name || me.username) + (W.r === 'admin' ? ' (المدير)' : '');
  var ctx = rcCtx();

  if (key === 'GET /api/rc/boot') {
    var org = rcOrg(), st = rcStaffList();
    return { me: { r: W.r, name: W.name || '', staffId: W.staff ? W.staff.id : '', shift: W.staff ? W.staff.shift || '' : '', hubs: W.staff ? splitList(W.staff.hubs) : [], type: W.type || '', names: W.names || [] },
      staff: W.r === 'ent' ? [] : st, org: W.r === 'ent' ? { zones: [], hubs: [], sups: [], offices: [], ams: [] } : org,
      settings: rcSettings(), items: RC_ITEMS, maxMiss: RC_MAX_MISS, today: rcToday(), stages: RC_STAGE_LBL, ver: SERVER_VER, cronLast: props().getProperty('cron:last') || '' };
  }
  if (key === 'GET /api/rc/list') {
    var rows = d.all && rcBoss(W) ? await S.db`select id, stage, data::text as d from apache.rc_cand order by id desc`
      : await S.db`select id, stage, data::text as d from apache.rc_cand where stage <> 'linked' or updated_at > now() - interval '62 days' order by id desc`;
    return { list: rows.map(rcRow).filter(function (c) { return rcCanSee(W, c); }).map(function (c) { return rcPublic(W, c); }), today: rcToday() };
  }
  if (key === 'GET /api/rc/perf') return rcPerf(W, d);
  if (W.r === 'ent') fail('حسابك للعرض بس');

  if (key === 'POST /api/rc/add') {
    if (!(rcBoss(W) || W.r === 'mk')) fail('إضافة المرشحين للمسوقين ومسؤول التسويق بس');
    var c = rcClean(W, d.c, null);
    var note = await rcDupCheck(c, 0);
    var today = rcToday();
    Object.assign(c, { stage: 'att', miss: 0, warn: 0, attDate: c.lec, lastAsk: '', createdOn: today, createdBy: who, createdById: me.id, items: RC_ITEMS.slice(), log: [] });
    rcLog(c, who, 'سجّل المرشح — محاضرة يوم ' + c.lec);
    var ins = await S.db`insert into apache.rc_cand (stage, nid, phone, data) values ('att', ${c.nid}, ${c.phone}, ${JSON.stringify(c)}::text::jsonb) returning id`;
    c.id = Number(ins[0].id);
    var prep = rcPrepFor(ctx, c.hub), warnTxt = '';
    if (!prep.length) { warnTxt = 'مفيش مسؤول تحضير بحساب ماسك مقر «' + c.hub + '» — الرسالة راحت لمسؤول التسويق. سجّله من «السجلات».'; prep = rcMgrs(ctx); }
    rcPush(RC_OUT, prep, '🆕 مرشح جديد — محاضرة يوم ' + c.lec + '\n' + rcCard(c) + '\n\nهيوصلك تأكيد الحضور يوم المحاضرة.');
    if (c.attDate <= today) { c.lastAsk = today; rcPush(RC_OUT, prep, rcAskAtt(c, false)); await rcPut(c); }
    return { success: true, id: c.id, note: note, warn: warnTxt };
  }
  if (key === 'POST /api/rc/edit') {
    var e = await rcGet(d.id, true);
    if (!rcCanSee(W, e)) fail('مش مسموحلك بالمرشح ده');
    if (!(rcBoss(W) || (W.r === 'mk' && (e.stage === 'att' || e.stage === 'frz')))) fail('التعديل لمسؤول التسويق (والمسوّق قبل ما المندوب يحضر)');
    if (e.stage === 'linked') fail('المندوب ده اتربط بإيدي في إدارة طلبات — عدّل بياناته من هناك');
    var oldHub = e.hub, n2 = rcClean(W, d.c, e);
    await rcDupCheck(n2, e.id);
    if (n2.stage === 'att' && n2.lec !== e.lec) { n2.attDate = n2.lec; n2.lastAsk = ''; }
    rcLog(n2, who, 'عدّل البيانات');
    await rcPut(n2);
    if (nkey(oldHub, 'hub') !== nkey(n2.hub, 'hub') && (n2.stage === 'att' || n2.stage === 'ho')) rcPush(RC_OUT, rcPrepFor(ctx, n2.hub), '🔁 مرشح اتنقل لمقرك\n' + rcCard(n2) + '\n📅 المحاضرة: ' + n2.attDate);
    return { success: true };
  }
  if (key === 'POST /api/rc/del') {
    if (!rcBoss(W)) fail('المسح لمسؤول التسويق بس');
    var dl = await rcGet(d.id, true);
    if (dl.stage === 'linked') fail('المندوب ده اتعيّن واتربط بإيدي — مينفعش يتمسح من هنا');
    await S.db`delete from apache.rc_cand where id = ${dl.id}`;
    auditAdd([[new Date().toISOString(), AUDIT_BY, 'الاستقطاب: مسح مرشح', '', '', JSON.stringify({ 'الاسم': dl.nameAr, 'الرقم القومي': dl.nid, 'المرحلة': RC_STAGE_LBL[dl.stage] })]]);
    return { success: true };
  }
  if (key === 'POST /api/rc/act') return rcAct(me, W, who, ctx, d);
  if (key === 'POST /api/rc/staff') { if (!rcBoss(W)) fail('السجلات لمسؤول التسويق والمدير بس'); return rcStaffSave(d); }
  if (key === 'POST /api/rc/settings') { if (!rcBoss(W)) fail('الإعدادات لمسؤول التسويق والمدير بس'); return rcSettingsSave(d); }
  if (key === 'POST /api/rc/targets') { if (!rcBoss(W)) fail('التارجت لمسؤول التسويق والمدير بس'); return rcTargetsSave(d); }
  if (key === 'GET /api/rc/targets') { if (!rcBoss(W)) fail('التارجت لمسؤول التسويق والمدير بس'); var tm = rcT(d.month, 7); return { month: tm, rows: rcTargetsAll().filter(function (t) { return t.month === tm; }), months: rcTargetsAll().map(function (t) { return t.month; }).filter(function (m, i, x) { return x.indexOf(m) === i; }).sort() }; }
  fail('غير موجود');
}

/* ---------- الأزرار (حضر / محضرش / استلم ...) ---------- */
async function rcAct(me, W, who, ctx, d) {
  var act = String(d.act || ''), c = await rcGet(d.id, true), today = rcToday();
  if (!rcCanSee(W, c)) fail('المرشح ده مش تبعك');
  var boss = rcBoss(W), prepOk = boss || W.r === 'prep', commOk = boss || W.r === 'comm';
  var done = function (msg) { return { success: true, stage: c.stage, msg: msg }; };
  var already = function () { fail('المرشح ده مبقاش في المرحلة دي (حالته دلوقتي: ' + (RC_STAGE_LBL[c.stage] || c.stage) + ') — حدّث الصفحة'); };
  var prep = function () { var p = rcPrepFor(ctx, c.hub); return p.length ? p : rcMgrs(ctx); };
  var comm = function () { var p = rcUsersOf(ctx, 'comm'); return p.length ? p : rcMgrs(ctx); };

  if (act === 'att1' || act === 'att0') {   // مسؤول التحضير: حضر / محضرش المحاضرة
    if (!prepOk) fail('تأكيد الحضور لمسؤول التحضير');
    if (c.stage !== 'att') already();
    if (c.attDate > today) fail('لسه يوم المحاضرة مجاش (' + c.attDate + ')');
    if (act === 'att1') {
      c.stage = 'ps1'; c.attOn = today; rcLog(c, who, 'حضر المحاضرة يوم ' + c.attDate);
      await rcPut(c);
      rcPush(RC_OUT, comm(), '📞 بري سكريننج — مرشح حضر المحاضرة (حسب مسؤول التحضير)\n' + rcShort(c) + '\nكلّمه واتأكد إنه حضر فعلاً، وخد منه ميعاد استلام مرفقات العمل.\n⟦rc:' + c.id + '⟧');
      return done('اتسجل إنه حضر ✅ — اتحول لمسؤول التواصل يتأكد');
    }
    c.miss = (Number(c.miss) || 0) + 1; rcLog(c, who, 'محضرش محاضرة يوم ' + c.attDate + ' (غياب رقم ' + c.miss + ')');
    if (c.miss >= RC_MAX_MISS) {
      c.stage = 'frz'; c.frzOn = today; rcLog(c, 'السيستم', 'اتحول للفريز بعد ' + RC_MAX_MISS + ' أيام غياب');
      await rcPut(c);
      rcPush(RC_OUT, rcMgrs(ctx).concat(rcMkUser(ctx, c)), '🧊 مرشح اتحول للفريز (غاب ' + RC_MAX_MISS + ' أيام)\n' + rcShort(c) + '\nالمسوّق: ' + (c.mkName || '—'));
      return done('غاب ' + RC_MAX_MISS + ' أيام — اتحول للفريز 🧊');
    }
    c.attDate = rcAddDays(c.attDate < today ? today : c.attDate, 1); c.lastAsk = '';
    await rcPut(c);
    rcPush(RC_OUT, rcMkUser(ctx, c), '⚠️ المرشح ' + rcShort(c) + ' محضرش المحاضرة (غياب ' + c.miss + ' من ' + RC_MAX_MISS + '). كلّمه يحضر يوم ' + c.attDate + '.');
    return done('اتسجل غياب (' + c.miss + ' من ' + RC_MAX_MISS + ') — هيوصلك تأكيد تاني يوم ' + c.attDate);
  }
  if (act === 'ps1ok') {   // مسؤول التواصل: اتأكد إنه حضر + ميعاد الاستلام
    if (!commOk) fail('البري سكريننج لمسؤول التواصل');
    if (c.stage !== 'ps1') already();
    var at = rcT(d.hoAt, 16);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at) || !rcIsDate(at.slice(0, 10))) fail('اختار تاريخ ووقت التسليم اللي اتفقت عليه مع المندوب');
    if (at.slice(0, 10) < today) fail('ميعاد التسليم لازم يبقى النهارده أو بعد كده');
    if (rcDays(today, at.slice(0, 10)) > 30) fail('ميعاد التسليم بعيد أوي');
    var items = Array.isArray(d.items) ? d.items.filter(function (x) { return RC_ITEMS.indexOf(x) >= 0; }) : RC_ITEMS.slice();
    if (!items.length) fail('اختار مرفقات العمل اللي هيستلمها');
    c.stage = 'ho'; c.hoAt = at; c.items = items; c.ps1On = today; c.lastHoAsk = ''; c.ps1Note = rcT(d.note, 300);
    rcLog(c, who, 'أكد الحضور بالتليفون — ميعاد التسليم ' + rcHoTxt(at));
    var ask = at.slice(0, 10) <= today; if (ask) c.lastHoAsk = today;
    await rcPut(c);
    rcPush(RC_OUT, prep(), '📦 تسليم جديد — مسؤول التواصل أكد الحضور\n' + rcCard(c) + '\n\n🕒 ميعاد التسليم: ' + rcHoTxt(at) + '\n🧰 مرفقات العمل: ' + items.join(' — ') + (c.ps1Note ? '\n📝 ' + c.ps1Note : '') + (ask ? '\nلما المندوب يستلم دوس «استلم»\n⟦rc:' + c.id + ':ho⟧' : '\nهيوصلك تذكير يوم التسليم.'));
    return done('اتحول لقايمة التسليمات 📦 واتبعت لمسؤول التحضير');
  }
  if (act === 'ps1no') {   // مسؤول التواصل: طلع محضرش
    if (!commOk) fail('البري سكريننج لمسؤول التواصل');
    if (c.stage !== 'ps1') already();
    c.warn = (Number(c.warn) || 0) + 1; c.miss = (Number(c.miss) || 0) + 1;
    rcLog(c, who, 'كلّمه وطلع محضرش المحاضرة — تحذير لمسؤول التحضير');
    var wtxt = '⚠️ تحذير: انت أكدت إن المرشح حضر المحاضرة، ومسؤول التواصل كلّمه وطلع محضرش.\n' + rcShort(c) + '\nمن فضلك اتأكد بنفسك قبل ما تدوس «حضر».';
    if (c.miss >= RC_MAX_MISS) { c.stage = 'frz'; c.frzOn = today; rcLog(c, 'السيستم', 'اتحول للفريز بعد ' + RC_MAX_MISS + ' أيام غياب'); }
    else { c.stage = 'att'; c.attDate = rcAddDays(today, 1); c.lastAsk = ''; }
    await rcPut(c);
    rcPush(RC_OUT, prep(), wtxt);
    rcPush(RC_OUT, rcMgrs(ctx), '⚠️ تحذير اتبعت لمسؤول التحضير (مقر ' + c.hub + '): أكد حضور ' + c.nameAr + ' وطلع محضرش.');
    return done(c.stage === 'frz' ? 'اتحول للفريز 🧊 واتبعت تحذير لمسؤول التحضير' : 'رجع لمرحلة الحضور (محاضرة يوم ' + c.attDate + ') واتبعت تحذير لمسؤول التحضير');
  }
  if (act === 'hoat') {    // تغيير ميعاد التسليم
    if (!commOk) fail('ميعاد التسليم لمسؤول التواصل');
    if (c.stage !== 'ho') already();
    var at2 = rcT(d.hoAt, 16);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at2) || !rcIsDate(at2.slice(0, 10)) || at2.slice(0, 10) < today) fail('اختار ميعاد تسليم صحيح (النهارده أو بعد كده)');
    c.hoAt = at2; c.lastHoAsk = ''; rcLog(c, who, 'غيّر ميعاد التسليم لـ ' + rcHoTxt(at2));
    await rcPut(c);
    rcPush(RC_OUT, prep(), '🔁 ميعاد التسليم اتغيّر\n' + rcShort(c) + '\n🕒 الميعاد الجديد: ' + rcHoTxt(at2));
    return done('الميعاد اتغيّر واتبعت لمسؤول التحضير');
  }
  if (act === 'ho1') {     // مسؤول التحضير: المندوب استلم
    if (!prepOk) fail('تأكيد الاستلام لمسؤول التحضير');
    if (c.stage !== 'ho') already();
    c.stage = 'ps2'; c.hoOn = today; rcLog(c, who, 'سلّم المرفقات للمندوب');
    await rcPut(c);
    rcPush(RC_OUT, comm(), '📞 بري سكريننج تاني — مسؤول التحضير بيقول المندوب استلم\n' + rcShort(c) + '\n🧰 ' + (c.items || []).join(' — ') + '\nكلّمه واتأكد إنه استلم.\n⟦rc:' + c.id + '⟧');
    return done('اتسجل إنه استلم ✅ — اتحول لمسؤول التواصل يتأكد');
  }
  if (act === 'ps2ok') {   // مسؤول التواصل: اتأكد إنه استلم ← اتعيّن ويروح لإدارة طلبات
    if (!commOk) fail('البري سكريننج لمسؤول التواصل');
    if (c.stage !== 'ps2') already();
    c.stage = 'done'; c.doneOn = today; rcLog(c, who, 'أكد الاستلام — اتعيّن ✅ واتحول لإدارة طلبات (مستجدين)');
    await rcPut(c);
    rcPush(RC_OUT, rcMgrs(ctx).concat(rcMkUser(ctx, c), prep()), '✅ تعيين جديد: ' + rcShort(c) + '\n🤝 ' + rcRefTxt(c) + '\nاتحول لقايمة «المستجدين» في إدارة طلبات لحد ما ياخد إيدي.');
    var ops = ctx.users.filter(function (u) { return u.role === 'admin' || u.role === 'user' || (u.role === 'custom' && permCan(u, 'couriers', 'e')); }).map(function (u) { return Number(u.id); });
    rcPush(RC_OUT, ops, '🆕 مستجد من الاستقطاب: ' + c.nameEn + ' (' + c.nameAr + ')\n📍 ' + c.zone + ' — ' + c.hub + '\nأول ما يظهر في السحبة اربطه بالإيدي بتاعه من «إدارة طلبات ← تنبيهات المناديب ← المستجدين».');
    return done('اتعيّن ✅ واتحول لإدارة طلبات');
  }
  if (act === 'ps2no') {   // مسؤول التواصل: مستلمش
    if (!commOk) fail('البري سكريننج لمسؤول التواصل');
    if (c.stage !== 'ps2') already();
    c.stage = 'ho'; c.warn = (Number(c.warn) || 0) + 1; c.lastHoAsk = ''; c.hoAt = today + 'T' + (String(c.hoAt || '').slice(11, 16) || '12:00');
    rcLog(c, who, 'كلّمه وطلع مستلمش — رجع للتسليمات وتحذير لمسؤول التحضير');
    await rcPut(c);
    rcPush(RC_OUT, prep(), '⚠️ تحذير: انت أكدت إن المندوب استلم، ومسؤول التواصل كلّمه وطلع مستلمش.\n' + rcShort(c) + '\nرجع لقايمة التسليمات — سلّمه واتأكد قبل ما تدوس «استلم».\n⟦rc:' + c.id + ':ho⟧');
    rcPush(RC_OUT, rcMgrs(ctx), '⚠️ تحذير اتبعت لمسؤول التحضير (مقر ' + c.hub + '): أكد استلام ' + c.nameAr + ' وطلع مستلمش.');
    return done('رجع لقايمة التسليمات واتبعت تحذير لمسؤول التحضير');
  }
  if (act === 'unfrz') {   // رجوع من الفريز بمحاضرة جديدة
    if (!(boss || (W.r === 'mk' && String(c.mkId) === String(W.staff.id)))) fail('الرجوع من الفريز لمسؤول التسويق أو المسوّق بتاعه');
    if (c.stage !== 'frz') already();
    var lec = rcT(d.lec, 10);
    if (!rcIsDate(lec) || lec < today || rcDays(today, lec) > 60) fail('اختار تاريخ محاضرة جديد (النهارده أو بعد كده)');
    c.stage = 'att'; c.lec = lec; c.attDate = lec; c.miss = 0; c.lastAsk = ''; delete c.frzOn;
    rcLog(c, who, 'رجّعه من الفريز — محاضرة جديدة يوم ' + lec);
    if (lec <= today) c.lastAsk = today;
    await rcPut(c);
    rcPush(RC_OUT, prep(), '🔁 مرشح راجع من الفريز — محاضرة يوم ' + lec + '\n' + rcCard(c) + (lec <= today ? '\n\n' + rcAskAtt(c, false) : ''));
    return done('رجع لمرحلة الحضور — محاضرة يوم ' + lec);
  }
  if (act === 'note') {
    var nt = rcT(d.note, 300); if (!nt) fail('اكتب الملاحظة');
    rcLog(c, who, '📝 ' + nt); await rcPut(c);
    return done('الملاحظة اتسجلت');
  }
  fail('أمر غير معروف');
}

/* ---------- الربط بإيدي طلبات (من إدارة طلبات) ---------- */
async function rcLink(me, d) {
  var c = await rcGet(d.id, true), id = rcT(d.courierId, 20).replace(/\s+/g, '');
  if (c.stage !== 'done') fail(c.stage === 'linked' ? 'المندوب ده اتربط قبل كده بالإيدي ' + c.linkedId : 'المندوب ده لسه مخلصش التسليم');
  if (!/^\d{3,12}$/.test(id)) fail('اكتب إيدي طلبات صحيح (أرقام بس)');
  var unitType = d.unitType === 'office' ? 'office' : 'supervisor', unitName = rcT(d.unitName, 200);
  var veh = d.vehicle === 'Bicycle' ? 'Bicycle' : d.vehicle === 'Bike' ? 'Bike' : '';
  if (!veh) fail('اختار المركبة (موتوسيكل Bike أو عجلة Bicycle)');
  var org = rcOrg(), lst = unitType === 'office' ? org.offices : org.sups, u = rcFindName(lst, unitName, unitType);
  if (!u) fail('اختار ال' + (unitType === 'office' ? 'مكتب' : 'مشرف') + ' من القايمة');
  if (!u.zones.some(function (z) { return nkey(z, 'zone') === nkey(c.zone, 'zone'); })) fail('«' + u.name + '» مش ماسك زون «' + c.zone + '» — اختار حد ماسك الزون أو غيّر زون المندوب في الاستقطاب');
  var cs = colRead('couriers'); if (!Array.isArray(cs)) cs = [];
  var nidHit = cs.filter(function (k) { return isPlain(k) && String(k.nationalId || '') === c.nid && String(k.id) !== id; })[0];
  if (nidHit && !/اقال|إقال|مفصول|terminat|fired|left/i.test(String(nidHit.status || ''))) fail('الرقم القومي ده متسجل لمندوب شغال تاني (إيدي ' + nidHit.id + ')');
  var S2 = buildStruct(), zi = zoneDerive(S2, c.zone) || { zone: c.zone, hub: c.hub, governorate: c.gov || '', areaManager: c.hubMgr || '', followUp: '' };
  var ex = cs.filter(function (k) { return isPlain(k) && String(k.id) === id; })[0];
  var rec = { id: id, name: c.nameEn, nameAr: c.nameAr, vehicle: veh, zone: zi.zone, hub: zi.hub, governorate: zi.governorate, areaManager: zi.areaManager, followUp: zi.followUp,
    supervisor: unitType === 'supervisor' ? u.name : '', office: unitType === 'office' ? u.name : '', phone: '20' + c.phone.slice(1), nationalId: c.nid, status: 'شغال',
    contractDate: c.doneOn || rcToday(), lastWorkDate: '', contractEnd: '', address: c.addr, nidAddress: c.nidAddr, phone2: c.phone2 ? '20' + c.phone2.slice(1) : '', recruitId: c.id };
  var merged = false;
  if (ex) {   // الإيدي موجود (اتضاف من التنبيهات مثلاً): بنكمّل الناقص بس ونسيب الموجود
    merged = true; var o = JSON.parse(JSON.stringify(ex));
    Object.keys(rec).forEach(function (k) { if (o[k] == null || String(o[k]).trim() === '') o[k] = rec[k]; });
    o.recruitId = c.id; if (!/اقال|إقال/.test(String(o.status || ''))) o.status = 'شغال';
    rec = o;
  }
  var r = patchCollection('couriers', { base: props().getProperty('v:couriers') || '0', upsert: [rec], remove: [] });
  if (r.stale) fail('حصل تعارض في الحفظ — حدّث الصفحة وجرب تاني');
  c.stage = 'linked'; c.linkedId = id; c.linkedOn = rcToday();
  rcLog(c, (me.fullName || me.username) + ' (إدارة طلبات)', 'اتربط بإيدي طلبات ' + id + (merged ? ' (كان متسجل — اتكمّلت بياناته)' : ''));
  await rcPut(c);
  var ctx = rcCtx();
  rcPush(RC_OUT, rcMgrs(ctx).concat(rcMkUser(ctx, c)), '🎉 ' + c.nameAr + ' نزل الشغل واتربط بإيدي طلبات ' + id + ' (' + (unitType === 'office' ? 'مكتب ' : 'المشرف ') + u.name + ').');
  return { success: true, merged: merged, id: id, msg: c.nameAr + (merged ? ' — اتكمّلت بيانات الإيدي ' : ' — اتسجل في المناديب بالإيدي ') + id };
}

/* ---------- السجلات (المسوقين / التحضير / التواصل / مسؤول التسويق) ---------- */
async function rcStaffSave(d) {
  var list = Array.isArray(d.list) ? d.list.slice(0, 500) : null;
  if (!list) fail('مفيش بيانات');
  var old = rcStaffList(), oldBy = {}, org = rcOrg(), used = {}, out = [];
  old.forEach(function (x) { oldBy[String(x.id)] = x; });
  list.forEach(function (x, i) {
    if (!isPlain(x)) return;
    var t = String(x.type || ''); if (!RC_STAFF_T[t]) fail('نوع غير معروف في السطر ' + (i + 1));
    var nm = rcT(x.name, 120); if (!nm) fail('الاسم فاضي (' + RC_STAFF_T[t] + ')');
    var k = t + '|' + nkey(nm); if (used[k]) fail('الاسم «' + nm + '» متكرر في ' + RC_STAFF_T[t]); used[k] = 1;
    var o = { id: String(x.id || '') || ('s' + Date.now().toString(36) + i + Math.random().toString(36).slice(2, 5)), type: t, name: nm, phone: rcPhone(x.phone) };
    if (x.hrId && /^[ab]:[\w.-]{1,60}$/.test(String(x.hrId))) o.hrId = String(x.hrId);   // v39: مربوط بموظف في الموارد البشرية
    if (o.phone && !/^01[0125]\d{8}$/.test(o.phone)) fail('رقم تليفون «' + nm + '» مش صحيح');
    if (t === 'mk') o.shift = rcT(x.shift) === 'ليلي' ? 'ليلي' : 'نهاري';
    if (t === 'prep') {
      var hs = splitList(x.hubs).map(function (h) { var hh = rcFindName(org.hubs, h, 'hub'); if (!hh) fail('المقر «' + h + '» مش متسجل في إدارة طلبات'); return hh.name; });
      if (!hs.length) fail('اختار مقر واحد على الأقل لمسؤول التحضير «' + nm + '»');
      o.hubs = hs.filter(function (h, j, a) { return a.indexOf(h) === j; });
    }
    if (oldBy[o.id] && oldBy[o.id].type !== t) o.id = 's' + Date.now().toString(36) + i;
    out.push(o);
  });
  // الحسابات المربوطة باسم اتمسح = مينفعش
  var users = readUsers(), byId = {}; out.forEach(function (o) { byId[o.id] = o; });
  var gone = old.filter(function (x) { return !byId[String(x.id)]; });
  gone.forEach(function (g) { if (g.type !== 'mgr' && users.some(function (u) { return u.role === 'recruit' && RC_SUB[u.scopeType] === g.type && nkey(u.scopeName) === nkey(g.name); })) fail('«' + g.name + '» ليه حساب دخول — امسح الحساب الأول أو غيّر اسمه بدل ما تمسحه'); });
  // تغيير الاسم بيسري في كل حتة: الحسابات + المرشحين + التارجت
  var ren = [];
  out.forEach(function (o) { var p = oldBy[o.id]; if (p && p.type === o.type && p.name !== o.name) ren.push({ t: o.type, id: o.id, from: p.name, to: o.name }); });
  if (ren.length) {
    var ch = false;
    users.forEach(function (u) { ren.forEach(function (r) { if (u.role === 'recruit' && RC_SUB[u.scopeType] === r.t && nkey(u.scopeName) === nkey(r.from)) { u.scopeName = r.to; ch = true; } }); });
    if (ch) writeUsers(users);
    var tg = rcTargetsAll(), tch = false;
    tg.forEach(function (x) { ren.forEach(function (r) { if (r.t === 'mk' && x.type === 'mk' && nkey(x.name) === nkey(r.from)) { x.name = r.to; tch = true; } }); });
    if (tch) { writeCollection('rcTargets', tg); bump('rcTargets'); }
    for (var i = 0; i < ren.length; i++) if (ren[i].t === 'mk') {
      await S.db`update apache.rc_cand set data = jsonb_set(jsonb_set(data, '{mkName}', to_jsonb(${ren[i].to}::text)), '{refName}', case when data->>'refType' = 'mk' then to_jsonb(${ren[i].to}::text) else data->'refName' end) where data->>'mkId' = ${ren[i].id}`;
    }
  }
  writeCollection('rcStaff', out); bump('rcStaff');
  return { success: true, list: out, renamed: ren.length };
}
function rcSettingsSave(d) {
  var zb = isPlain(d.zoneBonus) ? d.zoneBonus : {}, org = rcOrg(), out = {};
  Object.keys(zb).forEach(function (z) {
    var v = Number(rcT(zb[z])); if (!v) return;
    var zz = rcFindName(org.zones, z, 'zone'); if (!zz) fail('الزون «' + z + '» مش متسجل');
    if (!(v > 0 && v <= 100000)) fail('بونص زون «' + z + '» لازم يبقى رقم موجب');
    out[zz.name] = Math.round(v);
  });
  var s = rcSettings(); s.zoneBonus = out;
  writeCollection('rcSettings', s); bump('rcSettings');
  return { success: true, settings: s };
}
function rcTargetsSave(d) {
  var month = rcT(d.month, 7); if (!/^\d{4}-\d{2}$/.test(month)) fail('اختار الشهر');
  var rows = Array.isArray(d.rows) ? d.rows.slice(0, 1000) : [], org = rcOrg(), st = rcStaffList(), seen = {}, out = [];
  rows.forEach(function (x) {
    if (!isPlain(x)) return;
    var t = String(x.type || ''); if (!RC_TGT_T[t]) fail('نوع غير معروف');
    var hs = rcT(x.hires); if (hs === '') return;
    var hires = Number(hs);
    if (!(hires >= 0 && hires <= 10000) || Math.round(hires) !== hires) fail('التارجت لازم يبقى رقم صحيح (عدد تعيينات)');
    var lst = t === 'mk' ? st.filter(function (s) { return s.type === 'mk'; }) : t === 'supervisor' ? org.sups : t === 'office' ? org.offices : org.ams;
    var hit = rcFindName(lst, x.name, t); if (!hit) fail('«' + rcT(x.name) + '» مش متسجل (' + (t === 'mk' ? 'مسوّق' : RC_REF_LBL[t]) + ')');
    var nm = typeof hit === 'string' ? hit : hit.name, k = t + '|' + nkey(nm);
    if (seen[k]) return; seen[k] = 1;
    if (hires > 0) out.push({ month: month, type: t, name: nm, hires: hires });
  });
  var all = rcTargetsAll().filter(function (x) { return x.month !== month; }).concat(out);
  writeCollection('rcTargets', all); bump('rcTargets');
  return { success: true, n: out.length };
}

/* ---------- الأداء الشهري ---------- */
async function rcPerf(W, d) {
  var month = rcT(d.month, 7); if (!/^\d{4}-\d{2}$/.test(month)) month = rcToday().slice(0, 7);
  var a = month + '-01', b = rcAddDays(rcAddDays(a, 32).slice(0, 7) + '-01', 0);
  var rows = (await S.db`select id, stage, data::text as d from apache.rc_cand where (done_on >= ${a} and done_on < ${b}) or (data->>'createdOn' >= ${a} and data->>'createdOn' < ${b})`).map(rcRow);
  var zb = rcSettings().zoneBonus || {}, zbk = {}; Object.keys(zb).forEach(function (z) { zbk[nkey(z, 'zone')] = Number(zb[z]) || 0; });
  var staff = rcStaffList(), mkBy = {}; staff.forEach(function (s) { if (s.type === 'mk') mkBy[String(s.id)] = s; });
  var E = {}, ent = function (t, nm) { var k = t + '|' + nkey(nm, t); return E[k] || (E[k] = { type: t, name: nm, target: 0, hires: 0, bonus: 0, added: 0, att: 0, frz: 0, active: 0, zones: {} }); };
  var past = { att: 0, ps1: 1, ho: 2, ps2: 3, done: 4, linked: 4, frz: -1 };
  staff.forEach(function (s) { if (s.type === 'mk') ent('mk', s.name).shift = s.shift || ''; });
  rcTargetsAll().forEach(function (t) { if (t.month === month) ent(t.type, t.name).target = Number(t.hires) || 0; });
  var F = { added: 0, att: 0, ho: 0, hired: 0, frz: 0, active: 0 }, zones = {};
  rows.forEach(function (c) {
    var mk = c.mkId && mkBy[String(c.mkId)] ? mkBy[String(c.mkId)].name : c.mkName;
    var hired = c.doneOn && c.doneOn >= a && c.doneOn < b, created = c.createdOn >= a && c.createdOn < b;
    var refE = c.refType === 'mk' ? (mk ? ent('mk', mk) : null) : c.refName ? ent(c.refType, c.refName) : null;
    if (hired) {
      F.hired++;
      var bz = zbk[nkey(c.zone, 'zone')] || 0;
      if (refE) { refE.hires++; refE.bonus += bz; refE.zones[c.zone] = (refE.zones[c.zone] || 0) + 1; }
      var zk = c.zone; zones[zk] = zones[zk] || { zone: c.zone, hub: c.hub, hires: 0, bonus: 0 }; zones[zk].hires++; zones[zk].bonus += bz;
    }
    if (created) {
      F.added++;
      if ((past[c.stage] || 0) >= 1) F.att++;
      if ((past[c.stage] || 0) >= 2) F.ho++;
      if (c.stage === 'frz') F.frz++;
      if (c.stage === 'att' || c.stage === 'ps1' || c.stage === 'ho' || c.stage === 'ps2') F.active++;
      var me2 = mk ? ent('mk', mk) : null;
      if (me2) { me2.added++; if ((past[c.stage] || 0) >= 1) me2.att++; if (c.stage === 'frz') me2.frz++; if (past[c.stage] >= 0 && past[c.stage] < 4) me2.active++; }
    }
  });
  var list = Object.keys(E).map(function (k) { var e = E[k]; e.pct = e.target ? e.hires / e.target : null; e.zones = Object.keys(e.zones).map(function (z) { return z + ' (' + e.zones[z] + ')'; }).join('، '); return e; });
  // مين يشوف إيه
  if (W.r === 'ent') list = list.filter(function (e) { return e.type === W.type && W.names.some(function (n) { return nkey(n, W.type) === nkey(e.name, W.type); }); });
  else if (W.r === 'mk') list = list.filter(function (e) { return e.type === 'mk' && nkey(e.name) === nkey(W.staff.name); });
  var targetsSet = rcTargetsAll().some(function (t) { return t.month === month; });
  return { month: month, rows: list, funnel: W.r === 'ent' || W.r === 'mk' ? null : F, zones: W.r === 'ent' || W.r === 'mk' ? [] : Object.keys(zones).map(function (k) { return zones[k]; }),
    zoneBonus: zb, targetsSet: targetsSet, today: rcToday() };
}

/* ---------- تغيير اسم جهة في إدارة طلبات بيسري على الاستقطاب كمان ---------- */
async function rcOrgRename(d) {
  var ty = String(d.type || ''), from = String(d.from == null ? '' : d.from).trim(), to = String(d.to == null ? '' : d.to).trim().slice(0, 200), f = ORG_FIELD[ty];
  if (!f || !from || !to) return 0;
  var fk = nkey(from, f), same = function (v) { return v != null && String(v).trim() !== '' && nkey(v, f) === fk; }, n = 0;
  var rows = (await S.db`select id, stage, data::text as d from apache.rc_cand where stage <> 'linked'`).map(rcRow);
  for (var i = 0; i < rows.length; i++) {
    var c = rows[i], ch = false;
    if (ty === 'zone' && same(c.zone)) { c.zone = to; ch = true; }
    if (ty === 'hub' && same(c.hub)) { c.hub = to; ch = true; }
    if (ty === 'areaManager' && same(c.hubMgr)) { c.hubMgr = to; ch = true; }
    if (c.refType === ty && same(c.refName)) { c.refName = to; ch = true; }
    if (ch) { await rcPut(c); n++; }
  }
  var st = rcStaffList(), sch = false;
  if (ty === 'hub') st.forEach(function (s) { if (s.type === 'prep' && splitList(s.hubs).some(same)) { s.hubs = splitList(s.hubs).map(function (h) { return same(h) ? to : h; }); sch = true; } });
  if (sch) { writeCollection('rcStaff', st); bump('rcStaff'); }
  var tg = rcTargetsAll(), tch = false;
  tg.forEach(function (t) { if (t.type === ty && same(t.name)) { t.name = to; tch = true; } });
  if (tch) { writeCollection('rcTargets', tg); bump('rcTargets'); }
  if (ty === 'zone') { var s2 = rcSettings(), zb = s2.zoneBonus || {}, zch = false; Object.keys(zb).forEach(function (z) { if (same(z)) { zb[to] = zb[z]; delete zb[z]; zch = true; } }); if (zch) { writeCollection('rcSettings', s2); bump('rcSettings'); } }
  return n;
}


/* ================= v39: نظام الموارد البشرية (HR) =================
   نفس صفحات الموارد البشرية القديمة بالظبط، بس التخزين بقى هنا في Supabase بدل ملف data/apache-data.json على الجهاز.
   - نظامين منفصلين: a = الرسمي (المؤمَّن عليهم) ، b = النظام الثاني (غير المؤمَّن عليهم). كل واحد ليه بياناته لوحده.
   - مين يدخل: المدير (كله) + حساب «مخصص» اختارله المدير أقسام الموارد البشرية (والنظام الثاني لو مسموحله).
   - الصور (الصورة الشخصية والبطاقة) في Supabase Storage باكت خاص apache-hr، والمتصفح بياخد روابط مؤقتة بس.
   - كل حفظ بيحتفظ بآخر 15 نسخة قديمة (apache.hr_hist) للأمان.
   - الموظف المؤمَّن عليه مكانه النظام الرسمي، وغير المؤمَّن عليه مكانه النظام الثاني (بيتنقل لوحده زي الأول).
   - موظفين الموارد البشرية هم المصدر لفريق المتابعة وفريق التسويق: الاسم والتليفون بيتحدّثوا لوحدهم في إدارة طلبات ونظام الاستقطاب. */
var HR_SQL = `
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
`;
var HR_SECS = ['hrEmp', 'hrPay', 'hrExp', 'hrDoc', 'hrPol'];
var HR_BUCKET = 'apache-hr', HR_MAX_FILE = 10 * 1024 * 1024, HR_KEEP = 15, HR_LOCK = 84211039;
var HR_NAME_RE = /^[\w.-]{1,80}$/;
var HR_FILE_RE = /^[\w.-]{1,150}$/;
var HR_IMG_RE = /\.(jpe?g|png|webp|gif)$/i;
// كل مجموعة بيانات بتتكتب من أنهي قسم
var HR_COL = { employees: ['hrEmp', 'hrPay', 'hrDoc'], payrollCfg: ['hrPay', 'hrEmp'], reportRecipients: ['hrEmp'], empLists: ['hrEmp'],
  payMonths: ['hrPay'], hrxTpl: ['hrPay'], penCfg: ['hrPol'], rewCfg: ['hrPol'], companyInfo: ['hrPol', 'hrDoc'],
  expCfg: ['hrExp'], expOverrides: ['hrExp'], expTemplates: ['hrExp'], expenses: ['hrExp'],
  contracts: ['hrDoc'], extContracts: ['hrDoc'], contractsTexts: ['hrDoc'] };
function hrSecsOf(name) {
  if (HR_COL[name]) return HR_COL[name];
  if (/^pay_\d{4}-\d{2}$/.test(name)) return ['hrPay'];
  if (/^tpl\./.test(name)) return ['hrDoc'];
  return HR_SECS;
}
function hrPermsOf(u) {
  var o = {};
  if (!u) return o;
  if (u.role === 'admin') { HR_SECS.forEach(function (k) { o[k] = 'e'; }); o.hrB = 'e'; o.admin = true; return o; }
  if (u.role !== 'custom') return o;
  var p = permsOf(u);
  HR_SECS.concat(['hrB']).forEach(function (k) { if (p[k]) o[k] = p[k]; });
  return o;
}
function hrHas(P) { return HR_SECS.some(function (k) { return !!P[k]; }); }
function hrLvl(P, ws, sec) {
  var p = P[sec] || '';
  if (ws === 'b') { if (!P.hrB) return ''; if (P.hrB === 'v' && p === 'e') p = 'v'; }
  return p;
}
function hrCanRead(P, ws) { return HR_SECS.some(function (k) { return !!hrLvl(P, ws, k); }); }
function hrCanWrite(P, ws, name) { return hrSecsOf(name).some(function (k) { return hrLvl(P, ws, k) === 'e'; }); }
function hrAnyWrite(P, ws) { return HR_SECS.some(function (k) { return hrLvl(P, ws, k) === 'e'; }); }

async function hrAuth(token) {
  if (!token) fail(NOT_LOGGED);
  var r = await sql`select u.id, u.username, u.full_name, u.role, u.scope_type, u.scope_name from apache.sessions s join apache.users u on u.id = s.user_id
    where s.token_hash = ${sha(token)} and s.expires_at > now()`;
  if (!r.length) fail(NOT_LOGGED);
  var x = r[0];
  return { id: Number(x.id), username: x.username, fullName: x.full_name || '', role: x.role, scopeType: x.scope_type || '', scopeName: x.scope_name || '' };
}
async function hrVers(db, ws) {
  var o = {};
  (await db`select name, ver from apache.hr_kv where ws = ${ws}`).forEach(function (r) { o[r.name] = r.ver; });
  return o;
}
async function hrRead(db, ws, name) {
  var r = await db`select value from apache.hr_kv where ws = ${ws} and name = ${name}`;
  return r.length ? JSON.parse(r[0].value) : undefined;
}
// بيكتب مجموعة (ويحتفظ بالنسخة القديمة في السجل)
async function hrWrite(db, ws, name, value, by) {
  var old = await db`select value from apache.hr_kv where ws = ${ws} and name = ${name}`;
  if (value === null || value === undefined) {
    if (old.length) { await db`insert into apache.hr_hist (ws, name, value, by) values (${ws}, ${name}, ${old[0].value}, ${by})`; await db`delete from apache.hr_kv where ws = ${ws} and name = ${name}`; }
    return '';
  }
  var txt = JSON.stringify(value), ver = newVer();
  if (txt.length > 20 * 1024 * 1024) fail('البيانات كبيرة جداً (' + name + ')');
  if (old.length && old[0].value === txt) { var v0 = await db`select ver from apache.hr_kv where ws = ${ws} and name = ${name}`; return v0[0].ver; }
  if (old.length) {
    await db`insert into apache.hr_hist (ws, name, value, by) values (${ws}, ${name}, ${old[0].value}, ${by})`;
    await db`delete from apache.hr_hist where ws = ${ws} and name = ${name} and n < (select n from apache.hr_hist where ws = ${ws} and name = ${name} order by n desc offset ${HR_KEEP - 1} limit 1)`;
  }
  await db`insert into apache.hr_kv (ws, name, value, ver, size, updated_at, updated_by) values (${ws}, ${name}, ${txt}, ${ver}, ${txt.length}, now(), ${by})
    on conflict (ws, name) do update set value = excluded.value, ver = excluded.ver, size = excluded.size, updated_at = now(), updated_by = excluded.updated_by`;
  return ver;
}

/* ---------- فصل الموظفين بين النظامين (نفس منطق storage.js القديم بالظبط) ---------- */
function hrNoIns(e) { return !!e && (e.insured === false || e.insured === 'غير مؤمن عليه'); }
function hrHomeOf(e) { return hrNoIns(e) ? 'b' : 'a'; }
function hrEmpsOf(db) { db.kv = db.kv || {}; if (!Array.isArray(db.kv.employees)) db.kv.employees = []; return db.kv.employees; }
function hrFreeId(list, id) {
  var m = /^(.*?)(\d+)$/.exec(String(id));
  var p = m ? m[1] : String(id) + '-', w = m ? m[2].length : 4;
  var n = list.reduce(function (mx, x) { var s = String(x.id); return s.indexOf(p) === 0 ? Math.max(mx, parseInt(s.slice(p.length), 10) || 0) : mx; }, 0) + 1;
  return p + String(n).padStart(w, '0');
}
function hrMovePay(src, dst, oldId, newId, emp) {
  var sc = src.kv.payrollCfg;
  var prof = sc && sc.prof && sc.prof[oldId];
  if (prof || (sc && Array.isArray(sc.shifts))) {
    var dc = (dst.kv.payrollCfg = dst.kv.payrollCfg || {});
    dc.prof = dc.prof || {};
    var np = Object.assign({}, prof || {});
    var sh = sc && Array.isArray(sc.shifts) && sc.shifts.find(function (x) { return x.n === emp.schedule; });
    var known = (dc.shifts || [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }, { id: 's5' }, { id: 's6' }]).some(function (x) { return sh && x.id === sh.id; });
    if (sh && known) np.shift = sh.id;
    if (Object.keys(np).length) dc.prof[newId] = np;
    if (prof) delete sc.prof[oldId];
  }
  Object.keys(src.kv).forEach(function (k) {
    if (!/^pay_\d{4}-\d{2}$/.test(k)) return;
    var M = src.kv[k];
    if (!M || M.closed) return;
    var att = M.att && M.att[oldId];
    var mine = (M.tx || []).filter(function (t) { return String(t.emp) === oldId; });
    if (!att && !mine.length) return;
    var D = (dst.kv[k] = dst.kv[k] || { att: {}, tx: [], closed: null });
    D.att = D.att || {}; D.tx = D.tx || [];
    if (att) { D.att[newId] = att; delete M.att[oldId]; }
    M.tx = (M.tx || []).filter(function (t) { return String(t.emp) !== oldId; });
    mine.forEach(function (t) { t.emp = newId; D.tx.push(t); });
    var ix = (dst.kv.payMonths = Array.isArray(dst.kv.payMonths) ? dst.kv.payMonths : []);
    var mo = k.slice(4);
    if (ix.indexOf(mo) < 0) { ix.push(mo); ix.sort(); }
  });
}
function hrMoveMisplaced(src, dst, srcWs) {
  var sl = hrEmpsOf(src), dl = hrEmpsOf(dst);
  var go = sl.filter(function (e) { return e && hrHomeOf(e) !== srcWs; });
  if (!go.length) return 0;
  go.forEach(function (e) {
    var oldId = String(e.id);
    var twin = e.nationalId && dl.find(function (x) { return x && x.nationalId === e.nationalId; });
    if (twin) { e.id = twin.id; dl[dl.indexOf(twin)] = e; }
    else {
      if (dl.some(function (x) { return x && String(x.id) === oldId; })) e.id = hrFreeId(dl, oldId);
      dl.push(e);
    }
    hrMovePay(src, dst, oldId, String(e.id), e);
  });
  src.kv.employees = sl.filter(function (e) { return !(e && hrHomeOf(e) !== srcWs); });
  return go.length;
}
function hrDedupe(a, b) {
  var A = hrEmpsOf(a), B = hrEmpsOf(b), byN = new Map(), n = 0;
  B.forEach(function (e) { if (e && e.nationalId) byN.set(e.nationalId, e); });
  A.slice().forEach(function (x) {
    var y = x && x.nationalId && byN.get(x.nationalId);
    if (!y) return;
    if (String(x.updatedAt || '') >= String(y.updatedAt || '')) b.kv.employees = hrEmpsOf(b).filter(function (e) { return e !== y; });
    else a.kv.employees = hrEmpsOf(a).filter(function (e) { return e !== x; });
    n++;
  });
  return n;
}
async function hrLoadPaySet(db, ws) {
  var kv = {};
  (await db`select name, value from apache.hr_kv where ws = ${ws} and (name in ('employees', 'payrollCfg', 'payMonths') or starts_with(name, 'pay_'))`).forEach(function (r) {
    if (r.name === 'employees' || r.name === 'payrollCfg' || r.name === 'payMonths' || /^pay_\d{4}-\d{2}$/.test(r.name)) kv[r.name] = JSON.parse(r.value);
  });
  return { kv: kv };
}
// بيظبط النظامين مع بعض ويكتب اللي اتغير بس. بيرجع عدد الموظفين اللي اتنقلوا/اتشالوا
async function hrReconcile(db, by) {
  var A = await hrLoadPaySet(db, 'a'), B = await hrLoadPaySet(db, 'b');
  var before = { a: {}, b: {} };
  Object.keys(A.kv).forEach(function (k) { before.a[k] = JSON.stringify(A.kv[k]); });
  Object.keys(B.kv).forEach(function (k) { before.b[k] = JSON.stringify(B.kv[k]); });
  var n = hrDedupe(A, B) + hrMoveMisplaced(A, B, 'a') + hrMoveMisplaced(B, A, 'b');
  if (!n) return 0;
  var sets = [['a', A], ['b', B]];
  for (var i = 0; i < sets.length; i++) {
    var w = sets[i][0], X = sets[i][1];
    var keys = Object.keys(X.kv);
    for (var j = 0; j < keys.length; j++) if (JSON.stringify(X.kv[keys[j]]) !== before[w][keys[j]]) await hrWrite(db, w, keys[j], X.kv[keys[j]], by + ' (نقل تلقائي حسب التأمين)');
  }
  return n;
}

/* ---------- الصور (Supabase Storage) ---------- */
async function hrBucket() {
  if (CH.hrBucket) return;
  try { await chStorage('POST', '/bucket', { id: HR_BUCKET, name: HR_BUCKET, public: false, file_size_limit: HR_MAX_FILE }); }
  catch (e) { if (!(e.status === 400 || e.status === 409) || !/exist|Duplicate/i.test(String(e.message))) throw e; }
  CH.hrBucket = true;
}
function hrOkFile(n) { n = String(n || ''); return HR_FILE_RE.test(n) && n.indexOf('..') < 0 && HR_IMG_RE.test(n); }
async function hrSign(ws, names) {
  names = (Array.isArray(names) ? names : []).map(String).filter(hrOkFile).slice(0, 500);
  if (!names.length) return {};
  var k = chKeys(), out = {}, paths = names.map(function (n) { return ws + '/' + n; });
  for (var i = 0; i < paths.length; i += 100) {
    var r = await chStorage('POST', '/object/sign/' + HR_BUCKET, { expiresIn: 24 * 3600, paths: paths.slice(i, i + 100) });
    (Array.isArray(r) ? r : []).forEach(function (x) {
      if (x && x.signedURL && x.path && !x.error) out[String(x.path).slice(2)] = k.url + '/storage/v1' + (x.signedURL.charAt(0) === '/' ? '' : '/') + x.signedURL;
    });
  }
  return out;
}

/* ---------- موظفين الموارد البشرية = المصدر لفريق المتابعة وفريق التسويق ---------- */
function hrLeft(e) { return !!(e && (e.endDate || /استقال|منته|resign|ترك|فصل/i.test(String(e.status || '')))); }
function hrKind(e) {
  var t = String((e && e.title) || '') + ' ' + String((e && e.department) || '');
  if (/follow|فلو|متابع/i.test(t)) return 'fu';
  if (/recruit|تسويق|استقطاب|مسوق|مسوّق|تحضير|تواصل/i.test(t)) return 'mk';
  return '';
}
function hrPerson(ws, e) {
  return { hid: ws + ':' + String(e.id), name: String(e.nameAr || e.name || '').trim(), phone: String(e.phone || '').trim(), title: String(e.title || ''),
    department: String(e.department || ''), company: String(e.company || ''), kind: hrKind(e), left: hrLeft(e) };
}
async function hrPeople(db, withB) {
  var out = [], wss = withB ? ['a', 'b'] : ['a'];
  for (var i = 0; i < wss.length; i++) {
    var l = await hrRead(db, wss[i], 'employees');
    (Array.isArray(l) ? l : []).forEach(function (e) { if (isPlain(e) && e.id != null && String(e.nameAr || e.name || '').trim()) out.push(hrPerson(wss[i], e)); });
  }
  return out;
}
// بعد أي حفظ للموظفين: الاسم/التليفون الجديد بيتطبّق على طول على جهات إدارة طلبات وسجلات الاستقطاب المربوطة بيهم
async function hrSyncLinks() {
  var people = await hrPeople(sql, true), by = {};
  people.forEach(function (p) { by[p.hid] = p; });
  return serial(async function () {
    try {
      var res = await sql.begin(async function (tx) {
        await tx`select pg_advisory_xact_lock(84211022)`;
        await loadSnap(tx);
        AUDIT_BY = 'الموارد البشرية (تحديث تلقائي)'; AUDIT_HOW = 'تعديل بيانات موظف في الموارد البشرية';
        var n = 0, units = colRead(ORG_NAME);
        (Array.isArray(units) ? units : []).slice().forEach(function (u) {
          if (!isPlain(u) || !u.hrId || !by[u.hrId]) return;
          var p = by[u.hrId];
          if (p.name && p.name !== u.name) {
            if (ORG_FIELD[u.type]) orgRename({ type: u.type, from: u.name, to: p.name, id: u.id });
            else { var l0 = colRead(ORG_NAME); l0.forEach(function (x) { if (String(x.id) === String(u.id)) x.name = p.name; }); writeCollection(ORG_NAME, l0); bump(ORG_NAME); }
            n++;
          }
        });
        var l2 = colRead(ORG_NAME), ch2 = false;
        (Array.isArray(l2) ? l2 : []).forEach(function (u) { if (isPlain(u) && u.hrId && by[u.hrId] && by[u.hrId].phone && by[u.hrId].phone !== u.phone) { u.phone = by[u.hrId].phone; ch2 = true; n++; } });
        if (ch2) { writeCollection(ORG_NAME, l2); bump(ORG_NAME); }
        var st = rcStaffList(), sch = false;
        st.forEach(function (s) {
          var p = s.hrId && by[s.hrId]; if (!p) return;
          if (p.name && p.name !== s.name) { s.name = p.name; sch = true; }
          var ph = rcPhone(p.phone); if (ph && /^01[0125]\d{8}$/.test(ph) && ph !== s.phone) { s.phone = ph; sch = true; }
        });
        if (sch) { await rcStaffSave({ list: st }); n++; }
        await flush(tx);
        return n;
      });
      afterCommit();
      return res;
    } finally { S = null; }
  });
}

var HR_ROUTES = {};
HR_ROUTES['GET /api/hr/boot'] = async function (u, P, ws, d) {
  return { user: { id: u.id, username: u.username, name: u.fullName || u.username, role: P.admin ? 'admin' : 'user' },
    perms: P, ws: ws, canB: !!P.hrB, vers: await hrVers(sql, ws), ver: SERVER_VER };
};
HR_ROUTES['GET /api/hr/vers'] = async function (u, P, ws) { return { vers: await hrVers(sql, ws) }; };
HR_ROUTES['POST /api/hr/get'] = async function (u, P, ws, d) {
  var names = (Array.isArray(d.names) ? d.names : []).map(String).filter(function (n) { return HR_NAME_RE.test(n); }).slice(0, 300);
  var have = isPlain(d.have) ? d.have : {}, items = {};
  var rows = d.prefix && /^[\w.-]{1,20}$/.test(String(d.prefix))
    ? await sql`select name, ver, value from apache.hr_kv where ws = ${ws} and (name = any(${names}) or starts_with(name, ${String(d.prefix)}))`
    : await sql`select name, ver, value from apache.hr_kv where ws = ${ws} and name = any(${names})`;
  rows.forEach(function (r) { items[r.name] = have[r.name] === r.ver ? { ver: r.ver, same: true } : { ver: r.ver, value: JSON.parse(r.value) }; });
  names.forEach(function (n) { if (!items[n]) items[n] = { ver: '0', value: null }; });
  return { items: items };
};
HR_ROUTES['POST /api/hr/put'] = async function (u, P, ws, d) {
  var name = String(d.name || '');
  if (!HR_NAME_RE.test(name)) fail('اسم مجموعة بيانات غير صالح');
  if (!hrCanWrite(P, ws, name)) fail('صلاحيتك في القسم ده عرض بس — اطلب من المدير يزوّد صلاحيتك');
  var by = (u.fullName ? u.fullName + ' — ' : '') + u.username, moved = 0;
  var out = await sql.begin(async function (tx) {
    await tx`select pg_advisory_xact_lock(${HR_LOCK})`;
    var ver = await hrWrite(tx, ws, name, d.value === undefined ? null : d.value, by);
    if (name === 'employees' && !d.noReconcile) moved = await hrReconcile(tx, by);
    return { success: true, ver: moved ? (await hrVers(tx, ws))[name] || ver : ver, moved: moved };
  });
  if (name === 'employees') later(hrSyncLinks());
  return out;
};
HR_ROUTES['POST /api/hr/upload'] = async function (u, P, ws, d) {
  if (!hrAnyWrite(P, ws)) fail('صلاحيتك عرض بس');
  var name = String(d.name || ''), z = Number(d.size) || 0;
  if (!hrOkFile(name)) fail('اسم ملف غير صالح');
  if (z <= 0 || z > HR_MAX_FILE) fail('أقصى حجم للصورة 10 ميجا');
  await hrBucket();
  var k = chKeys(), path = ws + '/' + name;
  var r = await fetch(k.url + '/storage/v1/object/upload/sign/' + HR_BUCKET + '/' + path, { method: 'POST', headers: Object.assign(svcHeaders(k, true), { 'x-upsert': 'true' }), body: '{}' });
  var t = await r.text(), j = null; try { j = JSON.parse(t); } catch (e) {}
  if (!r.ok) fail('مقدرناش نجهز رفع الصورة: ' + t.slice(0, 150));
  var url = String((j && (j.url || j.signedURL)) || '');
  if (!url) fail('مقدرناش نجهز رفع الصورة');
  return { url: k.url + '/storage/v1' + (url.charAt(0) === '/' ? '' : '/') + url };
};
HR_ROUTES['POST /api/hr/sign'] = async function (u, P, ws, d) { return { urls: await hrSign(ws, d.names) }; };
HR_ROUTES['POST /api/hr/delfile'] = async function (u, P, ws, d) {
  if (!hrAnyWrite(P, ws)) fail('صلاحيتك عرض بس');
  if (!hrOkFile(d.name)) return { success: true };
  await chStorage('DELETE', '/object/' + HR_BUCKET, { prefixes: [ws + '/' + String(d.name)] }).catch(function () {});
  return { success: true };
};
// للمدير: كل البيانات (للنسخة الاحتياطية)
HR_ROUTES['GET /api/hr/all'] = async function (u, P, ws) {
  if (!P.admin) fail('صلاحية المدير فقط');
  var kv = {};
  (await sql`select name, value from apache.hr_kv where ws = ${ws}`).forEach(function (r) { kv[r.name] = JSON.parse(r.value); });
  return { kv: kv, by: u.fullName || u.username };
};
// للمدير: نقل البيانات القديمة / الاستعادة — أجزاء صغيرة ورا بعض
HR_ROUTES['POST /api/hr/import'] = async function (u, P, ws, d) {
  if (!P.admin) fail('صلاحية المدير فقط');
  var items = isPlain(d.items) ? d.items : {}, names = Object.keys(items);
  if (!names.every(function (n) { return HR_NAME_RE.test(n); })) fail('أسماء المجموعات غير صالحة');
  var by = (u.fullName || u.username) + ' (نقل البيانات)';
  return sql.begin(async function (tx) {
    await tx`select pg_advisory_xact_lock(${HR_LOCK})`;
    if (d.wipe) {
      var all = await tx`select name, value from apache.hr_kv where ws = ${ws}`;
      for (var i = 0; i < all.length; i++) await tx`insert into apache.hr_hist (ws, name, value, by) values (${ws}, ${all[i].name}, ${all[i].value}, ${by + ' — قبل الاستبدال'})`;
      await tx`delete from apache.hr_kv where ws = ${ws}`;
    }
    for (var j = 0; j < names.length; j++) await hrWrite(tx, ws, names[j], items[names[j]], by);
    return { success: true, n: names.length };
  });
};
HR_ROUTES['POST /api/hr/reconcile'] = async function (u, P, ws) {
  if (!P.admin) fail('صلاحية المدير فقط');
  var n = await sql.begin(async function (tx) { await tx`select pg_advisory_xact_lock(${HR_LOCK})`; return hrReconcile(tx, u.fullName || u.username); });
  later(hrSyncLinks());
  return { moved: n };
};
HR_ROUTES['GET /api/hr/stats'] = async function (u, P, ws) {
  var r = await sql`select count(*)::int as n, coalesce(sum(size), 0)::bigint as z from apache.hr_kv where ws = ${ws}`;
  var e = await hrRead(sql, ws, 'employees');
  return { collections: r[0].n, size: Number(r[0].z), employees: Array.isArray(e) ? e.length : 0 };
};

// موظفين الموارد البشرية للاختيار منهم في «فريق المتابعة» و«سجلات الاستقطاب» (اسم وتليفون ووظيفة بس — من غير مرتبات)
async function hrPeopleRoute(req) {
  var u = await hrAuth(req.token);
  var ok = u.role === 'admin' || u.role === 'user' || (u.role === 'custom' && /couriers:e/.test(u.scopeName)) || (u.role === 'recruit' && u.scopeType === 'rcMgr');
  if (!ok) fail('مش مسموحلك');
  var P = hrPermsOf(u);
  return { people: await hrPeople(sql, u.role === 'admin' || u.role === 'user' || u.role === 'recruit' || !!P.hrB) };
}

async function hrHandle(req) {
  await ensureSchema();
  var method = String(req.method || '').toUpperCase(), path = String(req.path || '').split('?')[0], key = method + ' ' + path, d = req.data || {};
  if (key === 'GET /api/hr/people' || key === 'POST /api/hr/people') return hrPeopleRoute(req);
  var fn = HR_ROUTES[key];
  if (!fn) fail('غير موجود');
  var u = await hrAuth(req.token), P = hrPermsOf(u);
  if (!hrHas(P)) fail('حسابك مش ليه صلاحية على نظام الموارد البشرية — اطلب من المدير');
  var ws = d.ws === 'b' ? 'b' : 'a';
  if (ws === 'b' && !P.hrB) { if (key === 'GET /api/hr/boot') ws = 'a'; else fail('مش مسموحلك بالنظام ده'); }
  if (!hrCanRead(P, ws)) fail('مش مسموحلك بالنظام ده');
  rcTickMaybe();
  return fn(u, P, ws, d);
}

/* ================= نقطة الدخول ================= */
var CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
var QUEUE = Promise.resolve();
// الطلبات جوه نفس السيرفر بتتنفذ واحد ورا التاني (كل طلب بياخد مللي ثواني)
function serial(fn) { var p = QUEUE.then(fn, fn); QUEUE = p.catch(function () {}); return p; }

async function handle(req) {
  await ensureSchema();
  var method = String(req.method || '').toUpperCase(), path = String(req.path || '').split('?')[0];
  var key = method + ' ' + path, write = method !== 'GET' && !READ_KEYS[key];
  return serial(async function () {
    try {
      var out = await sql.begin(async function (tx) {
        if (write) await tx`select pg_advisory_xact_lock(84211022)`;
        await loadSnap(tx);
        AUDIT_BY = ''; AUDIT_HOW = ''; RC_OUT = [];
        var r = await route(req);
        await flush(tx);
        return r;
      });
      afterCommit();
      if (RC_OUT.length) { var ro = RC_OUT; RC_OUT = []; later(rcSend(ro)); }   // v38: رسايل الاستقطاب بعد الحفظ بس
      rcTickMaybe();
      return out;
    } finally { S = null; RC_OUT = []; }
  });
}
function errText(e) {
  var m = String((e && e.message) || e);
  if (e && e.code && /^[0-9A-Z]{5}$/.test(String(e.code))) return 'خطأ في قاعدة البيانات: ' + m;
  if (/ECONNREFUSED|connect|ENOTFOUND|timeout/i.test(m) && !/[؀-ۿ]/.test(m)) return 'تعذر الاتصال بقاعدة البيانات: ' + m;
  return m;
}
Deno.serve(async function (request) {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (request.method !== 'POST') return new Response('Apache API is running (Supabase)', { headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, CORS) });
  var out;
  try {
    var body = JSON.parse(await request.text());
    var bp = String((body && body.path) || '').split('?')[0];
    // v29: الشات بيشتغل لوحده (مش ورا طابور باقي السيستم) عشان يبقى لحظي
    // v38: المراجعة اليومية للاستقطاب من Supabase Cron (كل 15 دقيقة) — من غير تسجيل دخول، وبتبعت بس الرسايل اللي ميعادها جه
    if (bp === '/api/cron' || bp === '/api/rc/cron') { var ran = []; if (Date.now() - RC_CRON > 60000) { RC_CRON = Date.now(); await ensureSchema(); ran = await cronRun(); } return new Response(JSON.stringify({ ok: true, result: { ran: ran } }), { headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) }); }
    out = { ok: true, result: /^\/api\/hr\//.test(bp) ? await hrHandle(body) : /^\/api\/chat\//.test(bp) && bp !== '/api/chat/sysreport' ? await chatHandle(body) : await handle(body) };
  } catch (err) {
    out = { ok: false, error: errText(err) };
  }
  return new Response(JSON.stringify(out), { headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) });
});
