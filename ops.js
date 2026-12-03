/**
 * ops.js (v34) — حاجات مشتركة بين صفحات «إدارة الحجوزات» و«العهدة والمخزن» و«المحافظ الإلكترونية»
 * لازم يتحمّل بعد storage.js و auth.js.
 * البيانات كلها بتيجي من مسار واحد على السيرفر: GET /api/ops/data
 *   - المحرر والمدير: كل المناديب
 *   - المشاهد (مشرف / مكتب / زون / مقر / متابعة ...): مناديب جهته بس (السيرفر هو اللي بيفلتر)
 */
const Ops = (() => {
    const $ = id => document.getElementById(id);
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const toEn = s => String(s == null ? '' : s).replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x0660).replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x06F0).replace(/٫/g, '.').replace(/٬/g, ',');
    const n0 = v => { const x = parseFloat(typeof v === 'string' ? toEn(v).replace(/[,\s]/g, '').replace(/^\((.*)\)$/, '-$1') : v); return isFinite(x) ? x : 0; };
    const fmt = (v, d = 0) => (Math.round(n0(v) * 10 ** d) / 10 ** d).toLocaleString('en-US', { maximumFractionDigits: d });
    const money = v => n0(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pct = p => p == null || !isFinite(p) ? '—' : Math.round(p * 100) + '%';
    // نفس مفتاح المطابقة اللي على السيرفر
    const nkey = s => toEn(s).toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '')
        .replace(/مهندسيين/g, 'مهندسين').replace(/[\s:：_\-.,،()]+/g, '');
    const hubKey = s => nkey(s).replace(/^مقر/, '').replace(/^ال/, '');
    const isLeft = c => /اقال|إقال|مفصول|terminat|fired|left/i.test(String((c && c.status) || ''));
    const today = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
    const showDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? `${+m[3]}/${+m[2]}` : (d || '—'); };
    const fullDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : (d || '—'); };
    const daysBetween = (a, b) => { if (!a || !b) return null; const x = Date.parse(a + 'T12:00:00Z'), y = Date.parse(b + 'T12:00:00Z'); return isFinite(x) && isFinite(y) ? Math.round((y - x) / 86400000) : null; };
    const newId = p => (p || 'x') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

    let ME = null, D = null, HUBS = new Map(), CMAP = new Map();

    async function boot() {
        ME = await AuthModule.requireLogin();
        if (!ME) return null;
        const nm = ME.fullName || ME.username;
        if ($('userName')) $('userName').textContent = nm;
        if ($('userRole')) $('userRole').textContent = AuthModule.roleLabel(ME.role) + (ME.role === 'viewer' && ME.scopeName ? ' — ' + ME.scopeName : '');
        if ($('avatarTxt')) $('avatarTxt').textContent = String(nm).trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('');
        document.documentElement.classList.toggle('is-editor', ME.role === 'admin' || ME.role === 'user' || (ME.role === 'custom' && AuthModule.can(ME, AuthModule.PAGE_SEC[(location.pathname.split('/').pop() || '').toLowerCase()], 'e')));
        return ME;
    }
    async function load(parts, extra) {
        D = await Store.request('GET', '/api/ops/data', Object.assign({ parts: [].concat(parts || []), sec: AuthModule.PAGE_SEC[(location.pathname.split('/').pop() || '').toLowerCase()] || '' }, extra || {}));
        if (Array.isArray(D.crows) && Array.isArray(D.ccols)) {   // v37: جدول مضغوط (القيم المتكررة أرقام في قاموس)
            const K = D.ccols, dict = D.cdict || [], F = new Set(D.cdictF || []);
            D.couriers = D.crows.map(r => { const o = {}; K.forEach((k, i) => { let v = r[i]; if (v === '' || v == null) return; if (F.has(k) && typeof v === 'number') v = dict[v]; o[k] = v; }); return o; });
            delete D.crows; delete D.cdict;
        }
        HUBS = new Map((D.hubs || []).map(h => [hubKey(h.name), h]));
        CMAP = new Map((D.couriers || []).map(c => [String(c.id), c]));
        return D;
    }
    // المشرف أو المكتب بتاع المندوب (نفس المفتاح اللي على السيرفر)
    function unitOf(c) {
        if (!c) return { key: '', type: '', name: '', label: 'بدون مشرف' };
        const s = String(c.supervisor || '').trim(), o = String(c.office || '').trim();
        if (s) return { key: 's:' + nkey(s), type: 'supervisor', name: s, label: s };
        if (o) return { key: 'o:' + nkey(o), type: 'office', name: o, label: 'مكتب : ' + o };
        return { key: '', type: '', name: '', label: 'بدون مشرف' };
    }
    const unitByKey = k => {
        if (!k) return { key: '', label: 'بدون مشرف' };
        const u = (D.units || []).find(x => (x.type === 'office' ? 'o:' : 's:') + nkey(x.name) === k);
        if (u) return { key: k, type: u.type, name: u.name, label: u.type === 'office' ? 'مكتب : ' + u.name : u.name };
        return null;
    };
    // المدير = مدير المقر : المقر
    function managerOf(c) {
        if (!c) return '';
        const h = HUBS.get(hubKey(c.hub));
        const m = (h && h.manager) || String(c.areaManager || '').trim(), hn = (h && h.name) || String(c.hub || '').trim();
        return m && hn ? m + ' : ' + hn : (m || hn || '');
    }
    const courier = id => CMAP.get(String(id).trim());
    // كل المشرفين والمكاتب (اللي في الهيكلة + اللي عليهم مناديب)
    function allUnits() {
        const m = new Map();
        (D.units || []).forEach(u => { const k = (u.type === 'office' ? 'o:' : 's:') + nkey(u.name); if (!m.has(k)) m.set(k, { key: k, type: u.type, name: u.name, label: u.type === 'office' ? 'مكتب : ' + u.name : u.name, hub: u.hub || '' }); });
        (D.couriers || []).forEach(c => { const u = unitOf(c); if (u.key && !m.has(u.key)) m.set(u.key, { ...u, hub: c.hub || '' }); });
        return [...m.values()];
    }
    const lastReportDate = () => { const ds = (D && D.dates) || []; return ds.length ? ds[ds.length - 1] : ''; };

    /* ---------- واجهة ---------- */
    function toast(msg, type = 'success') {
        const t = $('toast'); if (!t) return alert(msg);
        t.className = 'toast ' + type;
        t.querySelector('i').className = 'fas ' + (type === 'error' ? 'fa-circle-xmark' : 'fa-check-circle');
        $('toastMsg').textContent = msg;
        t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 3200);
    }
    function closeModals() { document.querySelectorAll('.modal').forEach(m => m.classList.remove('show')); }
    function openModal(id) { $(id).classList.add('show'); }
    function confirmBox(title, text, okLbl) {
        return new Promise(res => {
            $('cTitle').textContent = title; $('cText').textContent = text; $('cBtn').textContent = okLbl || 'تأكيد';
            $('cBtn').onclick = () => { closeModals(); res(true); };
            openModal('confirmModal');
            const m = $('confirmModal'); const off = () => { if (!m.classList.contains('show')) { res(false); } else setTimeout(off, 300); }; setTimeout(off, 300);
        });
    }
    // شريط تقدّم صغير (نسبة)
    const bar = (p, good) => { const v = p == null ? 0 : Math.max(0, Math.min(1, p)); const col = good == null ? 'var(--apache-yellow)' : (good ? 'var(--green)' : 'var(--apache-red-light)'); return `<span class="mbar"><i style="width:${Math.round(v * 100)}%;background:${col}"></i></span>`; };

    /* ---------- قراية ملفات إكسيل ---------- */
    let xlP = null;
    function loadXlsx() {
        if (window.XLSX && XLSX.read) return Promise.resolve();
        if (xlP) return xlP;
        const one = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = () => (window.XLSX && XLSX.read ? res() : rej()); s.onerror = rej; document.head.appendChild(s); });
        xlP = one('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js').catch(() => one('./vendor/xlsx.full.min.js'))
            .catch(() => { xlP = null; throw new Error('مقدرتش أحمّل مكتبة الإكسيل — اتأكد من النت وجرّب تاني'); });
        return xlP;
    }
    // ملف → [{name, rows:[[...]]}]
    async function readBook(file) {
        if (/\.(csv|txt|tsv)$/i.test(file.name)) {
            const t = await file.text(); const sep = t.split('\n')[0].includes('\t') ? '\t' : ',';
            return [{ name: file.name, rows: t.split(/\r?\n/).map(l => l.split(sep)) }];
        }
        await loadXlsx();
        const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
        return wb.SheetNames.map(n => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' }) }));
    }
    const hnorm = s => nkey(s).replace(/[()\[\]\/\\'"`«»؟?!*#]/g, '');
    // بيدوّر على صف العناوين: need = { key: [أسماء] } — لازم الأعمدة اللي في must تبقى موجودة
    function findHeader(rows, need, must) {
        const al = {}; Object.keys(need).forEach(k => need[k].forEach(a => { al[hnorm(a)] = k; }));
        for (let i = 0; i < Math.min(rows.length, 25); i++) {
            const map = {};
            (rows[i] || []).forEach((c, j) => { const k = al[hnorm(c)]; if (k && !(k in map)) map[k] = j; });
            if (must.every(k => k in map)) return { hdr: i, map };
        }
        return null;
    }
    // أي تاريخ مكتوب في نص (يوم/شهر/سنة أو سنة-شهر-يوم)
    function dateIn(text) {
        const s = toEn(text), p = n => String(n).padStart(2, '0');
        let m = /(20\d{2})[-_.\/](\d{1,2})[-_.\/](\d{1,2})/.exec(s);
        if (m) return `${m[1]}-${p(m[2])}-${p(m[3])}`;
        m = /(\d{1,2})[-_.\/ ](\d{1,2})[-_.\/ ](20\d{2})/.exec(s);
        if (m) { let d = +m[1], mo = +m[2]; if (mo > 12 && d <= 12) [d, mo] = [mo, d]; if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${m[3]}-${p(mo)}-${p(d)}`; }
        return '';
    }
    const cellDate = v => {
        if (v instanceof Date) { if (!isFinite(v)) return ''; const x = new Date(v.getTime() + 6 * 3600000), p = n => String(n).padStart(2, '0'); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; }   // +6 ساعات: إكسل ساعات بيدّي التاريخ قبل نص الليل بثواني
        if (typeof v === 'number' && v > 30000 && v < 80000) { const d = new Date(Math.round((v - 25569) * 86400000)); return d.toISOString().slice(0, 10); }
        return dateIn(v);
    };
    const idOf = v => { let s = toEn(v).trim().replace(/\s+/g, ''); if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, ''); return s; };

    /* ---------- تصدير ---------- */
    async function exportXL(name, sheets) {
        try {
            if (window.ApacheXL) return await window.ApacheXL.save(name, sheets);
            await loadXlsx();
            const wb = XLSX.utils.book_new();
            sheets.forEach(s => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), String(s.name).slice(0, 31)));
            XLSX.writeFile(wb, name.endsWith('.xlsx') ? name : name + '.xlsx');
        } catch (e) { toast(e.message || 'التصدير مكملش', 'error'); }
    }

    return { $, esc, toEn, n0, fmt, money, pct, nkey, hubKey, isLeft, today, showDate, fullDate, daysBetween, newId,
        boot, load, unitOf, unitByKey, managerOf, courier, allUnits, lastReportDate,
        get me() { return ME; }, get data() { return D; },
        toast, closeModals, openModal, confirmBox, bar, loadXlsx, readBook, findHeader, dateIn, cellDate, idOf, exportXL };
})();
function toggleSidebar() { document.getElementById('sidebar').classList.toggle('open'); document.getElementById('sidebarOverlay').classList.toggle('show'); }
async function logout(e) { if (e) e.preventDefault(); await AuthModule.logout(); window.location.href = './index.html'; }
function closeModals() { Ops.closeModals(); }
document.addEventListener('keydown', e => { if (e.key === 'Escape') Ops.closeModals(); });
