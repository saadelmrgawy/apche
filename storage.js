/**
 * storage.js — «إدارة شركة طلبات - شركة أباتشي» — v22: التخزين في Supabase (قاعدة بيانات Postgres) بدل جوجل شيت
 *
 * نفس الواجهة القديمة (Store.request / exportBackup / inspectBackup / applyBackup)
 * فباقي الصفحات (db.js / auth.js / *.html) متتغيّرش.
 *
 * البيانات بتتخزن في Supabase، والسيرفر هو Edge Function اسمها api (ملف supabase/functions/api/index.ts) — نفس مسارات Code.gs القديمة.
 * الجداول مقفولة على المتصفح تماماً: الصلاحيات (مدير / محرر / مشاهد لجهة) بتتأكد على السيرفر في كل طلب.
 * v22: «نقل البيانات من جوجل شيت» بيسحب كل حاجة من Code.gs القديم مرة واحدة (Store.migrateFromSheet)، و«تصدير لإكسل» (Store.exportExcel).
 * السحبة بتروح لمسارات /api/report/* (بتعدّي زي ما هي للسيرفر).
 * v7 (السرعة): نسخة من كل مجموعة بتتحفظ في المتصفح (IndexedDB) ومش بتتنزل تاني غير لو اتغيرت على السيرفر،
 *   وكل القراءات اللي بتطلع في نفس اللحظة بتتجمع في طلب واحد (/api/batch)، والتعديل بيبعت السجلات اللي اتغيرت بس (/api/patch).
 * كلمات المرور بتتشفّر (PBKDF2) في المتصفح بنفس الصيغة القديمة، فالنسخ الاحتياطية القديمة بتشتغل زي ما هي.
 */
const Store = (() => {
    // ⬇️⬇️⬇️ الصق هنا الـ Project URL بتاع Supabase (شكله https://xxxx.supabase.co) ⬇️⬇️⬇️
    const SUPABASE_URL = 'https://vapzbbivmambpfqbeavg.supabase.co';
    const API_URL = (window.APACHE_API_URL || String(SUPABASE_URL).replace(/\/+$/, '') + '/functions/v1/api');
    // رابط السيستم القديم (جوجل شيت) — بيستخدم بس في «نقل البيانات من جوجل شيت»
    const OLD_GAS_URL = 'https://script.google.com/macros/s/AKfycbxXLhsKVLyDpRsk0TI1IhmbsDTmhEtkHP6dA_8ZGuE_moDV0WScJAbtQiVRGKkZJQ50/exec';

    const SESSION_KEY = 'apache_hr_token';
    const ME_KEY = 'apache_hr_me';
    const INIT_KEY = 'apache_hr_init';
    const NOT_LOGGED = 'غير مسجل الدخول';
    const FRESH_MS = 20 * 1000;          // لو المجموعة اتأكدنا منها من أقل من 20 ثانية بنستخدمها من غير ما نسأل السيرفر
    const ME_MS = 10 * 60 * 1000;
    const OWNER_KEY = 'apache_cache_owner', FRESH_KEY = 'apache_hr_fresh', PF_KEY = 'apache_pf:';

    const fail = m => { throw new Error(m); };

    /* ---------- التوكن ---------- */
    const getToken = () => { try { return sessionStorage.getItem(SESSION_KEY) || ''; } catch (e) { return ''; } };
    const setToken = t => { sessionStorage.setItem(SESSION_KEY, t); sessionStorage.removeItem(ME_KEY); };
    const clearToken = () => { try { sessionStorage.removeItem(SESSION_KEY); sessionStorage.removeItem(ME_KEY); } catch (e) {} };

    /* ---------- الاتصال بالسيرفر (Supabase Edge Function) ----------
       text/plain ومن غير أي headers زيادة عشان المتصفح ميعملش preflight (طلب واحد بدل اتنين = أسرع) */
    async function post(url, body) {
        let r;
        try {
            r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' });
        } catch (e) { const x = new Error('تعذر الاتصال بالسيرفر. اتأكد من الإنترنت'); x.net = true; throw x; }
        return r;
    }
    async function rpc(method, path, data, tries) {
        const body = { method, path, data: data || {}, token: getToken() };
        let r;
        try { r = await post(API_URL, body); }
        catch (e) {
            // النت فصل لحظة: نعيد القراءة مرتين قبل ما نقول فيه مشكلة
            if (method === 'GET' && (tries || 0) < 2) { await new Promise(ok => setTimeout(ok, 600 * ((tries || 0) + 1))); return rpc(method, path, data, (tries || 0) + 1); }
            throw e;
        }
        if (r.status === 401) throw new Error('السيرفر رافض الطلب (401). من Supabase افتح Edge Functions ← api ← Details واقفل «Enforce JWT verification» وبعدين Save.');
        if (r.status === 404) throw new Error('السيرفر مش لاقي الفنكشن (404). اتأكد إن اسم الـ Edge Function هو api بالظبط وإنها اتعملها Deploy.');
        if (r.status === 546 || r.status === 503 || r.status === 502 || r.status === 504) {
            if (method === 'GET' && (tries || 0) < 2) { await new Promise(ok => setTimeout(ok, 800)); return rpc(method, path, data, (tries || 0) + 1); }
            throw new Error('السيرفر مشغول دلوقتي (' + r.status + '). جرّب تاني كمان شوية.');
        }
        let j;
        try { j = await r.json(); }
        catch (e) { throw new Error('رد غير صالح من السيرفر (' + r.status + '). اتأكد إن الـ Edge Function اسمها api وإن الكود اتلصق كله.'); }
        if (!j.ok) { if (j.error === NOT_LOGGED) clearToken(); throw new Error(j.error); }
        return j.result;
    }
    // السيستم القديم (Apps Script) — للنقل بس
    async function gasRpc(url, token, method, path, data) {
        let r;
        try { r = await post(url, { method, path, data: data || {}, token }); }
        catch (e) { throw new Error('تعذر الاتصال بجوجل شيت (السيستم القديم). اتأكد من الإنترنت ومن الرابط'); }
        let j;
        try { j = await r.json(); } catch (e) { throw new Error('رد غير صالح من السيستم القديم. اتأكد إن الرابط بينتهي بـ /exec'); }
        if (!j.ok) throw new Error('السيستم القديم: ' + j.error);
        return j.result;
    }

    // كل الكتابات بتتنفذ ورا بعض، والقراءة بتستنى أي كتابة شغالة (عشان تقرا اللي لسه كاتبه)
    let chain = Promise.resolve();
    // v26: تعديل الحسابات بيمسح القراءات المتخزنة (عشان قايمة المستخدمين تتحدّث فوراً)
    const qUsers = fn => queue(async () => { try { return await fn(); } finally { other = new Map(); } });
    function queue(fn) {
        const p = chain.then(fn);
        chain = p.catch(() => {});
        return p;
    }

    /* ---------- كاش المجموعات (v7) ----------
       cache[name] = { ver, value } في الذاكرة + نسخة في IndexedDB تفضل بين الصفحات.
       كل قراءة بتبعت رقم النسخة، ولو متغيرتش السيرفر بيرد «notModified» من غير ما يبعت البيانات تاني. */
    const cache = {};
    const clone = v => v == null ? v : structuredClone(v);
    let idbP = null;
    function idb() {
        if (!idbP) idbP = new Promise(res => {
            try {
                const r = indexedDB.open('apache-cache', 1);
                r.onupgradeneeded = () => r.result.createObjectStore('col');
                r.onsuccess = () => res(r.result);
                r.onerror = () => res(null);
            } catch (e) { res(null); }
        });
        return idbP;
    }
    async function idbDo(mode, fn) {
        const d = await idb(); if (!d) return undefined;
        return new Promise(res => {
            try { const tx = d.transaction('col', mode), st = tx.objectStore('col'), r = fn(st); tx.oncomplete = () => res(r && r.result); tx.onerror = tx.onabort = () => res(undefined); }
            catch (e) { res(undefined); }
        });
    }
    const idbGet = name => idbDo('readonly', st => st.get(name));
    const idbPut = (name, c) => idbDo('readwrite', st => st.put({ ver: c.ver, value: c.value }, name));
    const idbDel = name => idbDo('readwrite', st => st.delete(name));
    const idbClear = () => idbDo('readwrite', st => st.clear());
    async function cached(name) {
        if (cache[name]) return cache[name];
        const e = await idbGet(name);
        if (e && e.ver && !cache[name]) cache[name] = { ver: e.ver, value: e.value };
        return cache[name] || null;
    }
    function freshMap() { try { return JSON.parse(sessionStorage.getItem(FRESH_KEY)) || {}; } catch (e) { return {}; } }
    function markFresh(name) { try { const m = freshMap(); m[name] = Date.now(); sessionStorage.setItem(FRESH_KEY, JSON.stringify(m)); } catch (e) {} }
    function unFresh(name) { try { if (name) { const m = freshMap(); delete m[name]; sessionStorage.setItem(FRESH_KEY, JSON.stringify(m)); } else sessionStorage.removeItem(FRESH_KEY); } catch (e) {} }
    const isFresh = name => Date.now() - (freshMap()[name] || 0) < FRESH_MS;
    // نتايج القراءات التانية (السحبة/التارجت ...) بتتحفظ 20 ثانية بس، وبتتمسح مع أي تعديل
    let other = new Map();
    // تبويبات تانية في نفس المتصفح بتعرف بأي تعديل
    const SCH = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('apache-store') : null;
    function dropLocal(name) {
        other = new Map();
        if (name) { delete cache[name]; unFresh(name); } else { Object.keys(cache).forEach(k => delete cache[k]); unFresh(); }
    }
    if (SCH) SCH.onmessage = e => dropLocal(e.data && e.data.name);
    function changed(name) { dropLocal(name); try { if (SCH) SCH.postMessage({ name: name || '' }); } catch (e) {} }
    async function clearAllCache() { dropLocal(); await idbClear(); }

    /* ---------- تجميع القراءات: كل الطلبات اللي بتطلع في نفس اللحظة بتروح في طلب واحد ---------- */
    let NO_BATCH = false, NO_PATCH = false, NO_VERS = false;
    const isMissing = e => /^غير موجود$/.test(String(e && e.message));   // Code.gs قديم (لسه متنشرش النسخة الجديدة)
    let pend = [], timer = null;
    function batched(path, data) {
        if (NO_BATCH) return rpc('GET', path, data);
        return new Promise((res, rej) => { pend.push({ path, data, res, rej }); if (!timer) timer = setTimeout(flush, 30); });
    }
    async function flush() {
        const items = pend; pend = []; timer = null;
        const one = async x => { try { x.res(await rpc('GET', x.path, x.data)); } catch (e) { x.rej(e); } };
        if (items.length === 1) return one(items[0]);
        let out;
        try { out = await rpc('POST', '/api/batch', { reqs: items.map(x => ({ method: 'GET', path: x.path, data: x.data || {} })) }); }
        catch (e) {
            if (isMissing(e)) { NO_BATCH = true; return items.forEach(one); }
            return items.forEach(x => x.rej(e));
        }
        items.forEach((x, i) => {
            const r = out.res && out.res[i];
            if (r && r.ok) return x.res(r.result);
            const msg = r ? r.error : 'رد غير صالح من السيرفر';
            if (msg === NOT_LOGGED) clearToken();
            x.rej(new Error(msg));
        });
    }

    // الصفحة بتفتكر هي بتقرا إيه، فالمرة الجاية بتطلبه كله مرة واحدة أول ما تفتح
    const pfKey = () => PF_KEY + (typeof location !== 'undefined' ? location.pathname.split('/').pop() || 'index.html' : '');
    let pfSeen = null;
    function learn(path) {
        try {
            if (!pfSeen) pfSeen = new Set(JSON.parse(localStorage.getItem(pfKey()) || '[]'));
            if (pfSeen.has(path) || pfSeen.size >= 25) return;
            pfSeen.add(path); localStorage.setItem(pfKey(), JSON.stringify([...pfSeen]));
        } catch (e) {}
    }

    const inflight = new Map();
    async function readCol(name) {
        if (inflight.has(name)) return clone(await inflight.get(name));
        const p = (async () => {
            await chain;
            let c = await cached(name);
            if (c && isFresh(name)) return c.value;
            let r = await batched('/api/data/' + encodeURIComponent(name), { ver: c ? c.ver : undefined });
            if (r.notModified && !cache[name]) r = await batched('/api/data/' + encodeURIComponent(name), {});
            if (r.notModified) { markFresh(name); return cache[name].value; }
            c = { ver: r.ver, value: r.value };
            cache[name] = c; markFresh(name);
            if (r.value != null) idbPut(name, c); else idbDel(name);
            return c.value;
        })();
        inflight.set(name, p);
        try { return clone(await p); } finally { inflight.delete(name); }
    }
    async function readOther(path, data) {
        const k = path + '|' + JSON.stringify(data || {}), hit = other.get(k);
        if (hit && Date.now() - hit.at < FRESH_MS) return clone(await hit.p);
        await chain;
        const p = batched(path, data);
        const ent = { at: Date.now(), p }; other.set(k, ent);
        try { return clone(await p); } catch (e) { if (other.get(k) === ent) other.delete(k); throw e; }
    }

    // الفرق بين النسخة المتخزنة والجديدة (بالـ id) — لو مينفعش بيرجع null والمجموعة بتتبعت كاملة
    const plainId = o => o && typeof o === 'object' && !Array.isArray(o) && o.id != null && String(o.id) !== '';
    function diff(old, value) {
        if (!Array.isArray(old) || !Array.isArray(value) || !value.length) return null;
        if (!old.every(plainId) || !value.every(plainId)) return null;
        const om = new Map();
        for (const o of old) { const k = String(o.id); if (om.has(k)) return null; om.set(k, o); }
        const seen = new Set(), up = [];
        for (const o of value) {
            const k = String(o.id); if (seen.has(k)) return null; seen.add(k);
            const was = om.get(k);
            if (!was || JSON.stringify(was) !== JSON.stringify(o)) up.push(o);
        }
        const rm = [...om.keys()].filter(k => !seen.has(k));
        if (up.length + rm.length > 150) return null;
        return { up, rm };
    }
    function mergeInto(list, d) {
        const rm = new Set(d.rm), up = new Map(d.up.map(o => [String(o.id), o]));
        const out = (Array.isArray(list) ? list : []).filter(o => !rm.has(String(o.id))).map(o => { const k = String(o.id); if (up.has(k)) { const n = up.get(k); up.delete(k); return n; } return o; });
        return out.concat([...up.values()]);
    }
    async function writeCol(name, path, value) {
        try {
            const c = await cached(name);
            let ver = null;
            const d = c && !NO_PATCH ? diff(c.value, value) : null;
            if (d && !d.up.length && !d.rm.length) ver = c.ver;   // مفيش أي تغيير
            else if (d) {
                try {
                    const pp = base => rpc('POST', '/api/patch/' + encodeURIComponent(name), { base, upsert: d.up, remove: d.rm });
                    let r = await pp(c.ver);
                    if (r.stale) {
                        // حد تاني عدّل في نفس الوقت: بنجيب آخر نسخة ونطبّق تعديلاتك إنت بس عليها (من غير ما نمسح تعديله)
                        const lt = await rpc('GET', path, {});
                        if (lt && lt.ver) r = await pp(lt.ver);
                        if (!r.stale) value = mergeInto(lt.value, d);
                    }
                    if (!r.stale) ver = r.ver;
                } catch (e) { if (isMissing(e)) NO_PATCH = true; else throw e; }
            }
            if (!ver) ver = (await rpc('PUT', path, { value })).ver;
            changed(name);
            cache[name] = { ver, value: clone(value) }; markFresh(name);
            if (value != null) await idbPut(name, cache[name]); else await idbDel(name);
            return { success: true };
        } catch (e) { changed(name); await idbDel(name); throw e; }
    }

    /* ---------- التشفير (كلمات المرور) ---------- */
    const enc = new TextEncoder();
    const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
    const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
    async function pbkdf2(text, salt) {
        const key = await crypto.subtle.importKey('raw', enc.encode(text), 'PBKDF2', false, ['deriveBits']);
        return hex(await crypto.subtle.deriveBits(
            { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, key, 256));
    }
    async function hashSecret(text) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        return hex(salt) + ':' + await pbkdf2(String(text), salt);
    }
    function generateRandomPassword(len) {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
        const arr = new Uint32Array(len);
        crypto.getRandomValues(arr);
        return Array.from(arr, n => chars[n % chars.length]).join('');
    }

    /* ---------- نوافذ ---------- */
    function makeOverlay(title, text, buttons, fields) {
        const old = document.getElementById('apache-store-overlay');
        if (old) old.remove();
        const el = document.createElement('div');
        el.id = 'apache-store-overlay';
        el.setAttribute('dir', 'rtl');
        el.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.94);display:flex;' +
            'align-items:center;justify-content:center;padding:20px;font-family:Cairo,Tahoma,sans-serif;color:#fff;overflow:auto;';
        const card = document.createElement('div');
        card.style.cssText = 'max-width:520px;width:100%;background:#0f0f0f;border:1px solid #2a2a2a;border-radius:22px;' +
            'padding:34px;text-align:center;border-top:3px solid #FFC72C;box-shadow:0 30px 60px rgba(0,0,0,.8);';
        const h = document.createElement('h3');
        h.textContent = title;
        h.style.cssText = 'font-size:1.25rem;margin:0 0 12px;font-weight:800;';
        const p = document.createElement('p');
        p.textContent = text;
        p.style.cssText = 'color:#aaa;font-size:.88rem;line-height:1.8;margin:0 0 22px;white-space:pre-line;text-align:right;';
        const msg = document.createElement('div');
        msg.style.cssText = 'color:#FF1A1A;font-size:.8rem;font-weight:700;margin-top:14px;min-height:18px;';
        card.append(h, p);
        const inputs = {};
        (fields || []).forEach(f => {
            const lb = document.createElement('label');
            lb.textContent = f.label;
            lb.style.cssText = 'display:block;text-align:right;color:#ccc;font-size:.8rem;margin:0 0 6px;';
            const inp = document.createElement('input');
            inp.value = f.value || '';
            inp.placeholder = f.placeholder || '';
            inp.inputMode = f.inputMode || 'text';
            if (f.type) inp.type = f.type;
            inp.dir = 'ltr';
            inp.style.cssText = 'display:block;width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1.5px solid #2a2a2a;' +
                'background:#000;color:#fff;font-family:inherit;font-size:.95rem;margin-bottom:14px;';
            inputs[f.key] = inp;
            card.append(lb, inp);
        });
        (buttons || []).forEach(b => {
            const btn = document.createElement('button');
            btn.textContent = b.label;
            btn.style.cssText = 'display:block;width:100%;padding:14px;border-radius:12px;border:1.5px solid ' +
                (b.primary ? '#FFC72C' : '#2a2a2a') + ';background:' + (b.primary ? '#FFC72C' : '#000') +
                ';color:' + (b.primary ? '#000' : '#fff') + ';font-weight:900;font-size:.95rem;cursor:pointer;' +
                'font-family:inherit;margin-bottom:10px;';
            btn.onclick = b.onClick;
            card.append(btn);
        });
        card.append(msg);
        el.append(card);
        (document.body || document.documentElement).append(el);
        return {
            close: () => el.remove(),
            setMsg: t => { msg.textContent = t; },
            values: () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value]))
        };
    }

    function showNewInstallModal(creds) {
        const text =
            '✅ تم إنشاء قاعدة البيانات على Supabase.\n\n' +
            'حساب مدير النظام:\n\n' +
            '👤 اسم المستخدم:\n' + creds.username + '\n\n' +
            '🔑 كلمة المرور:\n' + creds.password + '\n\n' +
            '🆔 الرقم القومي (لاستعادة كلمة المرور لو نسيتها):\n' + creds.nationalId + '\n\n' +
            '⚠️ احتفظ بالبيانات دي في مكان آمن — مش هتظهر تاني.';
        let ui;
        ui = makeOverlay('🎉 النظام جاهز للاستخدام', text, [
            { label: 'حفظت البيانات — ابدأ الآن', primary: true, onClick: () => ui.close() }
        ]);
        try {
            console.info('%c📌 بيانات مدير النظام (احفظها):', 'color:#FFC72C;font-weight:bold;font-size:14px');
            console.info('  Username:', creds.username, ' Password:', creds.password, ' National ID:', creds.nationalId);
        } catch (e) {}
    }

    // أول تشغيل: يا إما ننقل البيانات من السيستم القديم (جوجل شيت)، يا إما نبدأ فاضي بحساب مدير جديد
    function firstRunUI() {
        return new Promise(resolve => {
            let ui;
            const fresh = () => {
                const submit = async () => {
                    const v = ui.values();
                    const username = v.username.trim(), fullName = v.fullName.trim(), nid = v.nid.trim();
                    if (!username) return ui.setMsg('اسم المستخدم مطلوب');
                    if (!/^\d{14}$/.test(nid)) return ui.setMsg('الرقم القومي لازم يكون 14 رقم');
                    ui.setMsg('جاري الإنشاء...');
                    const password = generateRandomPassword(16);
                    try {
                        await rpc('POST', '/api/init', { username, fullName, nationalId: nid, passHash: await hashSecret(password), passPlain: password });
                    } catch (e) {
                        if (/مُعدّ بالفعل/.test(e.message)) { ui.close(); return resolve(); }
                        return ui.setMsg(e.message);
                    }
                    ui.close();
                    showNewInstallModal({ username, password, nationalId: nid });
                    resolve();
                };
                ui = makeOverlay('بداية جديدة من غير بيانات',
                    'اكتب بيانات مدير النظام، وهيتولّد له كلمة مرور عشوائية تظهر لك مرة واحدة.\n' +
                    'الرقم القومي هو اللي بيستخدم لاستعادة كلمة المرور.',
                    [{ label: 'إنشاء حساب المدير', primary: true, onClick: submit }, { label: 'رجوع', onClick: () => choose() }],
                    [
                        { key: 'username', label: 'اسم المستخدم', value: 'admin' },
                        { key: 'fullName', label: 'الاسم الكامل' },
                        { key: 'nid', label: 'الرقم القومي (14 رقم)', inputMode: 'numeric' }
                    ]);
            };
            const move = () => {
                let busy = false;
                const submit = async () => {
                    if (busy) return;
                    const v = ui.values();
                    if (!v.username.trim() || !v.password) return ui.setMsg('اكتب اسم المستخدم والباسورد بتوع السيستم القديم');
                    busy = true;
                    try {
                        const r = await migrateFromSheet({ url: v.url, username: v.username, password: v.password, onProgress: t => ui.setMsg(t) });
                        clearToken();
                        ui.close();
                        let done;
                        done = makeOverlay('✅ البيانات اتنقلت لـ Supabase', migrateSummary(r) +
                            '\n\nادخل دلوقتي بنفس اسم المستخدم والباسورد القديمين (كل الحسابات اتنقلت زي ما هي).',
                            [{ label: 'تمام — ادخل', primary: true, onClick: () => { done.close(); resolve(); } }]);
                    } catch (e) { busy = false; ui.setMsg(e.message); }
                };
                ui = makeOverlay('نقل البيانات من جوجل شيت',
                    'اكتب اسم المستخدم والباسورد بتوع مدير النظام في السيستم القديم.\n' +
                    'هيتنقل كل حاجة: الحسابات، المناديب، الهيكلة، التارجت، السحبات، وسجل الحسابات. متقفلش الصفحة لحد ما يخلص.',
                    [{ label: 'ابدأ النقل', primary: true, onClick: submit }, { label: 'رجوع', onClick: () => choose() }],
                    [
                        { key: 'username', label: 'اسم المستخدم (القديم)', value: 'admin' },
                        { key: 'password', label: 'الباسورد (القديم)', type: 'password' },
                        { key: 'url', label: 'رابط السيستم القديم (سيبه زي ما هو)', value: OLD_GAS_URL }
                    ]);
            };
            const choose = () => {
                ui = makeOverlay('أهلاً بيك في السيستم الجديد (Supabase)',
                    'قاعدة البيانات الجديدة لسه فاضية.\nلو عندك بيانات على السيستم القديم (جوجل شيت) انقلها كلها بضغطة واحدة.',
                    [{ label: 'نقل بياناتي من جوجل شيت', primary: true, onClick: move }, { label: 'بداية جديدة من غير بيانات', onClick: fresh }]);
            };
            choose();
        });
    }
    function migrateSummary(r) {
        const f = n => Number(n || 0).toLocaleString('en-US');
        return 'اتنقل: ' + f(r.users) + ' حساب، ' + f(r.couriers) + ' مندوب، ' + f(r.collections) + ' جدول بيانات،\n' +
            'و' + f(r.reportRows) + ' صف سحبة (' + f(r.days) + ' يوم)، و' + f(r.audit) + ' سطر من سجل الحسابات.';
    }

    /* ---------- v22: نقل كل البيانات من جوجل شيت (Code.gs القديم) ----------
       1) بندخل على السيستم القديم بحساب المدير  2) بنسحب كل حاجة الأول (عشان لو حصل مشكلة في النص مايتكتبش نص بيانات)
       3) بنكتبها في Supabase: الحسابات والجداول مرة واحدة، والسحبة على دفعات، وبعدين الساعات اليومية بتتحسب من جديد. */
    async function migrateFromSheet(o) {
        const url = String(o.url || OLD_GAS_URL).trim(), p = o.onProgress || (() => {});
        const username = String(o.username || '').trim();
        if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) fail('رابط السيستم القديم غلط (لازم يبدأ بـ https://script.google.com)');
        if (!window.crypto || !crypto.subtle) fail('المتصفح غير مدعوم');
        p('بدخل على السيستم القديم...');
        const { salt } = await gasRpc(url, '', 'POST', '/api/login-salt', { username });
        const proof = await pbkdf2(String(o.password || ''), unhex(salt));
        const lg = await gasRpc(url, '', 'POST', '/api/login', { username, proof });
        const tok = lg.token;
        if (!lg.user || lg.user.role !== 'admin') fail('لازم تدخل بحساب مدير النظام في السيستم القديم');
        p('بسحب الحسابات وكل الجداول من جوجل شيت...');
        const snap = await gasRpc(url, tok, 'GET', '/api/backup');
        let audit = [];
        try { audit = (await gasRpc(url, tok, 'GET', '/api/audit', { limit: 3000 })).rows || []; } catch (e) {}
        const idx = await gasRpc(url, tok, 'GET', '/api/report/index');
        const dates = (idx.dates || []).filter(d => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date));
        const months = [...new Set(dates.map(d => d.date.slice(0, 7)))].sort();
        const parts = [];
        for (let i = 0; i < months.length; i++) {
            p('بسحب السحبة من جوجل شيت: شهر ' + months[i] + ' (' + (i + 1) + ' من ' + months.length + ')');
            const r = await gasRpc(url, tok, 'GET', '/api/report/rows', { from: months[i] + '-01', to: months[i] + '-31' });
            const cols = r.cols || RCOLS, map = RCOLS.map(c => cols.indexOf(c));
            parts.push((r.rows || []).map(a => map.map(j => j < 0 ? null : a[j])));
        }
        const total = parts.reduce((a, x) => a + x.length, 0);
        const kv = Object.assign({}, snap.kv || {});
        delete kv.dailyHours;                       // بتتحسب من جديد من السحبة
        p('بكتب الحسابات والجداول في Supabase...');
        const mg = await rpc('POST', '/api/migrate', { users: snap.users, kv, nextId: snap.nextId, audit, asUser: username });
        setToken(mg.token);
        let done = 0;
        for (const rows of parts) {
            for (let i = 0; i < rows.length; i += 4000) {
                const part = rows.slice(i, i + 4000);
                await rpc('POST', '/api/report/put', { rows: part });
                done += part.length;
                p('بنقل السحبة: ' + done.toLocaleString('en-US') + ' من ' + total.toLocaleString('en-US') + ' صف');
            }
        }
        p('بحسب الساعات اليومية...');
        await rpc('POST', '/api/report/rebuild', {});
        try { await gasRpc(url, tok, 'POST', '/api/logout'); } catch (e) {}
        await clearAllCache();
        await setOwner(mg.user && mg.user.username);
        return { users: (snap.users || []).length, couriers: Array.isArray(kv.couriers) ? kv.couriers.length : 0, collections: Object.keys(kv).length,
            reportRows: done, days: dates.length, audit: audit.length };
    }
    const RCOLS = ['date', 'id', 'planned', 'worked', 'shifts', 'breakH', 'late', 'earlyOut', 'noShow', 'excused',
        'orders', 'ordersDone', 'deliv', 'delivDone', 'lostH', 'lostEarn', 'notif', 'accepted', 'cancelled', 'gpsPick', 'gpsDrop'];

    /* ---------- v22: تصدير كل البيانات لملف إكسل (يتفتح في جوجل شيت) ----------
       تاب لكل جدول + تاب للسحبة كلها + تاب للحسابات (من غير الباسوردات). */
    function loadXlsx() {
        if (window.XLSX) return Promise.resolve();
        return new Promise((ok, no) => {
            const s = document.createElement('script');
            s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
            s.onload = ok; s.onerror = () => no(new Error('تعذر تحميل مكتبة الإكسل. اتأكد من الإنترنت'));
            document.head.append(s);
        });
    }
    async function exportExcel(onProgress) {
        const p = onProgress || (() => {});
        await ensure();
        await chain;
        p('بجهّز مكتبة الإكسل...');
        await loadXlsx();
        p('بسحب كل الجداول...');
        const snap = await rpc('GET', '/api/backup');
        const idx = await rpc('GET', '/api/report/index');
        const months = [...new Set((idx.dates || []).map(d => d.date.slice(0, 7)))].sort();
        const wb = XLSX.utils.book_new(), used = new Set();
        const tab = name => { let n = String(name).replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31) || 'Sheet', k = 2; while (used.has(n)) n = String(name).slice(0, 28) + ' ' + k++; used.add(n); return n; };
        const cell = v => v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : v;
        const addObjs = (name, list) => {
            const keys = []; const seen = new Set();
            list.forEach(o => Object.keys(o).forEach(k => { if (!seen.has(k)) { seen.add(k); keys.push(k); } }));
            const aoa = [keys].concat(list.map(o => keys.map(k => cell(o[k]))));
            XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), tab(name));
        };
        Object.keys(snap.kv || {}).sort().forEach(name => {
            if (name === 'dailyHours') return;       // بتتحسب من السحبة
            const v = snap.kv[name];
            if (Array.isArray(v) && v.length && v.every(o => o && typeof o === 'object' && !Array.isArray(o))) addObjs(name, v);
            else if (v && typeof v === 'object' && !Array.isArray(v)) addObjs(name, Object.keys(v).map(k => ({ key: k, value: cell(v[k]) })));
            else if (Array.isArray(v) && v.length) addObjs(name, v.map(x => ({ value: cell(x) })));
        });
        const rep = [RCOLS];
        for (let i = 0; i < months.length; i++) {
            p('بسحب السحبة: شهر ' + months[i] + ' (' + (i + 1) + ' من ' + months.length + ')');
            const r = await rpc('GET', '/api/report/all', { month: months[i] });
            (r.rows || []).forEach(a => rep.push(a.map(x => x == null ? '' : x)));
        }
        if (rep.length > 1) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rep), tab('report (السحبة)'));
        addObjs('users (الحسابات)', (snap.users || []).map(u => ({ id: u.id, username: u.username, fullName: u.fullName || '', role: u.role, scopeType: u.scopeType || '', scopeName: u.scopeName || '', phone: u.phone || '', createdAt: u.createdAt || '' })));
        p('بكتب الملف...');
        const d = new Date(), name = 'Apache-Data_' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '.xlsx';
        XLSX.writeFile(wb, name, { compression: true });
        return { name, sheets: wb.SheetNames.length, reportRows: rep.length - 1 };
    }

    /* ---------- الاتصال والتهيئة ---------- */
    let readyPromise = null;
    async function connect() {
        if (!window.crypto || !crypto.subtle) {
            makeOverlay('تعذر التشغيل', 'المتصفح لا يدعم التشفير المطلوب. استخدم Google Chrome أو Microsoft Edge أو Safari حديث، وعلى رابط https.', []);
            throw new Error('المتصفح غير مدعوم');
        }
        if (!window.APACHE_API_URL && (!SUPABASE_URL || /PASTE_/.test(SUPABASE_URL))) {
            makeOverlay('إعداد ناقص', 'افتح ملف storage.js وحط الـ Project URL بتاع Supabase في SUPABASE_URL (شكله https://xxxx.supabase.co).', []);
            throw new Error('SUPABASE_URL غير مضبوط في storage.js');
        }
        if (sessionStorage.getItem(INIT_KEY) === '1') return;
        const st = await rpc('GET', '/api/status');
        if (!st.initialized) await firstRunUI();
        sessionStorage.setItem(INIT_KEY, '1');
    }
    function ensure() {
        if (!readyPromise) readyPromise = connect().catch(e => { readyPromise = null; throw e; });
        return readyPromise;
    }

    /* ---------- الصور: غير مدعومة (محدش من الصفحات بيستخدمها) ---------- */
    const okName = n => /^[\w.-]{1,150}$/.test(n) && !n.includes('..') && /\.(jpe?g|png|webp|gif)$/i.test(n);
    async function putFile() { throw new Error('رفع الصور غير مدعوم'); }
    async function getFileUrl() { return ''; }
    async function delFile() {}

    /* ---------- النسخ الاحتياطي والاستعادة (نفس الصيغة القديمة) ---------- */
    const BACKUP_APP = 'apache-hr-backup';
    let pendingBackup = null;
    const isBackup = o => !!o && (o.app === BACKUP_APP || !!(o.meta && o.meta.app === BACKUP_APP));
    const blobToB64 = b => new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result).split(',')[1] || '');
        r.onerror = () => rej(r.error);
        r.readAsDataURL(b);
    });
    const b64ToBytes = b => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
    const pad2 = n => String(n).padStart(2, '0');
    async function aesKey(password, salt, usage) {
        const base = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' },
            base, { name: 'AES-GCM', length: 256 }, false, [usage]);
    }
    async function encryptBlob(blob, password) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(password, salt, 'encrypt'), await blob.arrayBuffer());
        return new Blob(['{"app":"' + BACKUP_APP + '","format":1,"encrypted":true,"salt":"' + hex(salt) + '","iv":"' + hex(iv) + '","data":"',
            await blobToB64(new Blob([ct])), '"}'], { type: 'application/json' });
    }
    function downloadBlob(blob, name) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.append(a);
        a.click();
        setTimeout(() => { a.remove(); URL.revokeObjectURL(a.href); }, 5000);
    }

    async function exportBackup(password, onProgress, tag) {
        await ensure();
        await chain;
        const snap = await rpc('GET', '/api/backup');   // للمدير فقط (السيرفر بيتأكد)
        const meta = { app: BACKUP_APP, format: 1, createdAt: new Date().toISOString(), createdBy: snap.by };
        const body = JSON.stringify({ meta, db: { version: 1, nextId: snap.nextId, users: snap.users, kv: snap.kv }, files: {} });
        let blob = new Blob([body], { type: 'application/json' });
        if (password) blob = await encryptBlob(blob, password);
        const d = new Date();
        const fname = 'Apache-HR-Backup' + (tag ? '_' + tag : '') + '_' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
            '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + '.json';
        downloadBlob(blob, fname);
        return { name: fname, size: blob.size, images: 0, missing: [], encrypted: !!password };
    }

    async function inspectBackup(file, password) {
        pendingBackup = null;
        let o;
        try { o = JSON.parse(await file.text()); } catch (e) { fail('الملف ده مش نسخة احتياطية صالحة'); }
        if (!isBackup(o)) fail('الملف ده مش نسخة احتياطية من النظام');
        const encrypted = !!o.encrypted;
        if (encrypted) {
            if (!password) { const e = new Error('الملف محمي بكلمة سر'); e.needPassword = true; throw e; }
            try {
                const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(o.iv) },
                    await aesKey(password, unhex(o.salt), 'decrypt'), b64ToBytes(o.data));
                o = JSON.parse(new TextDecoder().decode(pt));
            } catch (e) { fail('كلمة السر غلط أو الملف تالف'); }
            if (!isBackup(o)) fail('الملف ده مش نسخة احتياطية من النظام');
        }
        const d = o.db, files = o.files || {};
        if (!d || !Array.isArray(d.users) || !d.users.length || !d.kv || typeof d.kv !== 'object' || Array.isArray(d.kv)) fail('بنية النسخة غير صالحة');
        const okUser = u => u && Number.isInteger(u.id) && String(u.username || '').trim() && ['admin', 'user', 'viewer'].includes(u.role) &&
            /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(u.passHash));
        if (!d.users.every(okUser)) fail('بيانات المستخدمين في النسخة غير صالحة');
        if (!d.users.some(u => u.role === 'admin')) fail('النسخة مفيهاش حساب مدير');
        if (!Object.keys(d.kv).every(k => /^[\w.-]{1,64}$/.test(k) && k[0] !== '_')) fail('أسماء المجموعات في النسخة غير صالحة');
        if (!Object.keys(files).every(n => okName(n) && typeof files[n] === 'string')) fail('الصور في النسخة غير صالحة');

        pendingBackup = o;
        return {
            encrypted, size: file.size,
            createdAt: o.meta && o.meta.createdAt, createdBy: o.meta && o.meta.createdBy,
            users: d.users.length,
            employees: Array.isArray(d.kv.employees) ? d.kv.employees.length : null,
            collections: Object.keys(d.kv).length,
            images: Object.keys(files).length
        };
    }

    async function applyBackup(onProgress) {
        const o = pendingBackup;
        if (!o) fail('اختار ملف النسخة الأول');
        await ensure();
        await qUsers(() => rpc('POST', '/api/restore', { users: o.db.users, kv: o.db.kv, nextId: o.db.nextId }));
        await clearAllCache();
        pendingBackup = null;
        clearToken();
        return { users: o.db.users.length, images: 0 };
    }

    // النسخة المحفوظة في المتصفح بتاعة مستخدم واحد: لو حد تاني دخل أو حصل خروج بتتمسح
    async function setOwner(u) {
        let cur = ''; try { cur = localStorage.getItem(OWNER_KEY) || ''; } catch (e) {}
        if (!u || cur !== String(u)) await clearAllCache();
        try { if (u) localStorage.setItem(OWNER_KEY, String(u)); else localStorage.removeItem(OWNER_KEY); } catch (e) {}
    }

    /* ---------- الراوتر: نفس مسارات النظام القديم ---------- */
    async function request(method, url, data) {
        data = data || {};
        const path = String(url).split('?')[0];
        const route = method + ' ' + path;
        await ensure();

        if (route === 'POST /api/login') {
            const username = String(data.username || '').trim();
            const { salt } = await rpc('POST', '/api/login-salt', { username });
            const proof = await pbkdf2(String(data.password || ''), unhex(salt));
            const out = await rpc('POST', '/api/login', { username, proof });
            setToken(out.token);
            await setOwner(out.user && out.user.username);
            return { success: true, user: out.user };
        }
        if (route === 'POST /api/logout') {
            try { await rpc('POST', '/api/logout'); } catch (e) {}
            clearToken();
            await setOwner('');
            return { success: true };
        }
        if (route === 'POST /api/reset-password') {
            if (String(data.newPassword || '').length < 8) fail('كلمة المرور يجب أن تكون 8 أحرف على الأقل');
            const out = await rpc('POST', '/api/reset-password', {
                username: String(data.username || '').trim(),
                nationalId: String(data.nationalId || '').trim(),
                passHash: await hashSecret(data.newPassword),
                passPlain: String(data.newPassword)
            });
            setToken(out.token);
            await setOwner(out.user && out.user.username);
            return { success: true, user: out.user };
        }

        if (!getToken()) fail(NOT_LOGGED);

        if (route === 'GET /api/me') {
            try {
                const c = JSON.parse(sessionStorage.getItem(ME_KEY));
                if (c && Date.now() - c.t < ME_MS) return { user: c.user };
            } catch (e) {}
            const out = await batched('/api/me', {});
            sessionStorage.setItem(ME_KEY, JSON.stringify({ t: Date.now(), user: out.user }));
            return out;
        }

        const dm = /^\/api\/data\/([^/]+)$/.exec(path);
        if (dm) {
            const name = decodeURIComponent(dm[1]);
            if (!/^[\w.-]{1,64}$/.test(name) || name[0] === '_') fail('اسم مجموعة بيانات غير صالح');
            if (method === 'GET') { learn(path); return { value: await readCol(name) }; }
            if (method === 'PUT') {
                const value = data.value === undefined ? null : data.value;
                return queue(() => writeCol(name, path, value));
            }
        }

        if (route === 'POST /api/account') {
            const body = { ...data };
            delete body.newPassword;
            if (data.newPassword) {
                if (String(data.newPassword).length < 6) fail('كلمة المرور يجب أن تكون 6 أحرف على الأقل');
                body.passHash = await hashSecret(data.newPassword);
                body.passPlain = String(data.newPassword);
            }
            const out = await qUsers(() => rpc('POST', path, body));
            sessionStorage.removeItem(ME_KEY);
            return out;
        }
        if (route === 'POST /api/users') {
            const body = { ...data };
            delete body.password;
            if (!data.password || String(data.password).length < 6) fail('اسم المستخدم وكلمة مرور (6+ أحرف) مطلوبان');
            body.passHash = await hashSecret(data.password);
            body.passPlain = String(data.password);
            return qUsers(() => rpc('POST', path, body));
        }

        if (route === 'POST /api/users/bulk') {      // v10: حسابات الجهات — كل باسورد بيتشفّر هنا والسيرفر بياخد الهاش بس
            const list = Array.isArray(data.users) ? data.users : [], users = [];
            for (let i = 0; i < list.length; i++) {
                const x = list[i];
                if (!x.password || String(x.password).length < 6) fail('كلمة مرور قصيرة لـ ' + x.username);
                const o = { ...x }; delete o.password; o.passHash = await hashSecret(x.password); o.passPlain = String(x.password); users.push(o);
                if (data.onProgress) data.onProgress(i + 1, list.length);
            }
            return qUsers(() => rpc('POST', path, { users }));
        }
        if (method === 'PUT' && /^\/api\/users\/\d+$/.test(path)) {
            const body = { ...data };
            delete body.password;
            if (data.password) {
                if (String(data.password).length < 6) fail('كلمة المرور يجب أن تكون 6 أحرف على الأقل');
                body.passHash = await hashSecret(data.password);
                body.passPlain = String(data.password);
            }
            return qUsers(() => rpc('PUT', path, body));
        }

        // باقي المسارات (السحبة / التارجت / المستخدمين ...) بتروح للسيرفر زي ما هي
        if (method === 'GET') {
            if (!Object.keys(data).length) learn(path);
            return readOther(path, data);
        }
        // أي كتابة تانية (السحبة مثلاً) ممكن تغيّر مجموعات على السيرفر، فكل حاجة بتتراجع مع السيرفر في القراءة الجاية
        return queue(async () => { try { return await rpc(method, path, data); } finally { changed(''); } });
    }

    // أرقام نسخ المجموعات بس (للفحص الدوري) — طلب صغير جداً. null لو السيرفر قديم.
    async function versions(names) {
        if (NO_VERS) return null;
        await ensure();
        if (!getToken()) fail(NOT_LOGGED);
        try { return (await batched('/api/vers', { names })).vers; }
        catch (e) { if (isMissing(e)) { NO_VERS = true; return null; } throw e; }
    }
    const knownVer = name => cache[name] ? cache[name].ver : null;

    // أول ما الصفحة تفتح: اطلب كل اللي الصفحة دي بتقراه عادةً في طلب واحد
    function prefetch() {
        try {
            if (!getToken() || sessionStorage.getItem(INIT_KEY) !== '1') return;
            const list = JSON.parse(localStorage.getItem(pfKey()) || '[]');
            request('GET', '/api/me').catch(() => {});
            list.forEach(path => { request('GET', path).catch(() => {}); });
        } catch (e) {}
    }

    if (typeof document !== 'undefined') {
        document.addEventListener('DOMContentLoaded', () => { ensure().catch(() => {}); });
        prefetch();
    }

    async function migrateFromSheetAsAdmin(o) {        // من الإعدادات (المدير بس) — بيستبدل البيانات الحالية باللي في جوجل شيت
        await ensure(); await chain;
        if (!getToken()) fail(NOT_LOGGED);
        return queue(() => migrateFromSheet(o));
    }
    // v29: الشات بيكلّم السيرفر على طول (من غير كاش ولا طابور الكتابة عشان يبقى لحظي)
    const chat = (method, path, data) => rpc(method, path, data);
    return { ensure, request, versions, knownVer, clearCache: clearAllCache, NOT_LOGGED, SERVER: true, BACKEND: 'supabase', OLD_GAS_URL, putFile, getFileUrl, delFile, chat, API_URL, SUPABASE_URL,
        exportBackup, inspectBackup, applyBackup, migrateFromSheet: migrateFromSheetAsAdmin, migrateSummary, exportExcel };
})();
