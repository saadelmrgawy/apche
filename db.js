/**
 * db.js - طبقة البيانات المشتركة بين كل صفحات «إدارة شركة طلبات - شركة أباتشي»
 * لازم يتحمّل بعد storage.js و auth.js.
 *
 * كل المجموعات محفوظة في Supabase (عن طريق الـ Edge Function api — نفس مسارات Code.gs القديم):
 *   _report (تاب)         السحبة: صف لكل مندوب في كل يوم (ساعات مخططة/فعلية، طلبات، غياب، تأخير، قبول ...)
 *   reportCouriers        كل مندوب ظهر في السحبة (الاسم/الزون/المركبة من الملف + أول وآخر يوم ظهر فيه)
 *   couriers              السجل المرجعي للمناديب (id, name, supervisor, hub, status, vehicle ...)
 *   supervisorFleet       حصة المشرفين من المركبات — ⚠️ القيم = عدد الساعات لكل مركبة في اليوم
 *                          (bikes = ساعات المكنة، bicycles = ساعات العجلة، walkers = ساعات المشي — مش عدد مركبات)
 *   dailyHours            ساعات المناديب اليومية (بتتبني من السحبة على السيرفر)  [{ empId, name, supervisor, hub, status, registered, hours:{date:h} }]
 *   hubTargets            تارجت كل مشرف/مقر      [{ id, hub, supervisor, daily, monthly }]   <-- مصدر التارجت الوحيد
 *   hubTracking           متابعة المقرات          { hubs:[{name,supervisor,target}], days:[...], targetTotal, config }
 *   supervisorPerformance أداء المشرفين           [{ id, supervisor, hub, target, actualForce, leftCount, days:[...] }]
 *
 * قواعد الربط:
 *   - التارجت: hubTargets هو المصدر. tracking و supervisors بيقروا منه.
 *   - المقر/المشرف للمندوب: من couriers (الأحدث) وبعدين من الشيت.
 *   - الساعات: من dailyHours تتجمّع على المقر (tracking/dashboard) وعلى المشرف (supervisors).
 */
const DB = (() => {
    // أي رقم عربي/فارسي (٠-٩ / ۰-۹) بيتحوّل لإنجليزي (0-9)
    const toEn = s => String(s)
        .replace(/[\u0660-\u0669]/g, d => d.charCodeAt(0) - 0x0660)
        .replace(/[\u06F0-\u06F9]/g, d => d.charCodeAt(0) - 0x06F0)
        .replace(/\u066B/g, '.').replace(/\u066C/g, ',');
    const clean = v => toEn(v == null ? '' : v).trim();
    const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };

    /* ---------- القراءة والكتابة ---------- */
    async function get(name, def) {
        const r = await Store.request('GET', '/api/data/' + name);
        return r.value == null ? def : r.value;
    }
    // ---------- المزامنة اللحظية بين الصفحات ----------
    // أي كتابة بتبعت إشارة (نفس المتصفح: BroadcastChannel/storage) + الصفحات التانية بتعمل فحص دوري (أجهزة تانية)
    const CH = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('apache-db') : null;
    const SIG = {};
    const sig = v => { try { return JSON.stringify(v); } catch (e) { return String(Math.random()); } };
    async function set(name, value) {
        await Store.request('PUT', '/api/data/' + name, { value });
        SIG[name] = sig(value);
        try { if (CH) CH.postMessage({ name }); localStorage.setItem('apache-db-change', name + ':' + Date.now()); } catch (e) { /* ignore */ }
    }
    // cb بيتنادى لما أي مجموعة من names تتغير من صفحة/جهاز تاني
    // v7: الفحص الدوري بيسأل عن أرقام النسخ بس (طلب صغير) كل 30 ثانية على الأقل، ومش بيقرا البيانات غير لو اتغيرت
    function onChange(names, cb, every) {
        names = [].concat(names); every = Math.max(every || 0, 30000);
        const seen = {};
        let busy = false;
        const fire = async () => { if (busy) return; busy = true; try { await cb(); } catch (e) { console.error(e); } busy = false; };
        if (CH) CH.addEventListener('message', e => { if (e.data && names.includes(e.data.name)) fire(); });
        window.addEventListener('storage', e => {
            if (e.key === 'apache-db-change' && e.newValue && names.includes(e.newValue.split(':')[0])) fire();
        });
        const poll = async () => {
            if (document.hidden) return;
            try {
                const vers = Store.versions ? await Store.versions(names) : null;
                if (vers) {
                    let ch = false;
                    names.forEach(n => {
                        const v = vers[n];
                        if (n in seen && seen[n] !== v && v !== Store.knownVer(n)) ch = true;
                        seen[n] = v;
                    });
                    if (ch) fire();
                    return;
                }
                let changed = false;
                for (const n of names) {
                    const s = sig(await get(n, null));
                    if (n in SIG && SIG[n] !== s) changed = true;
                    SIG[n] = s;
                }
                if (changed) fire();
            } catch (e) { /* ignore */ }
        };
        poll(); setInterval(poll, every);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    }
    // v17: المركبات نوعين بس: مكن (Bike) وعجل (Bicycle) — أي Walker بيتحسب عجل
    const VEH_BIKE = /^(bike|motor ?bike|motorcycle|scooter|مكن|مكنه|مكنة|موتوسيكل|موتوسيكلات|موتور)$/i;
    const VEH_BICYCLE = /^(bicycle|bicycles|cycle|walker|walkers|walk|عجل|عجله|عجلة|مشي|ووكر)$/i;
    const vehOf = v => { const s = clean(v).replace(/\s+/g, ' '); return VEH_BIKE.test(s) ? 'Bike' : VEH_BICYCLE.test(s) ? 'Bicycle' : s; };
    async function getList(name) {
        const v = await get(name, []);
        if (!Array.isArray(v)) return [];
        if (name === 'couriers' || name === 'reportCouriers') return v.map(c => c && c.vehicle && vehOf(c.vehicle) !== c.vehicle ? { ...c, vehicle: vehOf(c.vehicle) } : c);
        return v;
    }

    /* ---------- التطبيع ---------- */
    const nz = s => clean(s).toLowerCase()
        .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
        .replace(/[\u064B-\u0652\u0640]/g, '')
        .replace(/مهندسيين/g, 'مهندسين');
    // مفتاح المقر: يتجاهل المسافات و"ال" في الأول (الاسكندريه = اسكندرية)
    const hubKey = s => nz(s).replace(/\s+/g, '').replace(/^ال/, '');
    // مفتاح المشرف: full = الاسم كامل "اسم : مقر" ، name = الاسم قبل النقطتين
    function supKeys(s) {
        s = String(s == null ? '' : s);
        const i = s.search(/[:：]/);
        const nm = i < 0 ? s : s.slice(0, i);
        return { full: nz(s).replace(/[\s:：]+/g, ''), name: nz(nm).replace(/\s+/g, '') };
    }
    const isLeft = c => /اقال|إقال|مفصول|terminat|fired|left/i.test(String((c && c.status) || ''));

    function hoursOf(v) {
        if (v == null || v === '') return 0;
        if (typeof v === 'number') return isFinite(v) ? v : 0;
        const s = String(v).trim();
        if (s.includes(':')) { const p = s.split(':').map(Number); return (p[0] || 0) + (p[1] || 0) / 60 + (p[2] || 0) / 3600; }
        return num(s.replace(/[^\d.-]/g, ''));
    }

    /* ---------- تنسيق البيانات (أسماء / تليفونات / بطاقات / تواريخ) ---------- */
    const collapse = s => clean(s).replace(/\s+/g, ' ');
    // اسم المشرف الموحّد: "الاسم : المقر" (مسافات منتظمة + تصحيح غلطة المهندسيين) — المطابقة بتفضل شغالة بنفس المفاتيح القديمة
    function canonSup(s) {
        const t = collapse(s).replace(/المهندسيين/g, 'المهندسين');
        const i = t.search(/[:：]/);
        if (i < 0) return t;
        const a = t.slice(0, i).trim(), b = t.slice(i + 1).trim();
        return a && b ? a + ' : ' + b : (a || b);
    }
    // اسم الطيار: حروف إنجليزي Title Case، من غير مسافات زيادة ولا علامة _APACHE
    const VENDOR_WORDS = new Set(['apache', 'apatche', 'abache', 'bc', 'wlk', 'female']);
    function titleName(s) {
        let t = collapse(s).replace(/[\u064B-\u0652\u0640]/g, '').replace(/[’‘'`"]/g, '');
        if (!t) return '';
        const parts = t.split('_');
        let base = parts[0].replace(/[\s-]+(apache|apatche|abache)(?:[\s-]*female[\s-]*)?$/i, '').trim();
        const tags = parts.slice(1).map(x => x.trim()).filter(Boolean)
            .filter(tag => !tag.toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').every(w => VENDOR_WORDS.has(w)));
        const cap = w => /[a-z]/i.test(w) ? w.toLowerCase().replace(/(^|[-.])([a-z])/g, (m, a, b) => a + b.toUpperCase()) : w;
        base = base.split(' ').map(cap).join(' ');
        return base + (tags.length ? ' (' + tags.map(x => x.split(' ').filter(w => !VENDOR_WORDS.has(w.toLowerCase())).map(cap).join(' ')).join(' ') + ')' : '');
    }
    // تليفون مصري: 20 + 10 أرقام (201XXXXXXXXX) | bad=true لو مش صالح
    function normPhone(v) {
        let d = clean(v).replace(/\D/g, '');
        if (!d) return { v: '', bad: false };
        if (d.startsWith('0020')) d = d.slice(2);
        if (d.startsWith('200') && d.length === 13) d = '20' + d.slice(3);
        if (d.startsWith('0') && d.length === 11) d = '20' + d.slice(1);
        if (d.length === 10 && d[0] === '1') d = '20' + d;
        return { v: d, bad: !/^201[0125]\d{8}$/.test(d) };
    }
    const fmtPhone = v => { const d = clean(v); return d.replace(/^20(1\d)(\d{4})(\d{4})$/, '+20 $1 $2 $3'); };
    // رقم قومي: 14 رقم يبدأ بـ 2 أو 3 — غير كده بيتفرّغ (غالباً رقم تليفون اتكتب غلط)
    function normNid(v) {
        const d = clean(v).replace(/\D/g, '');
        if (!d) return { v: '', bad: false };
        return /^[23]\d{13}$/.test(d) ? { v: d, bad: false } : { v: '', bad: true };
    }
    // تاريخ => YYYY-MM-DD (شهر/يوم/سنة زي الشيت | رقم تسلسلي Excel | YYYY-MM-DD)
    function isoDate(v) {
        const s = clean(v); if (!s) return { v: '', bad: false, serial: false };
        const pad = n => String(n).padStart(2, '0');
        const ok = (y, m, d) => y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
        if (/^\d{5}$/.test(s) && +s > 20000 && +s < 80000) {
            const d = new Date(Math.round((+s - 25569) * 86400000));
            return { v: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, bad: false, serial: true };
        }
        let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (m && ok(+m[1], +m[2], +m[3])) return { v: `${m[1]}-${pad(m[2])}-${pad(m[3])}`, bad: false, serial: false };
        m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (m) {
            let a = +m[1], b = +m[2];
            if (a > 12 && b <= 12) [a, b] = [b, a];            // لو اتكتب يوم/شهر
            if (ok(+m[3], a, b)) return { v: `${m[3]}-${pad(a)}-${pad(b)}`, bad: false, serial: false };
        }
        return { v: '', bad: true, serial: false };
    }
    const normVehicle = v => vehOf(collapse(v));   // v17: Walker = عجل
    const normStatus = v => { const s = collapse(v); return /اقال|إقال|مفصول|terminat|fired|left/i.test(s) ? 'اقاله' : /شغال/.test(s) ? 'شغال' : s; };
    const showDate = v => { const m = clean(v).match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}/${m[2]}/${m[1]}` : clean(v); };

    // ينظّف سجل مندوب (الحقول الموجودة فيه بس). بيرجّع { rec, fx } — fx = عدّاد اللي اتصلّح
    function tidyCourier(r) {
        const o = { ...r }, fx = { name: 0, phone: 0, badPhone: 0, badNid: 0, serial: 0, badDate: 0, sup: 0, other: 0 };
        const has = k => k in o;
        const chg = (k, nv, key) => { const old = collapse(o[k]); if (old !== nv && old !== '') fx[key || 'other']++; o[k] = nv; };
        if (has('id')) o.id = clean(o.id).replace(/\s+/g, '');
        if (has('name')) chg('name', titleName(o.name), 'name');
        if (has('vehicle')) chg('vehicle', normVehicle(o.vehicle));
        ['zone', 'followUp', 'governorate', 'hub', 'areaManager', 'office'].forEach(k => { if (has(k)) chg(k, collapse(o[k]) === '#N/A' ? '' : collapse(o[k])); });
        if (has('supervisor')) chg('supervisor', canonSup(o.supervisor), 'sup');
        if (has('status')) o.status = normStatus(o.status);
        if (has('phone')) { const p = normPhone(o.phone); if (p.bad) fx.badPhone++; else if (collapse(o.phone) !== p.v && p.v) fx.phone++; o.phone = p.v; }
        if (has('nationalId')) { const n = normNid(o.nationalId); if (n.bad) fx.badNid++; o.nationalId = n.v; }
        ['lastWorkDate', 'contractDate', 'contractEnd'].forEach(k => {
            if (!has(k)) return;
            const d = isoDate(o[k]); if (d.serial) fx.serial++; if (d.bad) fx.badDate++; o[k] = d.v;
        });
        return { rec: o, fx };
    }
    // ملاحظات الجودة على سجل مندوب (لأي حاجة ناقصة أو مش منطقية)
    // v31: المقالين اللي ظهر ليهم شغل في السحبة (بعد آخر يوم عمل مسجّل ليهم) — صفحة إدارة طلبات بتحطهم هنا
    let LEFT_WORKED = new Set();
    function setLeftWorked(ids) { LEFT_WORKED = new Set([...(ids || [])].map(x => String(x).trim())); }
    function issues(c) {
        const out = [], act = !isLeft(c);
        if (!clean(c.name)) out.push('بدون اسم');
        if (!act && LEFT_WORKED.has(String(c.id).trim())) out.push('إقالة واشتغل في السحبة');
        if (act) {
            if (!clean(c.supervisor) && !clean(c.office)) out.push('بدون مشرف');   // اللي تحت مكتب مش ناقصه مشرف
            if (!clean(c.hub)) out.push('بدون مقر');
            if (!vehKind(c)) out.push('مركبة غير محددة');
            if (!clean(c.phone)) out.push('بدون تليفون');
            if (!clean(c.nationalId)) out.push('بدون رقم بطاقة');
        }
        if (clean(c.contractDate) && clean(c.lastWorkDate) && c.contractDate > c.lastWorkDate) out.push('تاريخ العقد بعد آخر يوم عمل');
        return out;
    }

    /* ---------- مطابقة المشرفين ---------- */
    // matcher(list, getter) => fn(str, allowName=true) => العنصر أو null
    // يطابق بالاسم الكامل أولاً، وبعدين بالاسم قبل النقطتين لو مفيش غيره بنفس الاسم
    function matcher(list, getter) {
        const full = new Map(), name = new Map();
        list.forEach(it => {
            const s = getter(it); if (!clean(s)) return;
            const k = supKeys(s);
            if (!full.has(k.full)) full.set(k.full, it);
            if (!name.has(k.name)) name.set(k.name, new Map());
            if (!name.get(k.name).has(k.full)) name.get(k.name).set(k.full, it);
        });
        return (str, allowName = true) => {
            if (!clean(str)) return null;
            const k = supKeys(str);
            if (full.has(k.full)) return full.get(k.full);
            if (!allowName) return null;
            const m = name.get(k.name);
            return m && m.size === 1 ? [...m.values()][0] : null;
        };
    }
    // مناديب مشرف معيّن
    function courierGroups(couriers) {
        const full = new Map(), name = new Map();
        couriers.forEach(c => {
            const s = clean(c.supervisor); if (!s) return;
            const k = supKeys(s);
            if (!full.has(k.full)) full.set(k.full, []);
            full.get(k.full).push(c);
            if (!name.has(k.name)) name.set(k.name, new Set());
            name.get(k.name).add(k.full);
        });
        return (str, allowName = true) => {
            if (!clean(str)) return [];
            const k = supKeys(str);
            if (full.has(k.full)) return full.get(k.full);
            if (!allowName) return [];
            const set = name.get(k.name);
            return set && set.size === 1 ? full.get([...set][0]) : [];
        };
    }
    // عدد المشرفين اللي ليهم نفس الاسم (قبل النقطتين) — لو أكتر من واحد مينفعش نطابق بالاسم بس
    function nameCounts(sups) {
        const m = {};
        sups.forEach(s => { const k = supKeys(s.supervisor).name; m[k] = (m[k] || 0) + 1; });
        return s => m[supKeys(s.supervisor).name] === 1;
    }

    /* ---------- التارجت (المصدر: hubTargets) ---------- */
    function hubTargetTotals(targets) {
        const map = new Map();
        targets.forEach(t => {
            const hub = clean(t.hub); if (!hub) return;
            const k = hubKey(hub);
            if (!map.has(k)) map.set(k, { name: hub, key: k, daily: 0, monthly: 0, sups: 0 });
            const a = map.get(k);
            a.daily += num(t.daily); a.monthly += num(t.monthly); a.sups++;
        });
        return [...map.values()];
    }

    // يكتب/يحدّث تارجت مشرف في hubTargets (بيتنادى لما حد يعدّل التارجت من صفحة المشرفين)
    async function setSupTarget(supervisor, hub, daily) {
        daily = Math.max(0, num(daily));
        const list = await getList('hubTargets');
        const m = matcher(list, x => x.supervisor)(supervisor, false);
        if (m) {
            if (num(m.daily) === daily) return false;
            m.daily = daily; m.monthly = daily * 30;
        } else {
            if (!(daily > 0)) return false;
            list.push({ id: 'ht_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                hub: clean(hub) || 'غير محدد', supervisor: clean(supervisor), daily, monthly: daily * 30 });
        }
        await set('hubTargets', list);
        return true;
    }

    /* ---------- تجميع الساعات اليومية ---------- */
    // { days:{ date:{ اسمالمقر: ساعات } }, unmatched:{ مقر: ساعات } }
    // names = أسماء المقرات المطلوبة (لو فاضي بنستخدم اسم المقر زي ما هو)
    // targets (اختياري = hubTargets): المقر بيتحدد من مقر المشرف في الأهداف، عشان ساعات المقر تتجمّع من نفس المشرفين اللي تارجت المقر متحسب منهم.
    // لو المشرف مش في الأهداف بيتاخد مقر المندوب نفسه.
    function hubHoursByDate(daily, couriers, names, targets) {
        const cm = new Map(couriers.map(c => [String(c.id), c]));
        const kn = new Map((names || []).map(n => [hubKey(n), n]));
        const rs = targets && targets.length ? supResolver(targets) : null;
        const days = {}, unmatched = {};
        daily.forEach(item => {
            const c = cm.get(String(item.empId));
            const trow = rs ? rs(clean((c && c.supervisor) || item.supervisor)) : null;
            const hub = clean((trow && trow.hub) || (c && c.hub) || item.hub);
            Object.entries(item.hours || {}).forEach(([date, v]) => {
                const h = hoursOf(v); if (!(h > 0)) return;
                const name = !hub ? null : (kn.size ? kn.get(hubKey(hub)) : hub);
                if (!name) { const u = hub || '(بدون مقر)'; unmatched[u] = (unmatched[u] || 0) + h; return; }
                const d = days[date] || (days[date] = {});
                d[name] = (d[name] || 0) + h;
            });
        });
        return { days, unmatched };
    }

    // { bySup:{ index: { date:{ hours, riders } } }, unmatchedHours }
    function supHoursByDate(daily, couriers, sups) {
        const cm = new Map(couriers.map(c => [String(c.id), c]));
        const ok = nameCounts(sups);
        const idx = sups.map((s, i) => ({ s: s.supervisor, i, allow: ok(s) }));
        const full = matcher(idx, x => x.s);
        const looseM = matcher(idx.filter(x => x.allow), x => x.s);
        const bySup = {}; let unmatchedHours = 0;
        daily.forEach(item => {
            const c = cm.get(String(item.empId));
            const sup = clean((c && c.supervisor) || item.supervisor);
            let hit = sup ? full(sup, false) : null;
            if (!hit && sup) hit = looseM(sup, true);
            Object.entries(item.hours || {}).forEach(([date, v]) => {
                const h = hoursOf(v); if (!(h > 0)) return;
                if (!hit) { unmatchedHours += h; return; }
                const b = bySup[hit.i] || (bySup[hit.i] = {});
                const d = b[date] || (b[date] = { hours: 0, riders: 0 });
                d.hours += h; d.riders++;
            });
        });
        return { bySup, unmatchedHours };
    }

    /* ---------- معادلات الشيت (ملخص تارجت المشرفين) ---------- */
    // مكنة = Bike | عجلة = Bicycle | Walker بيدخل في القوة بس (زي ما الشيت بيعرض فعلياً: القوة = مكن + عجل + Walker)
    let FACTOR = 0.8; // قابل للتعديل من صفحة حصة المشرفين (fleetSettings)
    function setFactor(v) { v = num(v); if (v >= 0.1 && v <= 1.5) FACTOR = v; }
    const getFactor = () => FACTOR;
    // ساعات الشغل لكل نوع مركبة (س / مندوب / يوم) — الافتراضي 8 لكل نوع، وقابلة للتعديل من صفحة الأهداف (fleetSettings.hours)
    const HOURS_DEF = { bike: 8, bicycle: 8, walker: 8 };
    let HOURS = { ...HOURS_DEF };
    function setHours(o) {
        const h = { ...HOURS_DEF };
        ['bike', 'bicycle', 'walker'].forEach(k => { if (o && o[k] != null && o[k] !== '' && isFinite(+o[k]) && +o[k] >= 0 && +o[k] <= 24) h[k] = +o[k]; });
        HOURS = h;
    }
    const getHours = () => ({ ...HOURS });
    // يطبّق إعدادات fleetSettings كلها (المعامل + ساعات المركبات)
    function applySettings(st) { setFactor(st && st.factor); setHours(st && st.hours); }
    // الساعات الفعلية لكل مركبة عند مشرف: قيمة الحصة لو متسجلة (حتى لو صفر)، وإلا الافتراضي العام
    // ⚠️ تنبيه مهم: q.bikes / q.bicycles / q.walkers = عدد الساعات لكل مركبة في اليوم
    //    (مش عدد المركبات نفسها). القيمة دي بتتضرب في عدد الراكبين الشغالين، مش بتتجمع معاهم.
    //    مثال: bikes=10 معناها «كل راكب Bike بيشتغل 10 ساعات في اليوم»، مش «عندنا 10 مكن».
    function quotaHours(q) {
        const pick = (v, d) => (v == null || v === '' || !isFinite(+v)) ? d : +v;
        return { bike: pick(q && q.bikes, HOURS.bike), bicycle: pick(q && q.bicycles, HOURS.bicycle), walker: pick(q && q.walkers, HOURS.walker) };
    }
    const vehKind = c => { const v = vehOf(c && c.vehicle);   // v17: مكن أو عجل بس (Walker = عجل)
        return v === 'Bike' ? 'bike' : v === 'Bicycle' ? 'bicycle' : null; };
    // جدول الحصة (supervisorFleet) — مطابقة بالاسم الكامل "الاسم : المقر" زي XLOOKUP
    function fleetFor(fleet, sup) {
        if (!fleet || typeof fleet !== 'object' || !clean(sup)) return null;
        const k = supKeys(sup).full;
        const hit = Object.keys(fleet).find(n => supKeys(n).full === k);
        return hit ? fleet[hit] : null;
    }
    // القوة = مكن + عجل + Walker (شغالين) | المطلوب = القوة × 0.8
    // التارجت = (مكن × ساعات المكنة + عجل × ساعات العجلة + Walker × ساعات المشي) × 0.8 | المتوسط المطلوب = التارجت ÷ القوة
    function supStats(cs, q) {
        const act = cs.filter(c => !isLeft(c));
        const bike = act.filter(c => vehKind(c) === 'bike').length;
        const bicycle = act.filter(c => vehKind(c) === 'bicycle').length;
        const walker = act.filter(c => vehKind(c) === 'walker').length;
        const force = bike + bicycle + walker;
        const r2 = n => Math.round(n * 100) / 100;
        const qh = q ? quotaHours(q) : null;
        // المعادلة: (عدد راكبي Bike × ساعات المكنة/يوم) + (عدد راكبي Bicycle × ساعات العجلة/يوم) + (عدد Walker × ساعات المشي/يوم) × المعامل
        // bike/bicycle/walker = أعداد راكبين | qh.bike/qh.bicycle/qh.walker = ساعات لكل مركبة
        const target = q ? r2((bike * qh.bike + bicycle * qh.bicycle + walker * qh.walker) * FACTOR) : null;
        return { bike, bicycle, walker, force, left: cs.length - act.length,
            required: r2(force * FACTOR), target, avgReq: force && target != null ? r2(target / force) : 0 };
    }

    /* ---------- ربط أداء المشرفين بالتارجت والمناديب ---------- */
    // بيعدّل sups في الذاكرة ويرجّع true لو حصل تغيير (استدعِ set بعدها)
    // fleet = supervisorFleet: لو المشرف ليه حصة التارجت بيتحسب بمعادلة الشيت، وإلا بيتاخد من hubTargets
    function linkSupervisors(sups, targets, couriers, fleet) {
        const ok = nameCounts(sups);
        const tm = matcher(targets, t => t.supervisor);
        const cg = courierGroups(couriers);
        let changed = false;
        const put = (s, k, v) => { if (num(s[k]) !== num(v)) { s[k] = v; changed = true; } };
        sups.forEach(s => {
            const allow = ok(s);
            const t = tm(s.supervisor, allow);
            if (t) {
                put(s, 'target', num(t.daily));
                if (!clean(s.hub) && clean(t.hub)) { s.hub = clean(t.hub); changed = true; }
            }
            const cs = cg(s.supervisor, allow);
            if (cs.length) {
                const st = supStats(cs, fleetFor(fleet, s.supervisor));
                put(s, 'actualForce', st.force);
                put(s, 'bikeCount', st.bike);
                put(s, 'bicycleCount', st.bicycle);
                put(s, 'leftCount', st.left);
                put(s, 'reqRiders', st.required);
                if (st.target != null) put(s, 'target', st.target);
                if (!clean(s.hub)) { const h = clean(cs[0].hub); if (h) { s.hub = h; changed = true; } }
            }
        });
        return changed;
    }

    // بيكتب تارجت كل المشرفين في hubTargets (مرة واحدة) عشان تارجت المقرات يتجمّع منهم
    async function setSupTargets(sups) {
        const list = await getList('hubTargets');
        const m = matcher(list, x => x.supervisor);
        let changed = false;
        sups.forEach(s => {
            const d = Math.max(0, num(s.target));
            const hit = m(s.supervisor, false);
            if (hit) {
                if (num(hit.daily) !== d) { hit.daily = d; hit.monthly = d * 30; changed = true; }
            } else if (d > 0) {
                list.push({ id: 'ht_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                    hub: clean(s.hub) || 'غير محدد', supervisor: clean(s.supervisor), daily: d, monthly: d * 30 });
                changed = true;
            }
        });
        if (changed) await set('hubTargets', list);
        return changed;
    }

    // بيحسب تارجت كل مشرف له حصة من المناديب اللي بيشتغلوا فعلاً (متوسط آخر 7 أيام فيها ورديات) × الحصة × المعامل، ويكتبه في hubTargets.
    // ده التارجت «الحالي» اللي بتعرضه الصفحات. أما نسب التحقيق فبتتحسب يوم بيوم من الشغالين في كل يوم (perfModel).
    // بيتنادى بعد أي تعديل في المناديب أو الحصة أو الورديات
    async function syncTargets(dailyIn) {
        const fleet0 = await get('supervisorFleet', {});
        if (!isObj(fleet0) || !Object.keys(fleet0).length) return false;   // مفيش حصص مشرفين = مفيش حاجة تتحسب
        const [fleet, cs, st, tg] = await Promise.all([fleet0, getList('couriers'), get('fleetSettings', {}), getList('hubTargets')]);
        applySettings(st);
        const daily = dailyIn || await ensureHoursFresh();
        const perf = perfModel({ targets: tg, couriers: cs, fleet, daily });
        const recent = new Set(perf.dates.slice(-7)), payload = [];
        perf.rows.forEach(r => {
            if (!r.primary || r.fkey == null || (!r.cs.length && !r.days.length)) return;
            let target;
            if (perf.live) { const ds = r.days.filter(d => recent.has(d.date)); target = ds.length ? r2(ds.reduce((a, d) => a + d.target, 0) / ds.length) : 0; }
            else target = r.stats.target;
            payload.push({ supervisor: r.fkey, hub: r.hub, target });
        });
        return payload.length ? await setSupTargets(payload) : false;
    }

    /* ---------- الساعات اليومية من السحبة ----------
       أساس الساعات: 'booked' = «عدد الساعات المخططة» في السحبة | 'actual' = «عدد ساعات العمل الفعلية».
       dailyHours بيتبني على السيرفر (Code.gs > rebuildDaily) بعد كل رفع سحبة أو تغيير الأساس.
       (الدوال القديمة الخاصة بالورديات متسابة عشان أي صفحة قديمة لسه بتناديها متقعش) */
    const durSec = s => { const m = clean(s).match(/^(\d+):(\d{2})(?::(\d{2}))?$/); return m ? +m[1] * 3600 + +m[2] * 60 + +(m[3] || 0) : 0; };
    const tsOf = (d, t) => { const a = clean(d).match(/^(\d{4})-(\d{2})-(\d{2})$/), b = clean(t).match(/^(\d{2}):(\d{2}):(\d{2})$/); return a && b ? Date.UTC(+a[1], a[2] - 1, +a[3], +b[1], +b[2], +b[3]) / 1000 : null; };
    const bookedSec = x => { const as = tsOf(x.aStartD, x.aStartT), ae = tsOf(x.aEndD, x.aEndT); return durSec(x.total) || (as != null && ae != null && ae > as ? ae - as : 0); };
    const actualSec = x => clean(x.aDur) !== '' ? durSec(x.aDur) : bookedSec(x);
    const hoursSec = (x, basis) => basis === 'actual' ? actualSec(x) : bookedSec(x);
    async function getBasis() { return 'actual'; }   // v10: المحقق دايماً من ساعات العمل الفعلية
    async function setBasis(basis) {
        const st = await get('fleetSettings', {}), o = (st && typeof st === 'object' && !Array.isArray(st)) ? st : {};
        o.hoursBasis = basis === 'actual' ? 'actual' : 'booked';
        await set('fleetSettings', o);
        await rebuildDailyHours(o.hoursBasis);
        return o.hoursBasis;
    }
    // إعادة بناء الساعات اليومية من السحبة (على السيرفر) + تحديث التارجت
    async function rebuildDailyHours(basis) {
        const r = await Store.request('POST', '/api/report/rebuild', { basis: basis || await getBasis() });
        notify(['dailyHours']);
        syncTargets().catch(e => console.error('syncTargets', e));   // في الخلفية (مش لازم نستناه)
        return r.info;
    }
    async function ensureHoursFresh() { return getList('dailyHours'); }
    // أيام السحبة اللي فيها ساعات (بدل أيام الورديات القديمة)
    function hourDates(daily) {
        const s = new Set();
        (daily || []).forEach(r => Object.keys(r.hours || {}).forEach(d => s.add(d)));
        return [...s].sort();
    }
    function notify(names) {
        names.forEach(n => { delete SIG[n]; try { if (CH) CH.postMessage({ name: n }); localStorage.setItem('apache-db-change', n + ':' + Date.now()); } catch (e) { /* ignore */ } });
    }

    /* ================= السحبة (تقرير الأداء اليومي) ================= */
    const RCOLS = ['date', 'id', 'planned', 'worked', 'shifts', 'breakH', 'late', 'earlyOut', 'noShow', 'excused',
        'orders', 'ordersDone', 'deliv', 'delivDone', 'lostH', 'lostEarn', 'notif', 'accepted', 'cancelled', 'gpsPick', 'gpsDrop'];
    const RATE_COLS = new Set(['earlyOut', 'lostEarn', 'gpsPick', 'gpsDrop']);
    const PEOPLE = ['name', 'zone', 'vehicle', 'phone', 'governorate', 'supervisor', 'hub', 'status', 'contractEnd', 'weeks'];
    // عناوين الأعمدة في ملف السحبة (عربي زي تاب «التقرير» أو إنجليزي زي تقرير طلبات)
    const R_ALIASES = {
        date: ['التاريخ', 'date', 'day', 'اليوم'],
        id: ['الايدى', 'الايدي', 'ايدي', 'الايديهات', 'id', 'riderid', 'courierid', 'employeeid', 'rider'],
        name: ['الاسم', 'اسمالطيار', 'اسمالمندوب', 'name', 'ridername', 'couriername'],
        zone: ['زون', 'الزون', 'zone'],
        vehicle: ['المركبه', 'vehicle', 'vehicletype'],
        status: ['الحاله', 'status'],
        supervisor: ['المشرف', 'supervisor'],
        hub: ['المقر', 'المقرات', 'hub'],
        contractEnd: ['تاريخانتهاءالعقد', 'contractend', 'contractenddate'],
        workDays: ['workingdays', 'ايامالعمل'],
        weeks: ['مدهالعملبالاسابيع', 'tenureweeks'],
        phone: ['رقمالتليفون', 'التليفون', 'phone'],
        governorate: ['المحافظه', 'city'],
        planned: ['عددالساعاتالمخططه', 'plannedhours', 'scheduledhours'],
        worked: ['عددساعاتالعملالفعليه', 'workedhours', 'actualhours', 'actualworkinghours'],
        shifts: ['عددالشيفتاتالمقيمه', 'evaluatedshifts'],
        breakH: ['عددساعاتالراحه', 'breakhours'],
        late: ['عددالشيفتاتالتيبدافيهامتاخرا', 'lateshifts', 'lateloginshifts'],
        earlyOut: ['نسبهتسجيلالخروجالمبكر', 'earlylogoutrate', 'earlylogout%', 'earlylogout'],
        noShow: ['عددالشيفتاتالتيلميحضرها', 'noshowshifts', 'noshows'],
        excused: ['عددالشيفتاتالمعتذرعنها', 'excusedshifts', 'noshowexecusedshifts', 'noshowexcusedshifts'],
        orders: ['اجماليالطلبات', 'totalorders'],
        deliv: ['اجماليالتوصيلات', 'totaldeliveries'],
        ordersDone: ['الطلباتالمكتمله', 'completedorders'],
        delivDone: ['التوصيلاتالمكتمله', 'completeddeliveries'],
        lostH: ['عددالساعاتالضائعه', 'losthours'],
        lostEarn: ['نسبهالارباحالمفقوده', 'lostearnings', 'lostearnings%'],
        notif: ['عددالاشعاراتالمستلمه', 'notifiedorders', 'notifications', 'notifiedcount'],
        accepted: ['عددالطلباتالمقبوله', 'acceptedorders', 'acceptedcount'],
        cancelled: ['عددالطلباتالملغاهيدويا', 'manualcancellations', 'manualundispatchcount'],
        gpsPick: ['نسبهاخطاءgpsعندالاستلام', 'gpserrorpickup', '%pickupgpserror'],
        gpsDrop: ['نسبهاخطاءgpsعندالتسليم', 'gpserrordropoff', '%dropoffgpserror']
    };
    const hnorm = s => clean(s).toLowerCase().replace(/[ً-ْـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
        .replace(/[\s_\-:.()\/]+/g, '');
    const R_MAP = {}; Object.entries(R_ALIASES).forEach(([k, arr]) => arr.forEach(a => { R_MAP[hnorm(a)] = k; }));
    const R_KEYS = Object.keys(R_MAP);
    // نسبة: 0.25 أو "25%" -> 0.25
    function rnum(v, rate) {
        if (v == null || v === '') return null;
        if (typeof v === 'number') return isFinite(v) ? v : null;
        let s = clean(v).replace(/,/g, '');
        if (!s || s === '-' || /^#/.test(s)) return null;
        const pct = s.endsWith('%'); if (pct) s = s.slice(0, -1);
        const n = parseFloat(s); if (!isFinite(n)) return null;
        return pct || (rate && n > 1) ? n / 100 : n;
    }
    function rdate(v) {
        if (typeof v === 'number') return isoDate(String(Math.floor(v))).v;
        if (v instanceof Date) { const p = n => String(n).padStart(2, '0'); return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`; }
        return isoDate(v).v;
    }
    // درجة صف العناوين (عدد الأعمدة المعروفة فيه)
    function headScore(row) { let n = 0; const seen = new Set(); (row || []).forEach(c => { const k = R_MAP[hnorm(c)]; if (k && !seen.has(k)) { seen.add(k); n++; } }); return n; }
    // rows = جدول (أول صفوف فيها العناوين) -> { rows:[[...RCOLS]], people:Map, dates:[...], stats }
    // opts.date = تاريخ السحبة لو الملف مفيهوش عمود تاريخ (زي Rider Performance من برنامج طلبات: يوم واحد من غير تاريخ)
    function parseReport(rows, opts) {
        opts = opts || {};
        let hdr = -1, map = {};
        for (let i = 0; i < Math.min(rows.length, 8); i++) {
            const m = {};
            (rows[i] || []).forEach((c, j) => { const k = R_MAP[hnorm(c)]; if (k && !(k in m)) m[k] = j; });
            if ('id' in m && ('worked' in m || 'planned' in m)) { hdr = i; map = m; break; }
        }
        if (hdr < 0) return { error: 'مش لاقي صف العناوين. لازم يكون فيه على الأقل: الإيدي (rider_id / الايدى) وساعات العمل (Actual Working Hours / Planned Hours).' };
        const noDate = !('date' in map);
        const fixed = noDate ? rdate(opts.date) : null;
        if (noDate && !fixed) return { error: 'الملف مفيهوش عمود تاريخ — اختار تاريخ السحبة الأول.', needDate: true };
        const out = new Map(), people = new Map(), ends = new Map(), dates = new Set(), st = { read: 0, empty: 0, bad: 0, dup: 0 };
        for (let i = hdr + 1; i < rows.length; i++) {
            const r = rows[i]; if (!r || !r.length) continue;
            const idRaw = r[map.id];
            if (idRaw == null || clean(idRaw) === '') continue;
            st.read++;
            const id = clean(typeof idRaw === 'number' ? Math.round(idRaw) : idRaw).replace(/\s+/g, '').replace(/\.0+$/, '');
            const date = noDate ? fixed : rdate(r[map.date]);
            if (!/^[\w.-]{1,40}$/.test(id) || !date) { st.bad++; continue; }
            const row = [date, id];
            let any = false;
            for (let j = 2; j < RCOLS.length; j++) {
                const k = RCOLS[j], v = k in map ? rnum(r[map[k]], RATE_COLS.has(k)) : null;
                if (v) any = true;
                row.push(v);
            }
            // v33: تاريخ نهاية العقد بيتاخد من كل صفوف السحبة (حتى اللي ماشتغلش اليوم ده) عشان يتحدّث لكل المسجلين
            if ('contractEnd' in map) { const ce = rdate(r[map.contractEnd]); if (ce && (!ends.has(id) || date >= ends.get(id).date)) ends.set(id, { date, v: ce }); }
            if (!any) { st.empty++; continue; }       // صف مفيهوش أي نشاط (كله أصفار)
            const key = date + '|' + id;
            // v33: نفس المندوب في نفس اليوم في أكتر من صف (حاجز كذا شيفت) = الأرقام بتتجمع، والنسب بتتاخد الأعلى — والمندوب بيتحسب مرة واحدة
            if (out.has(key)) {
                st.dup++;
                const old = out.get(key);
                for (let j = 2; j < RCOLS.length; j++) {
                    const a = old[j], b = row[j];
                    if (b == null) continue;
                    old[j] = a == null ? b : RATE_COLS.has(RCOLS[j]) ? Math.max(a, b) : a + b;
                }
            } else out.set(key, row);
            dates.add(date);
            const p = people.get(id);
            if (!p || date >= p.date) {
                const o = { id, date };
                PEOPLE.forEach(k => { if (k in map) { let v = r[map[k]]; if (k === 'contractEnd') v = rdate(v); else if (k === 'weeks') v = rnum(v); else v = DB_collapse(v); if (v !== '' && v != null && v !== '#N/A') o[k] = v; } });
                if (o.name) o.name = titleName(o.name);
                if (o.vehicle) o.vehicle = normVehicle(o.vehicle);
                if (o.phone) o.phone = normPhone(o.phone).v;
                people.set(id, { ...(p || {}), ...o });
            }
        }
        const list = [...out.values()];
        return { rows: list, people, dates: [...dates].sort(), stats: st, cols: Object.keys(map), couriers: people.size, noDate, ends };
    }
    const DB_collapse = v => collapse(v);

    // صفوف من CSV/لصق
    function parseDelimited(text) {
        text = String(text).replace(/\r\n?/g, '\n').replace(/^﻿/, '');
        const first = text.split('\n').find(l => l.trim()) || '';
        const cnt = ch => first.split(ch).length - 1;
        const delim = cnt('\t') ? '\t' : cnt(';') > cnt(',') ? ';' : ',';
        const rows = []; let row = [], cur = '', q = false;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
            else if (ch === '"' && cur === '') q = true;
            else if (ch === delim) { row.push(cur); cur = ''; }
            else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
            else cur += ch;
        }
        row.push(cur); rows.push(row);
        return rows;
    }

    // قراءة ملف Excel في Worker (عشان الصفحة متهنّجش مع الملفات الكبيرة) — بيختار التاب اللي عناوينه شبه السحبة
    const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    function xlsxWorkerSrc() {
        return `importScripts('${XLSX_URL}');
const hn=${hnorm.toString().replace(/clean\(s\)/, "String(s==null?'':s).trim()")};
onmessage=function(e){try{
  var keys=new Set(e.data.keys), buf=e.data.buf;
  var heads=XLSX.read(buf,{type:'array',sheetRows:8});
  var best=null,bs=0;
  heads.SheetNames.forEach(function(n){
    var rows=XLSX.utils.sheet_to_json(heads.Sheets[n],{header:1,raw:true,defval:''});
    rows.forEach(function(r){var seen=new Set();r.forEach(function(c){var k=hn(c);if(keys.has(k))seen.add(k);});
      var sc=seen.size+(/تقرير/.test(n)?0.5:0); if(sc>bs){bs=sc;best=n;}});
  });
  if(!best||bs<4){postMessage({ok:false,error:'مش لاقي في الملف تاب شكله سحبة (تقرير أداء يومي)'});return;}
  postMessage({ok:true,progress:'جاري قراءة تاب «'+best+'»...'});
  var wb=XLSX.read(buf,{type:'array',sheets:[best],dense:true});
  var rows=XLSX.utils.sheet_to_json(wb.Sheets[best],{header:1,raw:true,defval:''});
  postMessage({ok:true,done:true,sheet:best,rows:rows});
}catch(err){postMessage({ok:false,error:String(err&&err.message||err)});}};`;
    }
    function loadScript(src) {
        return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('تعذر تحميل مكتبة Excel (محتاجة إنترنت). جرّب تحفظ الملف CSV.')); document.head.append(s); });
    }
    async function readXlsxRows(file, onProgress) {
        const buf = await file.arrayBuffer();
        try {
            const url = URL.createObjectURL(new Blob([xlsxWorkerSrc()], { type: 'text/javascript' }));
            const w = new Worker(url);
            return await new Promise((res, rej) => {
                w.onmessage = e => {
                    const d = e.data;
                    if (!d.ok) { w.terminate(); URL.revokeObjectURL(url); return rej(new Error(d.error)); }
                    if (d.progress && onProgress) onProgress(d.progress);
                    if (d.done) { w.terminate(); URL.revokeObjectURL(url); res({ sheet: d.sheet, rows: d.rows }); }
                };
                w.onerror = e => { w.terminate(); URL.revokeObjectURL(url); rej(Object.assign(new Error('worker'), { worker: true })); };
                w.postMessage({ buf, keys: R_KEYS });
            });
        } catch (e) {
            if (!e.worker) throw e;
            // بديل: من غير Worker
            if (!window.XLSX) await loadScript(XLSX_URL);
            const heads = XLSX.read(buf, { type: 'array', sheetRows: 8 });
            let best = null, bs = 0;
            heads.SheetNames.forEach(n => XLSX.utils.sheet_to_json(heads.Sheets[n], { header: 1, raw: true, defval: '' })
                .forEach(r => { const sc = headScore(r) + (/تقرير/.test(n) ? 0.5 : 0); if (sc > bs) { bs = sc; best = n; } }));
            if (!best || bs < 4) throw new Error('مش لاقي في الملف تاب شكله سحبة (تقرير أداء يومي)');
            const wb = XLSX.read(buf, { type: 'array', sheets: [best], dense: true });
            return { sheet: best, rows: XLSX.utils.sheet_to_json(wb.Sheets[best], { header: 1, raw: true, defval: '' }) };
        }
    }
    // ملف (xlsx/xls/csv) -> نتيجة parseReport
    // بيرجع الجدول الخام (عشان لو اتغيّر التاريخ نعيد التحليل من غير ما نقرا الملف تاني)
    async function readReportTable(file, onProgress) {
        if (/\.(xlsx|xlsm|xls)$/i.test(file.name)) return readXlsxRows(file, onProgress);
        return { sheet: '', rows: parseDelimited(await file.text()) };
    }
    async function readReportFile(file, onProgress, opts) {
        const t = await readReportTable(file, onProgress);
        if (onProgress) onProgress('جاري تحليل الصفوف...');
        const out = parseReport(t.rows, opts);
        out.sheet = t.sheet;
        return out;
    }

    // الأيام اللي في السحبة المحفوظة
    async function reportIndex() { return Store.request('GET', '/api/report/index'); }
    // رفع السحبة: الأيام اللي في الملف بتتمسح الأول وبعدين بتتكتب (يعني إعادة رفع نفس اليوم = تحديث مش تكرار)
    // v32: المقال اللي ظهر شغال في السحبة (بعد آخر يوم عمل مسجّل له) بيرجع «شغال» تلقائي، وتاريخ نهاية العقد بيتحدّث من السحبة لكل المسجلين
    // items = [{ id, last: آخر يوم اشتغل فيه (ساعات > 0), contractEnd }]
    async function reactivate(items, src) {
        const cs = (await getList('couriers')).map(c => c && typeof c === 'object' ? { ...c } : c);
        const m = new Map((items || []).map(x => [String(x.id).trim(), x]));
        const now = new Date().toISOString(), back = []; let ce = 0;
        cs.forEach(c => {
            if (!c || c.id == null) return; const x = m.get(String(c.id).trim()); if (!x) return;
            if (x.contractEnd && x.contractEnd !== clean(c.contractEnd)) { c.contractEnd = x.contractEnd; ce++; }
            const lw = clean(c.lastWorkDate);
            if (x.last && isLeft(c) && (!lw || x.last > lw)) {
                back.push({ at: now, id: String(c.id).trim(), name: clean(c.name), hub: clean(c.hub), supervisor: clean(c.supervisor),
                    oldStatus: clean(c.status), oldLastWorkDate: lw, workedOn: x.last, contractEnd: clean(c.contractEnd), src: src || '' });
                c.status = 'شغال'; c.lastWorkDate = '';
            }
        });
        if (back.length || ce) await set('couriers', cs);
        if (back.length) { let log = []; try { log = await getList('autoReactivated'); } catch (e) { /* ignore */ } await set('autoReactivated', back.concat(log).slice(0, 1000)); }
        return { reactivated: back, contractEnd: ce };
    }
    // من السحبة المقروءة: آخر يوم شغل فعلي لكل إيدي + تاريخ نهاية العقد
    function reportItems(parsed) {
        const iw = RCOLS.indexOf('worked'), last = new Map();
        (parsed.rows || []).forEach(r => { const id = String(r[1]).trim(), d = r[0]; if (+r[iw] > 0 && (!last.has(id) || d > last.get(id))) last.set(id, d); });
        const ids = new Set([...last.keys(), ...[...(parsed.people || new Map()).keys()].map(String)]);
        const E = parsed.ends || new Map(); E.forEach((_, id) => ids.add(String(id)));
        return [...ids].map(id => { const p = parsed.people && parsed.people.get(id), e = E.get(id); return { id, last: last.get(id) || '', contractEnd: (e && e.v) || (p && p.contractEnd) || '' }; });
    }
    async function uploadReport(parsed, onProgress) {
        const CH_N = 2500, rows = parsed.rows;
        let done = 0;
        for (let i = 0; i < rows.length; i += CH_N) {
            const part = rows.slice(i, i + CH_N);
            await Store.request('POST', '/api/report/put', { rows: part, replace: i === 0 ? parsed.dates : undefined });
            done += part.length;
            if (onProgress) onProgress(`جاري الحفظ... ${done.toLocaleString('en-US')} / ${rows.length.toLocaleString('en-US')} صف`);
        }
        if (onProgress) onProgress('جاري تحديث الساعات اليومية وبيانات المناديب...');
        let auto = null;
        try { const ds = parsed.dates || []; auto = await reactivate(reportItems(parsed), ds.length > 1 ? `سحبة ${showDate(ds[0])} - ${showDate(ds[ds.length - 1])}` : `سحبة ${showDate(ds[0] || '')}`); }
        catch (e) { console.error('reactivate', e); }
        const people = [...parsed.people.values()];
        const fin = await Store.request('POST', '/api/report/finish', { people, basis: await getBasis() });
        if (fin && auto) fin.auto = auto;
        RCACHE.clear();
        notify(['dailyHours', 'reportCouriers', 'report']);
        syncTargets().catch(e => console.error('syncTargets', e));
        // v29: كل مسؤول يوصله ملخص أداء ناسه في الشات + المناديب اللي مش متسجلين
        Store.request('POST', '/api/chat/sysreport', { dates: parsed.dates }).catch(e => console.warn('chat alert', e.message));
        return fin;
    }
    async function deleteReportDates(dates) {
        const r = await Store.request('POST', '/api/report/delete', { dates });
        RCACHE.clear(); notify(['dailyHours', 'report']);
        syncTargets().catch(e => console.error('syncTargets', e));
        return r;
    }
    // صفوف فترة من السحبة -> [{date,id,planned,worked,...}] (مع كاش في الذاكرة)
    const RCACHE = new Map();
    async function reportRows(from, to, id) {
        const key = from + '|' + to + '|' + (id || '');
        const idx = await reportIndex();
        const hit = RCACHE.get(key);
        if (hit && hit.ver === idx.ver) return hit.rows;
        const r = await Store.request('GET', '/api/report/rows', { from, to, id: id || '' });
        const cols = r.cols || RCOLS;
        const rows = r.rows.map(a => { const o = {}; cols.forEach((k, j) => { o[k] = a[j]; }); return o; });
        if (RCACHE.size > 8) RCACHE.clear();
        RCACHE.set(key, { ver: r.ver, rows });
        return rows;
    }

    /* ---------- حسابات السحبة (نفس معادلات تقرير طلبات بالظبط) ----------
       الالتزام = ساعات فعلية ÷ ساعات مخططة | التوصيلات/ساعة = إجمالي التوصيلات ÷ ساعات فعلية
       نسبة الغياب = شيفتات مغاب عنها ÷ (مُقيّمة + مغاب عنها + معتذر عنها) | التأخير = شيفتات متأخرة ÷ شيفتات مُقيّمة
       القبول = طلبات مقبولة ÷ إشعارات | الإكمال = طلبات مكتملة ÷ إجمالي الطلبات */
    function rsum(rows) {
        const s = { rows: 0, days: new Set(), riders: new Set(), workers: new Set(), active: new Set(), rd: new Set(), riderDays: 0, activeDays: 0, planned: 0, worked: 0, shifts: 0, breakH: 0, late: 0, earlyOutW: 0,
            noShow: 0, excused: 0, orders: 0, ordersDone: 0, deliv: 0, delivDone: 0, lostH: 0, notif: 0, accepted: 0, cancelled: 0, gpsPickW: 0, gpsDropW: 0 };
        const n = v => (v > 0 ? +v : 0);
        rows.forEach(r => {
            s.rows++; s.days.add(r.date); s.riders.add(String(r.id));
            // v33: المندوب بيتحسب مرة واحدة في اليوم حتى لو ليه كذا صف (كذا شيفت)
            const dk = r.date + '|' + r.id;
            if (n(r.worked) > 0) { s.workers.add(String(r.id)); s.rd.add(dk); }
            if (n(r.orders) > 0 || n(r.ordersDone) > 0 || n(r.deliv) > 0) s.active.add(dk);
            ['planned', 'worked', 'shifts', 'breakH', 'late', 'noShow', 'excused', 'orders', 'ordersDone', 'deliv', 'delivDone', 'lostH', 'notif', 'accepted', 'cancelled'].forEach(k => { s[k] += n(r[k]); });
            s.earlyOutW += n(r.earlyOut) * n(r.shifts);
            s.gpsPickW += n(r.gpsPick) * n(r.ordersDone); s.gpsDropW += n(r.gpsDrop) * n(r.ordersDone);
        });
        return rderive(s);
    }
    function rderive(s) {
        const div = (a, b) => b > 0 ? a / b : null;
        const sched = s.shifts + s.noShow + s.excused;
        // v33: زي داشبورد طلبات بالظبط: النشطين = اللي عملوا أوردر في اليوم | متوسط ساعات المندوب (H/R) = الساعات الفعلية ÷ النشطين
        if (s.rd) s.riderDays = s.rd.size;
        if (s.active) s.activeDays = s.active.size;
        const actBase = s.activeDays || s.riderDays;
        return Object.assign(s, {
            nDays: s.days.size, nRiders: s.riders.size, nWorkers: s.workers ? s.workers.size : 0,
            avgActive: div(actBase, s.days.size), avgWH: div(s.worked, s.days.size), avgPlanned: div(s.planned, s.days.size),
            commit: div(s.worked, s.planned),
            utr: div(s.delivDone, s.worked),               // زي تقرير طلبات: التوصيلات المكتملة ÷ ساعات العمل الفعلية
            avgH: div(s.worked, actBase),
            avgHW: div(s.worked, s.riderDays || actBase),   // v33: متوسط ساعات المندوب في اليوم = الساعات ÷ (كل اللي اشتغلوا × أيامهم)
            noShowRate: div(s.noShow, sched), excusedRate: div(s.excused, sched),
            lateRate: div(s.late, s.shifts), earlyOut: div(s.earlyOutW, s.shifts),
            accRate: div(Math.max(0, s.accepted - s.cancelled), s.notif),   // زي تقرير طلبات: (المقبولة − الملغاة يدوياً) ÷ الإشعارات doneRate: div(s.ordersDone, s.orders),
            breakShare: div(s.breakH, s.worked + s.breakH),
            gpsPick: div(s.gpsPickW, s.ordersDone), gpsDrop: div(s.gpsDropW, s.ordersDone)
        });
    }
    // تجميع حسب مفتاح: keyFn(row) -> مفتاح
    function rgroup(rows, keyFn) {
        const m = new Map();
        rows.forEach(r => { const k = keyFn(r); if (k == null) return; (m.get(k) || m.set(k, []).get(k)).push(r); });
        return [...m.entries()].map(([k, rs]) => ({ key: k, ...rsum(rs) }));
    }

    // مطابقة مندوب ← صف مشرف (تارجت): بالاسم الكامل أولاً، وبعدين بالاسم لو فريد (نفس قاعدة supHoursByDate)
    function supResolver(rows) {
        const ok = nameCounts(rows);
        const idx = rows.map((s, i) => ({ s: s.supervisor, i, allow: ok(s) }));
        const full = matcher(idx, x => x.s), loose = matcher(idx.filter(x => x.allow), x => x.s);
        return sup => {
            if (!clean(sup)) return null;
            const hit = full(sup, false) || loose(sup, true);
            return hit ? rows[hit.i] : null;
        };
    }

    // نموذج المشرفين الموحّد (الأساس): صفوف المشرفين من الأهداف + الحصص + المناديب (من غير أيام)
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    const r2 = n => Math.round(n * 100) / 100;
    function baseRows({ targets, couriers, fleet }) {
        const cg = courierGroups(couriers), seen = new Set(), rows = [];
        const add = (name, t) => {
            const full = supKeys(name).full;
            const r = { key: t ? 'T:' + t.id : 'S:' + full, full, name: clean(name), t: t || null, hub: t ? clean(t.hub) : '', cs: [], primary: !seen.has(full), saved: null, fkey: null };
            seen.add(full); rows.push(r); return r;
        };
        targets.forEach(t => { if (clean(t.supervisor)) add(t.supervisor, t); });
        const virt = name => { const f = supKeys(name).full; if (f && !seen.has(f)) add(name, null); };
        Object.keys(fleet).forEach(virt);
        couriers.forEach(c => virt(c.supervisor));
        const fk = {}; Object.keys(fleet).forEach(n => { const f = supKeys(n).full; if (!(f in fk)) fk[f] = n; });
        rows.forEach(r => {
            r.cs = cg(r.name, false);
            if (!r.hub) { const cnt = {}; r.cs.forEach(c => { const h = clean(c.hub); if (h) cnt[h] = (cnt[h] || 0) + 1; }); r.hub = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || ''; }
            if (r.primary && fk[r.full] != null) { r.fkey = fk[r.full]; r.saved = fleet[r.fkey]; }
        });
        return rows;
    }

    /* ---------- نموذج الأداء اليومي: «الشغال» = مندوب ليه ساعات فعلية في اليوم ده (من الورديات) ----------
       لكل مشرف ولكل يوم: عدد المناديب اللي اشتغلوا فعلاً (مكن/عجل/Walker) ← التارجت اليومي = (مكن × حصة + عجل × حصة) × المعامل
       مفيش مندوب بيتحسب في القوة أو التارجت في يوم مالوش فيه وردية. المشرف اللي ماحدش من مناديبه اشتغل في اليوم تارجته = 0 في اليوم ده.
       الصف: { ...baseRow, pd:{date:{riders,bike,bicycle,walker,noVeh,hours,target}}, days:[...], stats, target (متوسط يومي)، monthly, live }
       hubs: [{ key, name, days:{date:{hours,target,riders,bike,bicycle,walker,untRiders}} }] — المقر بيتجمّع من نفس صفوف المشرفين */
    function perfModel({ targets, couriers, fleet, daily }) {
        targets = targets || []; couriers = couriers || []; daily = daily || [];
        fleet = isObj(fleet) ? fleet : {};
        const rows = baseRows({ targets, couriers, fleet });
        const sups = rows.map(r => ({ supervisor: r.name }));
        const ok = nameCounts(sups);
        const idx = sups.map((s, i) => ({ s: s.supervisor, i, allow: ok(s) }));
        const full = matcher(idx, x => x.s), loose = matcher(idx.filter(x => x.allow), x => x.s);
        const resolve = sup => { if (!clean(sup)) return null; const h = full(sup, false) || loose(sup, true); return h ? rows[h.i] : null; };
        const cm = new Map(couriers.map(c => [String(c.id), c]));
        const H = new Map(), dates = new Set(), noVeh = new Set(), unmatched = {};
        let unmatchedHours = 0;
        const hubOf = name => { const k = hubKey(name); if (!k) return null; let h = H.get(k); if (!h) { h = { key: k, name: clean(name), days: {} }; H.set(k, h); } return h; };
        const emptyDay = () => ({ hours: 0, hoursV: 0, hBike: 0, hBicycle: 0, hWalker: 0, tHours: 0, target: 0, riders: 0, bike: 0, bicycle: 0, walker: 0, noVeh: 0, untRiders: 0 });
        const dayOf = (o, date) => o[date] || (o[date] = emptyDay());
        rows.forEach(r => { r.pd = {}; if (r.hub) hubOf(r.hub); });
        daily.forEach(item => {
            const c = cm.get(String(item.empId));
            const row = resolve(clean((c && c.supervisor) || item.supervisor));
            const hubName = clean((row && row.hub) || (c && c.hub) || item.hub);
            const kind = vehKind(c);
            Object.entries(item.hours || {}).forEach(([date, v]) => {
                const h = hoursOf(v); if (!(h > 0)) return;
                dates.add(date);
                if (row) {
                    const d = dayOf(row.pd, date); d.riders++; d.hours += h;
                    if (kind) { d[kind]++; d.hoursV += h; d['h' + kind[0].toUpperCase() + kind.slice(1)] += h; } else { d.noVeh++; noVeh.add(String(item.empId)); }
                } else unmatchedHours += h;
                const hb = hubOf(hubName);
                if (!hb) { const u = hubName || '(بدون مقر)'; unmatched[u] = (unmatched[u] || 0) + h; return; }
                const hd = dayOf(hb.days, date); hd.hours += h; hd.riders++;
                if (kind) hd[kind]++; else hd.noVeh++;
            });
        });
        const live = dates.size > 0;
        rows.forEach(r => {
            const q = r.primary ? r.saved : null, man = r.t ? num(r.t.daily) : 0;
            const hb = r.hub ? hubOf(r.hub) : null;
            Object.entries(r.pd).forEach(([date, d]) => {
                const qh = q ? quotaHours(q) : null;
                // d.bike/d.bicycle/d.walker = عدد الراكبين اللي اشتغلوا فعلاً في اليوم ده
                // qh.bike/qh.bicycle/qh.walker = ساعات المركبة الواحدة في اليوم (من supervisorFleet)
                d.target = q ? r2((d.bike * qh.bike + d.bicycle * qh.bicycle + d.walker * qh.walker) * FACTOR) : man;
                // المحقق في النسبة = ساعات المناديب اللي التارجت متحسب ليهم بس (الأنواع اللي ساعاتها > 0 لو فيه حصة | كل الفريق لو تارجت يدوي)
                d.tHours = q ? (qh.bike > 0 ? d.hBike : 0) + (qh.bicycle > 0 ? d.hBicycle : 0) + (qh.walker > 0 ? d.hWalker : 0) : (d.target > 0 ? d.hours : 0);
                if (hb) { const hd = dayOf(hb.days, date); hd.target += d.target; hd.tHours += d.tHours; if (!(d.target > 0)) hd.untRiders += d.riders; }
            });
            const ds = Object.keys(r.pd).sort();
            r.days = ds.map(date => ({ date, ...r.pd[date] }));
            r.live = live;
            if (live) {
                const n = ds.length, avg = k => n ? r.days.reduce((a, d) => a + d[k], 0) / n : 0;
                const bike = r2(avg('bike')), bicycle = r2(avg('bicycle')), walker = r2(avg('walker')), force = r2(avg('bike') + avg('bicycle') + avg('walker'));
                const has = !!(q || r.t), tAvg = n ? r2(avg('target')) : (r.t ? man : null);
                r.stats = { bike, bicycle, walker, force, left: r.cs.length - r.cs.filter(c => !isLeft(c)).length, required: r2(force * FACTOR),
                    target: has ? tAvg : null, avgReq: force && has && tAvg != null ? r2(tAvg / force) : 0, workDays: n };
                r.target = has ? tAvg : null;
                r.monthly = r.target == null ? null : r2(r.target * 30);
            } else {   // مفيش ورديات خالص: نرجع للحساب القديم (كل المناديب غير المقالين)
                r.stats = supStats(r.cs, q); r.stats.workDays = 0;
                r.target = q ? r.stats.target : (r.t ? num(r.t.daily) : null);
                r.monthly = q ? r.stats.target * 30 : (r.t ? (num(r.t.monthly) || num(r.t.daily) * 30) : null);
            }
        });
        const hubs = [...H.values()];
        hubs.forEach(h => Object.values(h.days).forEach(d => { d.target = r2(d.target); }));
        return { rows, hubs, dates: [...dates].sort(), live, unmatched, unmatchedHours, noVeh: noVeh.size };
    }
    const supModel = o => perfModel(o).rows;

    // ملخص فترة: days = { date: {hours,target,riders,...} } ، dates = قائمة أيام الفترة (اختياري)
    // بيحسب بس الأيام اللي فيها مناديب اشتغلوا فعلاً. النسبة = المحقق ÷ مجموع تارجت الأيام دي
    function perfSum(days, dates) {
        let n = 0, h = 0, all = 0, t = 0, rid = 0, b = 0, c = 0, w = 0, unt = 0;
        (dates || Object.keys(days || {})).forEach(date => {
            const d = days && days[date]; if (!d || !(d.riders > 0 || d.hours > 0)) return;
            n++; h += (d.tHours != null ? d.tHours : d.hours); all += d.hours; t += d.target || 0; rid += d.riders; b += d.bike || 0; c += d.bicycle || 0; w += d.walker || 0; unt += d.untRiders || 0;
        });
        const a = k => n ? k / n : 0;
        return { days: n, hours: h, allHours: all, target: t, miss: Math.max(0, t - h), pct: t > 0 ? h / t * 100 : null,
            avgForce: a(rid), avgBike: a(b), avgBicycle: a(c), avgWalker: a(w), avgTarget: a(t), avgHours: a(h), avgUnt: a(unt) };
    }

    /* ---------- قواعد المقرات: مكافأة / استهداف إعلاني / خصم ومساءلة (متخزنة في hubTracking.config وبتتشارك بين الصفحات) ---------- */
    const RULE_DEF = { commPct: 85, commValue: 500, warnPct: 60, minTargetPct: 40, deductValue: 200 };
    function rules(cfg) {
        const r = { ...RULE_DEF };
        Object.keys(RULE_DEF).forEach(k => { if (cfg && cfg[k] != null && cfg[k] !== '' && isFinite(+cfg[k])) r[k] = +cfg[k]; });
        return r;
    }
    async function getRules() { const t = await get('hubTracking', {}); return rules(t && t.config); }
    // reward: عدّى نسبة المكافأة | ok: عادي | ads: تحت نسبة الاستهداف (حملات إعلانية) | penalty: تحت الحد الأدنى (خصم ومساءلة + حملات) | na: مفيش تارجت
    function tierOf(p, R) { if (p == null) return 'na'; if (p >= R.commPct) return 'reward'; if (p < R.minTargetPct) return 'penalty'; if (p < R.warnPct) return 'ads'; return 'ok'; }

    /* ---------- الفترة المشتركة بين صفحة الأهداف وصفحة المتابعة (عشان الأرقام تتطابق) ---------- */
    const RANGE_KEY = 'apache-range';
    function savedRange() { try { const v = localStorage.getItem(RANGE_KEY); return ['7', '14', '30', 'all'].includes(v) ? v : '30'; } catch (e) { return '30'; } }
    function saveRange(v) { try { if (['7', '14', '30', 'all'].includes(v)) localStorage.setItem(RANGE_KEY, v); } catch (e) { /* ignore */ } }
    // dates مرتبة تصاعدياً. range: '7' | '14' | '30' | 'all' | 'custom' (+ from/to). بيرجّع { from, to, list }
    function pickPeriod(dates, range, from, to) {
        if (!dates.length) return { from: '', to: '', list: [] };
        const first = dates[0], last = dates[dates.length - 1];
        let f = first, t = last;
        if (range === 'custom') { f = from || first; t = to || last; if (f > t) [f, t] = [t, f]; }
        else if (range !== 'all') {
            const n = Math.max(1, +range || 30), d = new Date(last + 'T00:00:00Z');
            d.setUTCDate(d.getUTCDate() - (n - 1));
            f = d.toISOString().slice(0, 10); if (f < first) f = first;
        }
        return { from: f, to: t, list: dates.filter(x => x >= f && x <= t) };
    }

    /* ---------- بيانات الداشبورد / المتابعة (الساعات + التارجت اليومي لكل مقر من الشغالين فعلاً) ---------- */
    // { targets:{ مقر: تارجت يومي حالي }, days:[{ date, hubs:{ مقر: ساعات }, tg:{ مقر: تارجت اليوم ده }, riders, manual }], perf, rules }
    async function followFull() {
        const [trk, tg, dh, cs, fl, st] = await Promise.all([
            get('hubTracking', {}), getList('hubTargets'), ensureHoursFresh(), getList('couriers'), get('supervisorFleet', {}), get('fleetSettings', {})]);
        applySettings(st);
        const t = trk && typeof trk === 'object' ? trk : {};
        const perf = perfModel({ targets: tg, couriers: cs, fleet: fl, daily: dh });
        const names = new Map();
        (t.hubs || []).forEach(h => { const k = hubKey(h.name); if (k && !names.has(k)) names.set(k, h.name); });
        const cur = hubTargetTotals(tg);
        cur.forEach(a => { if (!names.has(a.key)) names.set(a.key, a.name); });
        perf.hubs.forEach(h => { if (!names.has(h.key)) names.set(h.key, h.name); });
        const targets = {};
        names.forEach((name, k) => {
            const a = cur.find(x => x.key === k), old = (t.hubs || []).find(h => hubKey(h.name) === k);
            targets[name] = a ? a.daily : num(old && old.target);
        });
        // الأيام اليدوية (manual:true) هي اللي بتتقدّم. أي يوم تاني الورديات هي المرجع فيه
        const dset = new Set(perf.dates), manual = new Map();
        (t.days || []).forEach(d => { if (d && d.date && (d.manual === true || (d.manual !== false && !dset.has(d.date)))) manual.set(d.date, d); });
        const days = [];
        [...new Set([...perf.dates, ...manual.keys()])].sort().forEach(date => {
            const hubs = {}, tgd = {}, riders = {}, unt = {};
            if (manual.has(date)) {
                Object.entries(manual.get(date).hours || {}).forEach(([n, v]) => { const nm = names.get(hubKey(n)) || n; hubs[nm] = (hubs[nm] || 0) + hoursOf(v); tgd[nm] = targets[nm] || 0; });
                days.push({ date, hubs, tg: tgd, riders, unt, manual: true }); return;
            }
            perf.hubs.forEach(hb => {
                const d = hb.days[date]; if (!d) return;
                const nm = names.get(hb.key) || hb.name;
                hubs[nm] = d.hours; tgd[nm] = d.target; riders[nm] = d.riders; unt[nm] = d.untRiders;
            });
            days.push({ date, hubs, tg: tgd, riders, unt, manual: false });
        });
        return { targets, days, names: [...names.values()], perf, rules: rules(t.config), unmatched: perf.unmatched, unmatchedHours: perf.unmatchedHours };
    }
    async function follow() {
        const f = await followFull();
        return { targets: f.targets, days: f.days.map(d => ({ date: d.date, hubs: d.hubs, tg: d.tg })) };
    }

        return { get, set, getList, onChange, clean, toEn, num, nz, hubKey, supKeys, isLeft, hoursOf, setLeftWorked, reactivate,
        collapse, canonSup, titleName, normPhone, fmtPhone, normNid, isoDate, normVehicle, normStatus, showDate,
        tidyCourier, issues, syncTargets,
        matcher, courierGroups, hubTargetTotals, setSupTarget, setSupTargets,
        vehOf, setFactor, getFactor, setHours, getHours, applySettings, quotaHours, vehKind, fleetFor, supStats,
        hubHoursByDate, supHoursByDate, supResolver, supModel, perfModel, perfSum, rules, getRules, tierOf, r2, savedRange, saveRange, pickPeriod,
        linkSupervisors, rebuildDailyHours, ensureHoursFresh, follow, followFull, hoursSec, getBasis, setBasis,
        hourDates, notify, RCOLS, parseReport, parseDelimited, readReportFile, readReportTable, reportIndex, uploadReport, deleteReportDates, reportRows, rsum, rgroup };
})();