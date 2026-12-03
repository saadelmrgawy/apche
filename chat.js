/* v29 — الشات الداخلي: بيشتغل في كل صفحات السيستم
   - التوصيل اللحظي (Supabase Realtime) + متصل الآن (presence)
   - عداد الرسايل الجديدة في القائمة الجانبية وشريط الموبايل
   - تنبيه جوه الصفحة + صوت، وإشعار ويندوز/المتصفح لما الصفحة مش قدامك
   - إشعارات والتطبيق مقفول: Web Push (الموقع/المتصفح) — والأندرويد عن طريق خدمة جوه الأبلكيشن نفسه
   محتوى الرسايل مش بيتخزن في المتصفح. */
(function () {
  if (window.ApacheChat) return;
  const NATIVE = !!(window.ApacheApp && typeof window.ApacheApp.chatStart === 'function');
  const ELECTRON = /Electron/i.test(navigator.userAgent);
  const BOOT_KEY = 'apache_chat_boot', PUSH_KEY = 'apache_push_ep', HB = 25000;
  const tok = () => { try { return sessionStorage.getItem('apache_hr_token') || ''; } catch (e) { return ''; } };
  const api = (m, p, d) => (typeof Store !== 'undefined' && Store.chat ? Store.chat(m, p, Object.assign({ dev: NATIVE ? 'android' : ELECTRON ? 'pc' : (/Mobi|Android|iPhone/i.test(navigator.userAgent) ? 'mobile' : 'web') }, d || {})) : Promise.reject(new Error('Store')));
  const page = () => (location.pathname.split('/').pop() || '').toLowerCase();
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const subs = new Set();
  const S = { boot: null, unread: 0, online: {}, connected: false, view: null, last: 0, pushOn: false, acts: {}, seen: {} };
  const emit = ev => subs.forEach(fn => { try { fn(ev); } catch (e) { console.error(e); } });

  /* ---------- البداية ---------- */
  let bootP = null;
  function getBoot(force) {
    if (bootP) return bootP;
    bootP = getBoot0(force).finally(() => { bootP = null; });
    return bootP;
  }
  async function getBoot0(force) {
    const t = tok(); if (!t) return null;
    if (!force) { try { const c = JSON.parse(sessionStorage.getItem(BOOT_KEY) || 'null'); if (c && c.k === t.slice(0, 12) && Date.now() - c.t < 5 * 60e3) { S.boot = c.v; return c.v; } } catch (e) { } }
    const v = await api('GET', '/api/chat/boot');
    S.boot = v;
    try { sessionStorage.setItem(BOOT_KEY, JSON.stringify({ k: t.slice(0, 12), t: Date.now(), v })); } catch (e) { }
    return v;
  }
  function setUnread(n) {
    S.unread = Math.max(0, n | 0);
    try { const c = JSON.parse(sessionStorage.getItem(BOOT_KEY) || 'null'); if (c && c.v) { c.v.unread = S.unread; sessionStorage.setItem(BOOT_KEY, JSON.stringify(c)); } } catch (e) { }
    badges();
    emit({ e: 'unread', n: S.unread });
  }
  let pollT = 0;
  async function refreshUnread() {
    clearTimeout(pollT);
    pollT = setTimeout(async () => { try { const r = await api('GET', '/api/chat/poll'); if (r.last !== S.last) { S.last = r.last; emit({ e: 'poll' }); } setUnread(r.unread); } catch (e) { } }, 250);
  }

  /* ---------- الرابط والعداد في القائمة ---------- */
  function link() {
    const sb = document.getElementById('sidebar');
    if (!sb || sb.querySelector('.chat-link')) return;
    const a = document.createElement('a');
    a.href = (window.APP_BASE || './') + 'chat.html'; a.className = 'nav-item v-ok chat-link' + (page() === 'chat.html' ? ' active' : '');
    a.innerHTML = '<i class="fas fa-comments"></i><span>المحادثات</span><b class="chat-badge" hidden></b>';
    const lbl = [...sb.querySelectorAll('.nav-label')].find(x => /النظام/.test(x.textContent));
    const ref = lbl ? lbl.nextElementSibling : sb.querySelector('a.nav-item[href$="settings.html"]');
    ref ? ref.parentNode.insertBefore(a, ref) : sb.appendChild(a);
  }
  function badges() {
    const n = S.unread, t = n > 99 ? '99+' : String(n);
    document.querySelectorAll('.chat-badge').forEach(b => { b.hidden = !n; b.textContent = t; });
    document.querySelectorAll('.app-nav a[href$="chat.html"]').forEach(a => { if (n) a.setAttribute('data-n', t); else a.removeAttribute('data-n'); });
    const base = document.title.replace(/^\(\d+\+?\) /, '');
    document.title = n ? '(' + t + ') ' + base : base;
    try { if (navigator.setAppBadge) n ? navigator.setAppBadge(n) : navigator.clearAppBadge(); } catch (e) { }
  }

  /* ---------- Realtime (Phoenix websocket) ---------- */
  let ws = null, wsTimer = 0, hbTimer = 0, backoff = 1000, ref = 0, joinRefs = {};
  const send = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  function connect() {
    const b = S.boot; if (!b || !b.rt || NATIVE) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    clearTimeout(wsTimer);
    try { ws = new WebSocket(b.rt.url + '?apikey=' + encodeURIComponent(b.rt.key) + '&vsn=1.0.0'); } catch (e) { return retry(); }
    ws.onopen = () => {
      backoff = 1000;
      const jwt = /^eyJ/.test(b.rt.key) ? { access_token: b.rt.key } : {};
      [b.rt.topic, b.rt.pres].forEach(tp => {
        const r = String(++ref); joinRefs[tp] = r;
        send({ topic: 'realtime:' + tp, event: 'phx_join', ref: r, join_ref: r, payload: Object.assign({ config: { broadcast: { ack: false, self: false }, presence: { key: tp === b.rt.pres ? String(b.me.id) : '' }, postgres_changes: [], private: false } }, jwt) });
      });
      clearInterval(hbTimer);
      hbTimer = setInterval(() => send({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++ref) }), HB);
    };
    ws.onmessage = e => { let f; try { f = JSON.parse(e.data); } catch (x) { return; } frame(f); };
    ws.onclose = () => { clearInterval(hbTimer); state(false); retry(); };
    ws.onerror = () => { try { ws.close(); } catch (e) { } };
  }
  function retry() { clearTimeout(wsTimer); if (!tok()) return; wsTimer = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); }
  function track() { const b = S.boot; if (b && b.rt && ws && ws.readyState === 1) send({ topic: 'realtime:' + b.rt.pres, event: 'presence', ref: String(++ref), join_ref: joinRefs[b.rt.pres], payload: { type: 'presence', event: 'track', payload: { id: b.me.id, at: Date.now() } } }); }
  function state(on) {
    if (S.connected === on) return;
    S.connected = on;
    emit({ e: 'conn', on });
    if (on) refreshUnread();
  }
  // نفس الدالة بتستقبل من الويب سوكت بتاع الصفحة أو من خدمة الأندرويد
  function frame(f) {
    const b = S.boot; if (!b || !b.rt || !f) return;
    const tp = String(f.topic || '').replace(/^realtime:/, '');
    if (f.event === 'phx_reply' && f.payload && f.payload.status === 'ok' && tp === b.rt.pres && !NATIVE) { state(true); track(); return; }
    if (f.event === 'phx_reply' && tp === b.rt.topic) { if (f.payload && f.payload.status === 'ok') state(true); return; }
    if (f.event === 'phx_error' || f.event === 'phx_close') { if (!NATIVE) { try { ws.close(); } catch (e) { } } return; }
    if (tp === b.rt.pres) {
      // v33: «بيكتب / بيسجل صوت / بيبعت صورة» — بتتبعت على قناة الحضور وكل جهاز بيعرض اللي يخص محادثته بس
      if (f.event === 'broadcast' && f.payload && f.payload.event === 'act') { gotAct(f.payload.payload || {}); return; }
      if (f.event === 'presence_state') { S.online = {}; Object.keys(f.payload || {}).forEach(k => { S.online[k] = 1; }); emit({ e: 'pres' }); }
      else if (f.event === 'presence_diff') { const p = f.payload || {}; Object.keys(p.leaves || {}).forEach(k => { delete S.online[k]; S.seen[k] = Date.now(); }); Object.keys(p.joins || {}).forEach(k => { S.online[k] = 1; }); emit({ e: 'pres' }); }
      return;
    }
    if (tp !== b.rt.topic || f.event !== 'broadcast' || !f.payload) return;
    const ev = Object.assign({ e: f.payload.event }, f.payload.payload || {});
    if (ev.e === 'm') onMsg(ev);
    else if (ev.e === 'u') refreshUnread();
    emit(ev);
  }
  /* ---------- v33: نشاط المحادثة (بيكتب...) ---------- */
  const ACT_MS = 6000, lastAct = {};
  function gotAct(p) {
    const me = S.boot && S.boot.me ? S.boot.me.id : 0;
    if (!p || !p.c || String(p.u) === String(me)) return;
    if (p.a === 'x') { delete S.acts[p.c]; emit({ e: 'act', c: p.c }); return; }
    S.acts[p.c] = { u: p.u, n: p.n || '', a: p.a, at: Date.now() };
    S.online[String(p.u)] = 1;
    emit({ e: 'act', c: p.c });
    setTimeout(() => { const x = S.acts[p.c]; if (x && Date.now() - x.at >= ACT_MS - 50) { delete S.acts[p.c]; emit({ e: 'act', c: p.c }); } }, ACT_MS);
  }
  // a: t = بيكتب | r = بيسجل صوت | i = بيبعت صورة | f = بيبعت ملف | v = بيبعت رسالة صوتية | x = وقف
  function act(conv, a) {
    const b = S.boot; if (!b || !b.rt || !conv) return;
    const k = conv + a, now = Date.now();
    if (a !== 'x' && lastAct[k] && now - lastAct[k] < 2500) return;
    lastAct[k] = now;
    const payload = { u: b.me.id, n: String(b.me.name || b.me.n || '').split(' ')[0], c: conv, a };
    if (ws && ws.readyState === 1) { send({ topic: 'realtime:' + b.rt.pres, event: 'broadcast', ref: String(++ref), join_ref: joinRefs[b.rt.pres], payload: { type: 'broadcast', event: 'act', payload } }); return; }
    try {   // الأندرويد (الاتصال في خدمة الأبلكيشن) أو الويب سوكت مقفول: نبعت عن طريق REST
      const url = b.rt.url.replace(/^ws/, 'http').replace(/\/websocket$/, '/api/broadcast');
      const h = { 'content-type': 'application/json', apikey: b.rt.key }; if (/^eyJ/.test(b.rt.key)) h.authorization = 'Bearer ' + b.rt.key;
      fetch(url, { method: 'POST', headers: h, body: JSON.stringify({ messages: [{ topic: b.rt.pres, event: 'act', payload, private: false }] }), keepalive: true }).catch(() => { });
    } catch (e) { }
  }
  function actOf(conv) { const x = S.acts[conv]; return x && Date.now() - x.at < ACT_MS ? x : null; }
  window.__apacheRT = s => { try { frame(typeof s === 'string' ? JSON.parse(s) : s); } catch (e) { } };
  window.__apacheRTState = on => state(!!on);

  /* ---------- رسالة جديدة ---------- */
  function onMsg(ev) {
    const me = S.boot && S.boot.me ? S.boot.me.id : 0, m = ev.m || {};
    if (m.id > S.last) S.last = m.id;
    if (m.s === me || ev.mu) return;
    const viewing = S.view === ev.c && !document.hidden;
    if (viewing) return;
    setUnread(S.unread + 1);
    const title = ev.ck === 'dm' ? ev.sn : ev.ct, body = (ev.ck === 'group' || ev.ck === 'ann') && m.s ? ev.sn + ': ' + preview(m) : preview(m);
    if (!document.hidden) { toast(title, body, ev.c); beep(); }
    else if (!NATIVE && !S.pushOn && 'Notification' in window && Notification.permission === 'granted') {
      try { const n = new Notification(title, { body, icon: (window.APP_BASE || './') + 'icons/icon-192.png', tag: 'c' + ev.c, renotify: true }); n.onclick = () => { window.focus(); location.href = (window.APP_BASE || './') + 'chat.html?c=' + ev.c; n.close(); }; } catch (e) { }
    }
  }
  function preview(m) {
    if (m.k === 'i') return '📷 صورة' + (m.x ? ': ' + m.x : '');
    if (m.k === 'v') return '🎤 رسالة صوتية';
    if (m.k === 'f') return '📎 ' + ((m.f && m.f.n) || 'ملف');
    if (m.k === 'x') return 'اتمسحت';
    return String(m.x || '').replace(/⟦[^⟧]*⟧/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  let toastEl = null, toastT = 0;
  function toast(title, body, conv) {
    if (page() === 'chat.html' && window.ChatPage && window.ChatPage.toast) { window.ChatPage.toast(title, body, conv); return; }
    if (!toastEl) {
      toastEl = document.createElement('div'); toastEl.className = 'chat-toast';
      toastEl.addEventListener('click', () => { location.href = (window.APP_BASE || './') + 'chat.html?c=' + toastEl.dataset.c; });
      document.body.appendChild(toastEl);
    }
    toastEl.dataset.c = conv;
    toastEl.innerHTML = '<i class="fas fa-comment-dots"></i><div><b>' + esc(title) + '</b><span>' + esc(body) + '</span></div>';
    toastEl.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('show'), 4500);
  }
  let actx = null;
  function beep() {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t = actx.currentTime, o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(880, t); o.frequency.setValueAtTime(1320, t + 0.09);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.12, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      o.connect(g); g.connect(actx.destination); o.start(t); o.stop(t + 0.26);
    } catch (e) { }
  }

  /* ---------- الإشعارات والتطبيق مقفول ---------- */
  const pushSupported = () => !NATIVE && !ELECTRON && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && (location.protocol === 'https:' || location.hostname === 'localhost');
  function u8(b64) { const p = '='.repeat((4 - b64.length % 4) % 4), s = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, c => c.charCodeAt(0)); }
  async function enablePush(ask) {
    if (NATIVE) { try { window.ApacheApp.chatPerm && window.ApacheApp.chatPerm(); } catch (e) { } return 'native'; }
    if (!pushSupported()) {
      if ('Notification' in window && Notification.permission === 'default' && ask) { try { await Notification.requestPermission(); } catch (e) { } }
      return 'Notification' in window && Notification.permission === 'granted' ? 'page' : 'none';
    }
    if (Notification.permission === 'denied') return 'denied';
    if (Notification.permission === 'default') { if (!ask) return 'ask'; const p = await Notification.requestPermission(); if (p !== 'granted') return p === 'denied' ? 'denied' : 'ask'; }
    const b = S.boot || await getBoot(); if (!b || !b.vapid) return 'none';
    const reg = await navigator.serviceWorker.register((window.APP_BASE || './') + 'sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    const key = u8(b.vapid);
    if (sub && sub.options && sub.options.applicationServerKey) {
      const old = new Uint8Array(sub.options.applicationServerKey);
      if (old.length !== key.length || old.some((x, i) => x !== key[i])) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const j = sub.toJSON(), mark = b.me.id + '|' + j.endpoint;
    let saved = ''; try { saved = localStorage.getItem(PUSH_KEY) || ''; } catch (e) { }
    if (saved.split('#')[0] !== mark || Date.now() - Number(saved.split('#')[1] || 0) > 86400e3) {
      await api('POST', '/api/chat/push/sub', { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, ua: navigator.userAgent.slice(0, 60) });
      try { localStorage.setItem(PUSH_KEY, mark + '#' + Date.now()); } catch (e) { }
    }
    S.pushOn = true;
    return 'push';
  }
  async function pushState() {
    if (NATIVE) return 'native';
    if (!('Notification' in window)) return 'none';
    if (Notification.permission === 'denied') return 'denied';
    if (Notification.permission === 'default') return 'ask';
    return pushSupported() ? 'push' : 'page';
  }
  async function logout() {
    try { if (NATIVE && window.ApacheApp.chatStop) window.ApacheApp.chatStop(); } catch (e) { }
    try {
      if (pushSupported()) {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg && await reg.pushManager.getSubscription();
        if (sub) { await api('POST', '/api/chat/push/unsub', { endpoint: sub.endpoint }).catch(() => { }); await sub.unsubscribe().catch(() => { }); }
      }
    } catch (e) { }
    try { localStorage.removeItem(PUSH_KEY); sessionStorage.removeItem(BOOT_KEY); } catch (e) { }
    try { if (ws) { ws.onclose = null; ws.close(); } } catch (e) { }
  }

  /* ---------- مشاركة من جوه السيستم ---------- */
  async function share(text) {
    text = String(text || '').trim(); if (!text) return;
    try { sessionStorage.setItem('apache_chat_share', text.slice(0, 3800)); } catch (e) { }
    location.href = (window.APP_BASE || './') + 'chat.html?share=1';
  }

  /* ---------- التشغيل ---------- */
  async function start() {
    link(); badges();
    if (!tok()) return;
    let b;
    try { b = await getBoot(); } catch (e) { return; }
    if (!b) return;
    setUnread(b.unread || 0);
    if (NATIVE && b.rt) {
      try { window.ApacheApp.chatStart(JSON.stringify({ url: b.rt.url, key: b.rt.key, topic: b.rt.topic, pres: b.rt.pres, id: b.me.id, name: b.me.name })); } catch (e) { }
    } else connect();
    if (!NATIVE && 'Notification' in window && Notification.permission === 'granted') enablePush(false).catch(() => { });
    // لو الريل تايم مش شغال: نسأل السيرفر كل 30 ثانية (والصفحة قدامك بس)
    setInterval(() => { if (!S.connected && !document.hidden && tok()) refreshUnread(); }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (!NATIVE && (!ws || ws.readyState > 1)) { backoff = 1000; connect(); }
      refreshUnread();
    });
    window.addEventListener('online', () => { if (!NATIVE) { backoff = 1000; connect(); } });
  }
  // شريط الموبايل بيتبني من جديد أحياناً: نرجّع العداد
  new MutationObserver(() => { const a = document.querySelector('.app-nav a[href$="chat.html"]'); if (a && S.unread && !a.hasAttribute('data-n')) badges(); })
    .observe(document.documentElement, { childList: true, subtree: true });
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start();

  window.ApacheChat = {
    on: fn => { subs.add(fn); return () => subs.delete(fn); },
    api, state: S, NATIVE, ELECTRON, getBoot, setUnread, refreshUnread, enablePush, pushState, logout, share, preview, beep,
    setView: c => { S.view = c || null; },
    isOnline: id => !!S.online[String(id)],
    lastSeen: id => S.seen[String(id)] || 0, act, actOf,
    battery: () => { try { window.ApacheApp.chatBattery && window.ApacheApp.chatBattery(); } catch (e) { } }
  };
})();
