/**
 * paycore.js - المنطق المشترك لكل صفحات النظام (الموظفين، العقود، المرتبات، الداشبورد)
 * 1) تقسيم الراتب الإجمالي تلقائيًا: أجر اشتراك تأميني + بدلات + حصص التأمين
 * 2) توحيد صيغة التاريخ: يوم/شهر/سنة في كل الصفحات (عرض + حقول الإدخال)
 * 3) الشيفتات الموحدة (صباحي / صباحي متأخر / نهاري / ليلي / ليلي متأخر / مرن للكوادر)
 * لازم يتحمّل بعد storage.js و db.js وقبل سكريبت الصفحة.
 */
(function () {
    'use strict';
    const r2 = v => Math.round((+v || 0) * 100) / 100;
    const pad = n => String(n).padStart(2, '0');
    const AR = '٠١٢٣٤٥٦٧٨٩';
    const dig = s => String(s == null ? '' : s).replace(/[٠-٩]/g, x => AR.indexOf(x));

    /* ================= التاريخ: يوم/شهر/سنة ================= */
    window.todayISO = function () { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
    // أي تاريخ بصيغة yyyy-mm-dd => dd/mm/yyyy (لو القيمة مش تاريخ بترجع زي ما هي)
    window.fd = function (s) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s == null ? '' : s));
        return m ? m[3] + '/' + m[2] + '/' + m[1] : (s == null ? '' : String(s));
    };
    // تاريخ ووقت (ISO كامل) => dd/mm/yyyy HH:MM بتوقيت الجهاز
    window.fdt = function (s) {
        if (!s) return '';
        const d = new Date(s);
        if (isNaN(d)) return String(s);
        return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    };
    const AR_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    window.fdLong = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); if (!m) return ''; return AR_DAYS[new Date(+m[1], +m[2] - 1, +m[3]).getDay()] + ' ' + fd(s); };

    function parseDMY(t) {
        t = dig(t).trim();
        const m = /^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{4})$/.exec(t) || /^(\d{2})(\d{2})(\d{4})$/.exec(t);
        if (!m) return null;
        const d = +m[1], mo = +m[2], y = +m[3], x = new Date(y, mo - 1, d);
        if (y < 1900 || y > 2100 || x.getFullYear() !== y || x.getMonth() !== mo - 1 || x.getDate() !== d) return null;
        return y + '-' + pad(mo) + '-' + pad(d);
    }

    const valDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

    // يحوّل أي input[type=date] لخانة نص بصيغة يوم/شهر/سنة، والقيمة الحقيقية (yyyy-mm-dd) بتفضل في الحقل الأصلي المخفي
    function enhance(inp) {
        if (inp._dp || inp.type !== 'date') return;
        inp._dp = 1;
        const wrap = document.createElement('span');
        wrap.className = 'dp-wrap';
        wrap.style.cssText = 'position:relative;display:flex;align-items:center;gap:4px;width:100%;min-width:0;flex:1';
        const vis = document.createElement('input');
        vis.type = 'text';
        vis.className = inp.className;
        const st = inp.getAttribute('style'); if (st) vis.setAttribute('style', st);
        vis.placeholder = 'يوم/شهر/سنة';
        vis.inputMode = 'numeric';
        vis.maxLength = 10;
        vis.autocomplete = 'off';
        vis.style.direction = 'ltr'; vis.style.textAlign = 'right';
        vis.disabled = inp.disabled; vis.required = inp.required;
        if (inp.title) vis.title = inp.title;
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'dp-btn'; btn.tabIndex = -1; btn.title = 'اختيار من التقويم';
        btn.innerHTML = '<i class="fas fa-calendar-days"></i>';
        btn.disabled = inp.disabled;
        inp.parentNode.insertBefore(wrap, inp);
        wrap.append(vis, btn, inp);
        inp.style.cssText = 'position:absolute!important;opacity:0!important;pointer-events:none!important;width:1px!important;height:1px!important;min-width:0!important;left:0;bottom:0;padding:0!important;border:0!important;margin:0!important';
        inp.tabIndex = -1;

        const show = () => { vis.value = fd(valDesc.get.call(inp)); };
        const inRange = iso => (!inp.min || iso >= inp.min) && (!inp.max || iso <= inp.max);
        const commit = v => {
            if (valDesc.get.call(inp) !== v) {
                valDesc.set.call(inp, v);
                inp.dispatchEvent(new Event('input', { bubbles: true }));
                inp.dispatchEvent(new Event('change', { bubbles: true }));
            }
        };
        // أي كود بيعمل el.value = '...' يتزامن مع الخانة الظاهرة
        Object.defineProperty(inp, 'value', {
            configurable: true,
            get() { return valDesc.get.call(inp); },
            set(v) { valDesc.set.call(inp, v); show(); vis.classList.remove('bad'); }
        });
        inp.focus = () => vis.focus();
        show();

        vis.addEventListener('input', e => {
            e.stopPropagation();
            const d = dig(vis.value).replace(/\D/g, '').slice(0, 8);
            const t = d.length > 4 ? d.slice(0, 2) + '/' + d.slice(2, 4) + '/' + d.slice(4) : d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d;
            if (vis.value !== t) vis.value = t;
            if (!d) { vis.classList.remove('bad'); commit(''); }
            else if (d.length === 8) {
                const iso = parseDMY(t);
                if (iso && inRange(iso)) { vis.classList.remove('bad'); commit(iso); } else vis.classList.add('bad');
            } else vis.classList.remove('bad');
        });
        vis.addEventListener('change', e => e.stopPropagation());
        vis.addEventListener('blur', () => { show(); vis.classList.remove('bad'); });
        inp.addEventListener('change', show);
        btn.addEventListener('click', e => {
            e.preventDefault();
            if (inp.disabled) return;
            try { inp.showPicker(); } catch (x) { vis.focus(); }
        });
        new MutationObserver(() => { vis.disabled = inp.disabled; btn.disabled = inp.disabled; })
            .observe(inp, { attributes: true, attributeFilter: ['disabled'] });
    }
    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches && root.matches('input[type=date]')) enhance(root);
        root.querySelectorAll && root.querySelectorAll('input[type=date]').forEach(enhance);
    }
    function initDates() {
        const css = document.createElement('style');
        css.textContent = '.dp-btn{background:none;border:none;color:#8a8a8a;cursor:pointer;padding:4px 6px;font-size:.9rem}.dp-btn:hover{color:#FFC72C}.dp-btn:disabled{opacity:.4;cursor:not-allowed}input.bad{border-color:#ff1a1a!important;outline:1px solid #ff1a1a}@media print{.dp-btn{display:none}}';
        document.head.appendChild(css);
        scan(document.body);
        new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(scan))).observe(document.body, { childList: true, subtree: true });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initDates); else initDates();

    /* ================= الأجور والتأمين ================= */
    const DEF = {
        div: 1.3, round: 10, lateT1: 15, lateT2: 30, lateT3: 60, graceOut: 0, insEmp: 11, insCo: 18.75, insMin: 0, insMax: 0, daysFix: 30, startMonth: '2026-10', otDay: 1.35, otNight: 1.7,
        allow: [{ n: 'بدل انتقال', p: 30 }, { n: 'بدل سكن', p: 30 }, { n: 'بدل طبيعة عمل', p: 20 }, { n: 'بدل غلاء معيشة', p: 20 }],
        // الشيفتات (الوقت 24 ساعة؛ العرض ص/م بيتحدد من المتصفح). ids ثابتة: s1 s2 s3 قديمة وs4 s5 s6 جديدة
        shifts: [
            { id: 's1', n: 'صباحي', start: '09:00', end: '18:00', brk: 1 },               // 09:00 ص - 06:00 م
            { id: 's2', n: 'صباحي متأخر', start: '10:00', end: '19:00', brk: 1 },         // 10:00 ص - 07:00 م
            { id: 's4', n: 'نهاري', start: '15:00', end: '00:00', brk: 1 },               // 03:00 م - 12:00 ص
            { id: 's3', n: 'ليلي', start: '18:00', end: '03:00', brk: 1 },                // 06:00 م - 03:00 ص
            { id: 's5', n: 'ليلي متأخر', start: '19:00', end: '04:00', brk: 1 },          // 07:00 م - 04:00 ص
            // مرن (للكوادر): بدون مواعيد ثابتة => مفيش خصم تأخير ولا انصراف مبكر.
            // الأوقات هنا بس لحساب سعر الساعة (8 ساعات مدفوعة).
            { id: 's6', n: 'مرن (للكوادر)', start: '09:00', end: '18:00', brk: 1, flex: true }
        ],
        shiftsVer: 2,
        prof: {}
    };
    let cfg = null;

    const SH_VER = 2;
    const LEGACY_OPEN = 'مواعيد مفتوحة (مستثنى من الحضور والانصراف)';
    const OLD_SHIFTS = [{ id: 's1', n: 'صباحي 9 - 6' }, { id: 's2', n: 'صباحي متأخر 10 - 7' }, { id: 's3', n: 'ليلي' }];

    // ترحيل مرة واحدة: يستبدل الشيفتات المحفوظة بالقائمة الجديدة ويحدّث الموظفين المرتبطين بالأسماء القديمة.
    // كله بيتحفظ في فولدر data (payrollCfg + employees).
    async function migrateShifts(saved) {
        const oldS = Array.isArray(saved.shifts) && saved.shifts.length ? saved.shifts : OLD_SHIFTS;
        const fresh = structuredClone(DEF.shifts);
        const ids = new Set(fresh.map(s => s.id));
        const flex = fresh.find(s => s.flex);
        cfg.shifts = fresh;
        cfg.shiftsVer = SH_VER;
        // موظف مربوط بشيفت اتحذف (مخصص) يرجع للصباحي
        Object.keys(cfg.prof).forEach(k => { const p = cfg.prof[k]; if (p && p.shift && !ids.has(p.shift)) p.shift = 's1'; });
        // اسم الشيفت القديم -> اسم الشيفت الجديد بنفس الـ id
        const nameOf = {};
        oldS.forEach(s => { const ns = fresh.find(x => x.id === s.id); if (ns) nameOf[s.n] = ns.n; });
        const emps = await DB.get('employees', []);
        if (Array.isArray(emps)) {
            let ch = false;
            for (const e of emps) {
                if (!e) continue;
                if (e.schedule === LEGACY_OPEN) {                       // "مواعيد مفتوحة" القديمة => الشيفت المرن
                    e.schedule = flex.n; ch = true;
                    cfg.prof[e.id] = Object.assign(cfg.prof[e.id] || {}, { shift: flex.id });
                } else if (e.schedule && nameOf[e.schedule] && nameOf[e.schedule] !== e.schedule) {
                    e.schedule = nameOf[e.schedule]; ch = true;
                }
            }
            if (ch) await DB.set('employees', emps);
        }
        await DB.set('payrollCfg', cfg);
    }

    async function loadCfg() {
        const c = await DB.get('payrollCfg', {});
        cfg = Object.assign(structuredClone(DEF), c || {});
        cfg.prof = cfg.prof || {};
        if (!c || c.shiftsVer !== SH_VER) await migrateShifts(c || {});   // بنقارن بالنسخة المحفوظة (مش بالافتراضية)
        return cfg;
    }
    const isIns = e => !(e && (e.insured === false || e.insured === 'غير مؤمن عليه'));
    // موظف بمواعيد مرنة (مفيش حضور وانصراف ولا خصم تأخير)
    const isOpen = e => !!e && (e.schedule === LEGACY_OPEN || ((cfg || DEF).shifts || []).some(s => s.flex && s.n === e.schedule));

    /**
     * الراتب الإجمالي (اللي الموظف بياخده) => 
     *   أجر الاشتراك التأميني = (الإجمالي ÷ 1.30) متقرّب لأعلى 10 جنيه
     *   البدلات = الإجمالي - أجر الاشتراك (موزعة بالنسب، وآخر بدل بياخد الباقي علشان المجموع يطلع مظبوط)
     *   لو مؤمن عليه: حصة الشركة + حصة الموظف (الاتنين على الشركة)
     *   لو مش مؤمن عليه: نفس التقسيم لكن التأمين = صفر
     */
    function split(gross, insured, c) {
        c = c || cfg || DEF;
        gross = r2(gross);
        const out = { gross, basic: 0, allow: 0, parts: [], insB: 0, emp: 0, co: 0, insured: insured !== false };
        if (!(gross > 0)) return out;
        const w = Math.ceil(Math.round(gross / c.div / c.round * 1e6) / 1e6) * c.round;   // الحماية من أخطاء الفاصلة العائمة
        out.basic = Math.min(w, gross);
        out.allow = r2(gross - out.basic);
        let left = out.allow;
        out.parts = c.allow.map((a, i) => {
            const v = i === c.allow.length - 1 ? r2(left) : r2(out.allow * a.p / 100);
            left = r2(left - v);
            return { n: a.n, v };
        });
        if (out.insured) {
            let b = out.basic;
            if (c.insMax > 0) b = Math.min(b, c.insMax);
            if (c.insMin > 0) b = Math.max(b, c.insMin);
            out.insB = b;
            out.emp = r2(b * c.insEmp / 100);
            out.co = r2(b * c.insCo / 100);
        }
        return out;
    }
    // يطبّق التقسيم على سجل الموظف (basic = أجر الاشتراك، allow = البدلات، salary = الإجمالي)
    function apply(e) {
        let g = +e.salary;
        if (!(g > 0)) g = (+e.basic || 0) + (+e.allow || 0);
        e.salary = r2(g);
        const s = split(e.salary, isIns(e));
        e.basic = s.basic; e.allow = s.allow;
        e.name = e.nameAr || e.name;
        e.payAuto = 1;
        return s;
    }
    /* ===== فترات الإيقاف / انتهاء الخدمة =====
       e.gaps = [{from, to}]: from = أول يوم مش بيتحسب، to = أول يوم بيتحسب تاني (فاضي = لسه خارج الخدمة)
       - منتهية خدمته: بيتحسب لحد تاريخ الانتهاء (شامل)، والتاني بعده مش بيتحسب
       - موقوف: بيتحسب لحد اليوم اللي قبل تاريخ الإيقاف
       - لو رجع نشط: بيتحسب من يوم الرجوع */
    const OUT = ['موقوف', 'منتهية خدمته'];
    function isOut(e) { return !!e && OUT.includes(e.status); }
    function nextDay(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
        if (!m) return '';
        const d = new Date(+m[1], +m[2] - 1, +m[3] + 1);
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    }
    function gaps(e) {
        const g = ((e && e.gaps) || []).map(x => ({ from: x.from, to: x.to || '' }));
        // سجلات قديمة (قبل نظام الفترات): نستنتج الفترة من الحالة والتواريخ
        if (isOut(e) && !g.some(x => !x.to)) {
            const from = e.status === 'منتهية خدمته' && e.endDate ? nextDay(e.endDate)
                : e.status === 'موقوف' && e.suspendDate ? e.suspendDate : '0000-01-01';
            g.push({ from, to: '' });
        }
        return g;
    }
    // تاريخ التعيين: قبله الموظف مش بيتحسب (المرتب بيبدأ من يوم التعيين نفسه)
    function hired(e, ds) { const h = e && e.hireDate; return !(/^\d{4}-\d{2}-\d{2}$/.test(h || '') && ds < h); }
    // هل اليوم ده (yyyy-mm-dd) بيتحسب للموظف؟
    function counts(e, ds) { return hired(e, ds) && !gaps(e).some(x => ds >= x.from && (!x.to || ds < x.to)); }
    // هل للموظف أي يوم محسوب في الشهر ده؟ (first = yyyy-mm-01)
    function inMonth(e, first) {
        if (!e) return false;
        const y = +String(first).slice(0, 4), m = +String(first).slice(5, 7), dim = new Date(y, m, 0).getDate(), g = gaps(e);
        for (let d = 1; d <= dim; d++) {
            const ds = String(first).slice(0, 8) + pad(d);
            if (hired(e, ds) && !g.some(x => ds >= x.from && (!x.to || ds < x.to))) return true;
        }
        return false;
    }
    window.PayCore = { DEF, loadCfg, isOpen, isOut, nextDay, gaps, counts, inMonth, LEGACY_OPEN, split, apply, isIns, r2, get cfg() { return cfg; }, set cfg(v) { cfg = v; } };
})();
