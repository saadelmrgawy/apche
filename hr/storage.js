/**
 * hr/storage.js (v39) — طبقة التخزين لنظام الموارد البشرية جوه برنامج أباتشي
 *
 * زمان: البيانات كانت في ملف على الجهاز (data/apache-data.json) ومحتاجة start.bat.
 * دلوقتي: نفس الصفحات ونفس الواجهة (Store.request / DB.get / DB.set)، بس التخزين في Supabase (نفس قاعدة بيانات أباتشي)،
 * والدخول نفس دخول البرنامج (مفيش حسابات منفصلة)، والصور في Supabase Storage.
 *   - نظامين منفصلين زي الأول: a = الرسمي (المؤمَّن عليهم) و b = النظام الثاني (غير المؤمَّن عليهم) — b بيظهر بس للي مسموحله.
 *   - الصلاحيات (عرض/تعديل لكل قسم) بيتأكد منها السيرفر في كل طلب.
 */
const Store = (() => {
    const SUPABASE_URL = 'https://vapzbbivmambpfqbeavg.supabase.co';
    const API_URL = (window.APACHE_API_URL || String(SUPABASE_URL).replace(/\/+$/, '') + '/functions/v1/api');
    const TOKEN_KEY = 'apache_hr_token';      // نفس توكن الدخول بتاع البرنامج كله
    const WS_KEY = 'apache_hrws';
    const NOT_LOGGED = 'غير مسجل الدخول';
    const fail = m => { throw new Error(m); };
    const getToken = () => { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } };

    /* ---------- الاتصال بالسيرفر ---------- */
    async function api(method, path, data, tries) {
        let r;
        try {
            r = await fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ method, path, data: data || {}, token: getToken() }) });
        } catch (e) {
            if ((tries || 0) < 2) { await new Promise(ok => setTimeout(ok, 700 * ((tries || 0) + 1))); return api(method, path, data, (tries || 0) + 1); }
            throw new Error('تعذر الاتصال بالسيرفر. اتأكد من الإنترنت');
        }
        if (r.status >= 500 && (tries || 0) < 2) { await new Promise(ok => setTimeout(ok, 900)); return api(method, path, data, (tries || 0) + 1); }
        let j; try { j = await r.json(); } catch (e) { throw new Error('رد غير مفهوم من السيرفر (' + r.status + ')'); }
        if (!j.ok) {
            if (j.error === NOT_LOGGED) { try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {} }
            throw new Error(j.error || 'خطأ غير معروف');
        }
        return j.result;
    }

    /* ---------- النظام الحالي (a الرسمي / b الثاني) ---------- */
    let BOOT = null, bootP = null;
    const VERS = {};                 // آخر نسخة معروفة لكل مجموعة على السيرفر
    const CACHE = new Map();         // name -> { ver, text }
    function curWs() {
        let w = 'a'; try { w = sessionStorage.getItem(WS_KEY) === 'b' ? 'b' : 'a'; } catch (e) {}
        if (BOOT && !BOOT.canB) w = 'a';
        return w;
    }
    function setWs(w) { try { sessionStorage.setItem(WS_KEY, w === 'b' ? 'b' : 'a'); } catch (e) {} }
    function boot() {
        if (BOOT) return Promise.resolve(BOOT);
        if (!getToken()) return Promise.reject(new Error(NOT_LOGGED));
        if (!bootP) bootP = api('GET', '/api/hr/boot', { ws: curWs() }).then(b => {
            BOOT = b; setWs(b.ws);
            Object.keys(b.vers || {}).forEach(k => { VERS[k] = b.vers[k]; });
            return b;
        }).catch(e => { bootP = null; throw e; });
        return bootP;
    }
    const call = async (m, p, d) => { await boot(); return api(m, p, Object.assign({ ws: curWs() }, d || {})); };

    /* ---------- قراءة البيانات (بتتجمّع في طلب واحد + نسخة في الذاكرة) ---------- */
    let queue = null;
    function fetchMany(names) {
        if (!queue) {
            queue = { names: new Set(), waiters: [] };
            setTimeout(async () => {
                const q = queue; queue = null;
                const list = [...q.names], have = {};
                list.forEach(n => { const c = CACHE.get(n); if (c) have[n] = c.ver; });
                // صفحات المرتبات والمصروفات بتقرا كل الشهور ورا بعض: نجيبهم مرة واحدة
                const prefix = list.some(n => /^pay_\d{4}-\d{2}$/.test(n)) ? 'pay_' : '';
                if (prefix) Object.keys(VERS).forEach(n => { if (/^pay_/.test(n)) { const c = CACHE.get(n); if (c) have[n] = c.ver; } });
                try {
                    const r = await call('POST', '/api/hr/get', { names: list, have, prefix });
                    Object.keys(r.items || {}).forEach(n => {
                        const it = r.items[n];
                        if (!it.same) CACHE.set(n, { ver: it.ver, text: JSON.stringify(it.value === undefined ? null : it.value) });
                        VERS[n] = it.ver;
                    });
                    q.waiters.forEach(w => w.ok());
                } catch (e) { q.waiters.forEach(w => w.no(e)); }
            }, 0);
        }
        names.forEach(n => queue.names.add(n));
        return new Promise((ok, no) => queue.waiters.push({ ok, no }));
    }
    async function getData(name) {
        await boot();
        const c = CACHE.get(name), v = VERS[name] || '0';
        if (!(c && c.ver === v)) await fetchMany([name]);
        const x = CACHE.get(name);
        return x ? JSON.parse(x.text) : null;
    }
    async function putData(name, value) {
        await boot();
        const r = await call('POST', '/api/hr/put', { name, value: value === undefined ? null : value });
        CACHE.set(name, { ver: r.ver, text: JSON.stringify(value === undefined ? null : value) });
        VERS[name] = r.ver;
        if (r.moved) { await refreshVers(true); notify(['*']); }   // موظفين اتنقلوا للنظام التاني (حسب التأمين)
        announce([name]);
        return r;
    }

    /* ---------- المزامنة بين الأجهزة والصفحات ---------- */
    const SYNC = { cbs: [], pending: new Set(), timer: null, bc: null };
    const typing = () => {
        const a = document.activeElement;
        return !!a && (a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || (a.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/.test(a.type)));
    };
    function flushSync() {
        SYNC.timer = null;
        if (typing()) { SYNC.timer = setTimeout(flushSync, 1500); return; }
        const names = [...SYNC.pending]; SYNC.pending.clear();
        const retry = [];
        SYNC.cbs.forEach(c => {
            if (c.names && !names.includes('*') && !names.some(n => c.names.includes(n))) return;
            try { if (c.fn(names) === false) retry.push(...(c.names ? c.names : ['*'])); } catch (e) {}
        });
        if (retry.length) { retry.forEach(n => SYNC.pending.add(n)); SYNC.timer = setTimeout(flushSync, 1500); }
    }
    function notify(names) {
        (names && names.length ? names : ['*']).forEach(n => SYNC.pending.add(n));
        if (SYNC.timer) clearTimeout(SYNC.timer);
        SYNC.timer = setTimeout(flushSync, 500);
    }
    function announce(names) { try { if (SYNC.bc) SYNC.bc.postMessage({ ws: curWs(), names }); } catch (e) {} }
    function onChange(fn, names) { SYNC.cbs.push({ fn, names: names && names.length ? names : null }); }
    async function refreshVers(silent) {
        const r = await call('GET', '/api/hr/vers');
        const ch = [];
        Object.keys(r.vers || {}).forEach(n => { if (VERS[n] !== r.vers[n]) { ch.push(n); VERS[n] = r.vers[n]; } });
        Object.keys(VERS).forEach(n => { if (!(n in (r.vers || {})) && VERS[n] !== '0') { ch.push(n); VERS[n] = '0'; CACHE.delete(n); } });
        if (ch.length && !silent) notify(ch);
        return ch;
    }
    if (typeof BroadcastChannel !== 'undefined') {
        try {
            SYNC.bc = new BroadcastChannel('apache-hr-sync');
            SYNC.bc.onmessage = ev => { const m = ev.data || {}; if (m.ws === curWs()) refreshVers(true).then(ch => { if (ch.length) notify(ch); }).catch(() => {}); };
        } catch (e) {}
    }
    setInterval(() => { if (!document.hidden && BOOT && getToken()) refreshVers(false).catch(() => {}); }, 8000);

    /* ---------- الصور (Supabase Storage) ---------- */
    const okName = n => /^[\w.-]{1,150}$/.test(n) && !n.includes('..') && /\.(jpe?g|png|webp|gif)$/i.test(n);
    const URLS = new Map();      // ws/name -> { url, at }
    let signQ = null;
    function signMany(names) {
        if (!signQ) {
            signQ = { names: new Set(), waiters: [] };
            setTimeout(async () => {
                const q = signQ; signQ = null;
                try {
                    const r = await call('POST', '/api/hr/sign', { names: [...q.names] });
                    Object.keys(r.urls || {}).forEach(n => URLS.set(curWs() + '/' + n, { url: r.urls[n], at: Date.now() }));
                    q.waiters.forEach(w => w.ok());
                } catch (e) { q.waiters.forEach(w => w.no(e)); }
            }, 0);
        }
        names.forEach(n => signQ.names.add(n));
        return new Promise((ok, no) => signQ.waiters.push({ ok, no }));
    }
    const cachedUrl = name => { const c = URLS.get(curWs() + '/' + name); return c && Date.now() - c.at < 20 * 3600 * 1000 ? c.url : ''; };
    async function getFileUrl(name) {
        if (!okName(name)) return '';
        if (!cachedUrl(name)) { try { await signMany([name]); } catch (e) { return ''; } }
        return cachedUrl(name);
    }
    async function getFileUrls(names) {
        const need = [...new Set(names)].filter(n => okName(n) && !cachedUrl(n));
        for (let i = 0; i < need.length; i += 400) await signMany(need.slice(i, i + 400));
        const o = {}; names.forEach(n => { o[n] = cachedUrl(n); }); return o;
    }
    async function putFile(name, blob) {
        if (!okName(name)) fail('اسم ملف غير صالح');
        const r = await call('POST', '/api/hr/upload', { name, size: blob.size });
        const up = await fetch(r.url, { method: 'PUT', body: blob, headers: { 'content-type': blob.type || 'image/jpeg', 'x-upsert': 'true', 'cache-control': 'max-age=3600' } });
        if (!up.ok) fail('تعذر رفع الصورة (' + up.status + ')');
        URLS.delete(curWs() + '/' + name);
    }
    async function delFile(name) { if (okName(name)) { try { await call('POST', '/api/hr/delfile', { name }); } catch (e) {} URLS.delete(curWs() + '/' + name); } }
    const upUrl = name => cachedUrl(name);

    /* ---------- القوالب (كانت ملفات في data/templates) ---------- */
    const okTpl = n => /^[\w.-]{1,70}\.json$/.test(n) && !n.includes('..');
    async function putText(name, text) { if (!okTpl(name)) fail('اسم ملف غير صالح'); await putData('tpl.' + name, String(text)); }
    async function getText(name) { if (!okTpl(name)) return null; const v = await getData('tpl.' + name); return typeof v === 'string' ? v : null; }

    /* ---------- الراوتر (نفس شكل واجهة API القديمة) ---------- */
    async function request(method, url, data) {
        method = String(method).toUpperCase();
        const path = String(url).split('?')[0];
        if (path === '/api/logout') {
            try { await api('POST', '/api/logout', {}); } catch (e) {}
            try { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem('apache_hr_session'); sessionStorage.removeItem('apache_hr_me'); } catch (e) {}
            return { success: true };
        }
        if (path === '/api/me') { const b = await boot(); return { user: b.user }; }
        if (path === '/api/account' && method === 'GET') return api('GET', '/api/account', {});
        const dm = /^\/api\/data\/([^/]+)$/.exec(path);
        if (dm) {
            const name = decodeURIComponent(dm[1]);
            if (!/^[\w.-]{1,64}$/.test(name)) fail('اسم مجموعة بيانات غير صالح');
            if (method === 'GET') return { value: await getData(name) };
            if (method === 'PUT') { await putData(name, data && data.value); return { success: true }; }
        }
        if (/^\/api\/hr\//.test(path)) return call(method, path, data);
        fail('الخاصية دي اتنقلت لإعدادات البرنامج الرئيسية');
    }

    /* ---------- النسخ الاحتياطي (نفس صيغة ملف النسخة القديم) ---------- */
    const BACKUP_APP = 'apache-hr-backup';
    const UPLOAD_RE = /^uploads\/([\w.-]{1,150})$/;
    let pendingBackup = null;
    const isBackup = o => !!o && (o.app === BACKUP_APP || !!(o.meta && o.meta.app === BACKUP_APP));
    const enc = new TextEncoder();
    const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
    const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
    const mimeOf = n => ({ png: 'image/png', webp: 'image/webp', gif: 'image/gif' })[String(n).split('.').pop().toLowerCase()] || 'image/jpeg';
    const blobToB64 = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(b); });
    const b64ToBytes = b => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
    const pad2 = n => String(n).padStart(2, '0');
    function collectImageRefs(v, out) {
        if (typeof v === 'string') { const m = UPLOAD_RE.exec(v); if (m && okName(m[1])) out.add(m[1]); }
        else if (Array.isArray(v)) v.forEach(x => collectImageRefs(x, out));
        else if (v && typeof v === 'object') Object.values(v).forEach(x => collectImageRefs(x, out));
    }
    async function aesKey(password, salt, usage) {
        const base = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
    }
    async function encryptBlob(blob, password) {
        const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(password, salt, 'encrypt'), await blob.arrayBuffer());
        return new Blob(['{"app":"' + BACKUP_APP + '","format":1,"encrypted":true,"salt":"' + hex(salt) + '","iv":"' + hex(iv) + '","data":"', await blobToB64(new Blob([ct])), '"}'], { type: 'application/json' });
    }
    function downloadBlob(blob, name) {
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
        document.body.append(a); a.click(); setTimeout(() => { a.remove(); URL.revokeObjectURL(a.href); }, 5000);
    }
    async function exportBackup(password, onProgress, tag) {
        const all = await call('GET', '/api/hr/all');
        const refs = new Set(); collectImageRefs(all.kv, refs);
        const names = [...refs], urls = await getFileUrls(names), files = {}, missing = [];
        for (let i = 0; i < names.length; i++) {
            if (onProgress) onProgress(i + 1, names.length);
            try { const u = urls[names[i]]; if (!u) { missing.push(names[i]); continue; } const r = await fetch(u); if (!r.ok) { missing.push(names[i]); continue; } files[names[i]] = await blobToB64(await r.blob()); }
            catch (e) { missing.push(names[i]); }
        }
        const meta = { app: BACKUP_APP, format: 1, createdAt: new Date().toISOString(), createdBy: all.by, ws: curWs() };
        const parts = ['{"meta":', JSON.stringify(meta), ',"db":', JSON.stringify({ version: 1, nextId: 1, users: [], kv: all.kv }), ',"files":{'];
        let first = true;
        for (const n of Object.keys(files)) { parts.push((first ? '' : ',') + JSON.stringify(n) + ':"' + files[n] + '"'); first = false; }
        parts.push('}}');
        let blob = new Blob(parts, { type: 'application/json' });
        if (password) blob = await encryptBlob(blob, password);
        const d = new Date();
        const fname = 'Apache-HR-Backup' + (curWs() === 'b' ? '-2' : '') + (tag ? '_' + tag : '') + '_' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + '.json';
        downloadBlob(blob, fname);
        return { name: fname, size: blob.size, images: Object.keys(files).length, missing, encrypted: !!password };
    }
    async function inspectBackup(file, password) {
        pendingBackup = null;
        let o;
        try { o = JSON.parse(await file.text()); } catch (e) { fail('الملف ده مش نسخة احتياطية صالحة'); }
        if (!isBackup(o)) fail('الملف ده مش نسخة احتياطية من نظام الموارد البشرية');
        const encrypted = !!o.encrypted;
        if (encrypted) {
            if (!password) { const e = new Error('الملف محمي بكلمة سر'); e.needPassword = true; throw e; }
            try {
                const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(o.iv) }, await aesKey(password, unhex(o.salt), 'decrypt'), b64ToBytes(o.data));
                o = JSON.parse(new TextDecoder().decode(pt));
            } catch (e) { fail('كلمة السر غلط أو الملف تالف'); }
            if (!isBackup(o)) fail('الملف ده مش نسخة احتياطية من النظام');
        }
        const d = o.db, files = o.files || {};
        if (!d || !d.kv || typeof d.kv !== 'object' || Array.isArray(d.kv)) fail('بنية النسخة غير صالحة');
        if (!Object.keys(d.kv).every(k => /^[\w.-]{1,64}$/.test(k))) fail('أسماء المجموعات في النسخة غير صالحة');
        if (!Object.keys(files).every(n => okName(n) && typeof files[n] === 'string')) fail('الصور في النسخة غير صالحة');
        pendingBackup = o;
        return { encrypted, size: file.size, createdAt: o.meta && o.meta.createdAt, createdBy: o.meta && o.meta.createdBy,
            users: Array.isArray(d.users) ? d.users.length : 0, employees: Array.isArray(d.kv.employees) ? d.kv.employees.length : null,
            collections: Object.keys(d.kv).length, images: Object.keys(files).length };
    }
    // يرفع مجموعات البيانات على أجزاء (أول جزء بيمسح القديم لو wipe)
    async function importKv(kv, wipe, onStep) {
        const names = Object.keys(kv);
        let chunk = {}, size = 0, first = true, done = 0;
        const send = async () => {
            await call('POST', '/api/hr/import', { items: chunk, wipe: first && !!wipe });
            first = false; done += Object.keys(chunk).length; chunk = {}; size = 0; if (onStep) onStep(done, names.length);
        };
        for (const n of names) {
            const t = JSON.stringify(kv[n]);
            if (size && size + t.length > 3e6) await send();
            chunk[n] = kv[n]; size += t.length;
        }
        if (Object.keys(chunk).length || first) await send();
        await call('POST', '/api/hr/reconcile', {});
        CACHE.clear(); await refreshVers(true); notify(['*']);
    }
    // أي صورة مكتوبة جوه البيانات نفسها (data:image...) بتترفع كملف وتتكتب مكانها uploads/الاسم
    async function extractDataImages(kv, onProgress) {
        const found = [];
        const walk = (v, set) => {
            if (typeof v === 'string') return;
            if (Array.isArray(v)) { v.forEach((x, i) => { if (typeof x === 'string' && /^data:image\//.test(x) && x.length > 200) found.push([v, i, x]); else walk(x); }); return; }
            if (v && typeof v === 'object') Object.keys(v).forEach(k => { const x = v[k]; if (typeof x === 'string' && /^data:image\//.test(x) && x.length > 200) found.push([v, k, x, v.id]); else walk(x); });
        };
        walk(kv);
        const seen = new Map();
        for (let i = 0; i < found.length; i++) {
            if (onProgress) onProgress(i + 1, found.length);
            const [obj, k, data, id] = found[i];
            let ref = seen.get(data);
            if (!ref) { ref = await DataImg.upload(data, (id || 'img') + '_' + k); seen.set(data, ref); }
            obj[k] = ref;
        }
        return found.length;
    }
    async function applyBackup(onProgress) {
        const o = pendingBackup;
        if (!o) fail('اختار ملف النسخة الأول');
        const names = Object.keys(o.files || {});
        for (let i = 0; i < names.length; i++) {
            if (onProgress) onProgress(i + 1, names.length, 'الصور');
            await putFile(names[i], new Blob([b64ToBytes(o.files[names[i]])], { type: mimeOf(names[i]) }));
        }
        const kv = o.db.kv;
        await extractDataImages(kv, (i, n) => onProgress && onProgress(i, n, 'الصور جوه البيانات'));
        await importKv(kv, true, (i, n) => onProgress && onProgress(i, n, 'البيانات'));
        pendingBackup = null;
        return { users: 0, images: names.length };
    }

    /* ---------- نقل البيانات من فولدر النظام القديم (مرة واحدة) ----------
       الفولدر القديم فيه: data/apache-data.json + data/uploads + data/templates  و  data-b/... (النظام الثاني) */
    async function readOldFolder(fileList) {
        const out = { a: null, b: null };
        const all = [...fileList];
        for (const w of ['a', 'b']) {
            const dir = w === 'a' ? 'data' : 'data-b';
            const rel = f => { const p = String(f.webkitRelativePath || f.name).replace(/\\/g, '/'); const i = p.split('/').indexOf(dir); return i < 0 ? null : p.split('/').slice(i + 1).join('/'); };
            const mine = all.map(f => [f, rel(f)]).filter(x => x[1] != null);
            const main = mine.find(x => x[1] === 'apache-data.json');
            if (!main) continue;
            let db; try { const t = await main[0].text(); db = t.trim() ? JSON.parse(t) : null; } catch (e) { fail('ملف ' + dir + '/apache-data.json تالف — جرّب ملف apache-data.bak.json'); }
            if (!db) continue;
            const kv = db.kv && typeof db.kv === 'object' ? db.kv : {};
            const uploads = mine.filter(x => /^uploads\/[\w.-]+$/.test(x[1]) && okName(x[1].slice(8))).map(x => ({ name: x[1].slice(8), file: x[0] }));
            const tpls = mine.filter(x => /^templates\/[\w.-]+\.json$/.test(x[1])).map(x => ({ name: x[1].slice(10), file: x[0] }));
            const refs = new Set(); collectImageRefs(kv, refs);
            out[w] = { kv, uploads: uploads.filter(u => refs.has(u.name)), tpls, users: Array.isArray(db.users) ? db.users.length : 0,
                employees: Array.isArray(kv.employees) ? kv.employees.length : 0, collections: Object.keys(kv).length, refs: refs.size };
        }
        if (!out.a && !out.b) fail('مش لاقي data/apache-data.json جوه الفولدر ده — اختار فولدر نظام الموارد البشرية القديم نفسه (اللي فيه start.bat)');
        return out;
    }
    async function migrateWs(w, pack, onProgress) {
        const prev = curWs(); setWs(w);
        try {
            for (let i = 0; i < pack.uploads.length; i++) {
                if (onProgress) onProgress(w, 'الصور', i + 1, pack.uploads.length);
                const u = pack.uploads[i];
                await putFile(u.name, new Blob([await u.file.arrayBuffer()], { type: mimeOf(u.name) }));
            }
            const kv = JSON.parse(JSON.stringify(pack.kv));
            for (const t of pack.tpls) { const txt = await t.file.text(); if (txt.trim()) kv['tpl.' + t.name] = txt; }
            await extractDataImages(kv, (i, n) => onProgress && onProgress(w, 'الصور جوه البيانات', i, n));
            await importKv(kv, true, (i, n) => onProgress && onProgress(w, 'البيانات', i, n));
        } finally { setWs(prev); }
    }
    async function migrateFolder(pack, onProgress) {
        await boot();
        if (!BOOT.perms.admin) fail('النقل للمدير بس');
        const done = [];
        for (const w of ['a', 'b']) if (pack[w]) { await migrateWs(w, pack[w], onProgress); done.push(w); }
        CACHE.clear();
        return done;
    }

    return { ensure: boot, boot, api, request, onChange, notify, currentWs: curWs, setWs, NOT_LOGGED, SERVER: false, upUrl,
        putFile, getFileUrl, getFileUrls, delFile, putText, getText, exportBackup, inspectBackup, applyBackup, readOldFolder, migrateFolder,
        info: () => BOOT, refreshVers };
})();

/* ---------- الصور المكتوبة جوه البيانات (data:image) => ملف في Storage + مسار uploads/الاسم ---------- */
const DataImg = (() => {
    const done = new Map();   // dataURL -> ref
    async function upload(data, label) {
        if (done.has(data)) return done.get(data);
        const blob = await (await fetch(data)).blob();
        const ext = /png/.test(blob.type) ? 'png' : /webp/.test(blob.type) ? 'webp' : /gif/.test(blob.type) ? 'gif' : 'jpg';
        const name = String(label || 'img').replace(/[^\w-]/g, '_').slice(0, 60) + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6) + '.' + ext;
        await Store.putFile(name, blob);
        const ref = 'uploads/' + name;
        done.set(data, ref);
        return ref;
    }
    return { upload, done };
})();
