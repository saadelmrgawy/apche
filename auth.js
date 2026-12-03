/**
 * Auth Module - Apache HR
 * المصادقة عبر storage.js (البيانات في فولدر data/ بجانب النظام)
 * لازم يتحمّل storage.js قبل هذا الملف.
 */
const AuthModule = (() => {
    const call = (method, url, data) => Store.request(method, url, data);

    async function login(username, password) {
        const out = await call('POST', '/api/login', { username, password });
        sessionStorage.setItem('apache_hr_session', JSON.stringify({ success: true, user: out.user }));
        return { success: true, user: out.user };
    }

    // استعادة كلمة المرور: اسم المستخدم + الرقم القومي + كلمة المرور الجديدة
    async function resetPassword(username, nationalId, newPassword) {
        const out = await call('POST', '/api/reset-password', { username, nationalId, newPassword });
        if (out && out.user) sessionStorage.setItem('apache_hr_session', JSON.stringify({ success: true, user: out.user }));
        return out;
    }

    async function logout() {
        try { if (window.ApacheChat) await window.ApacheChat.logout(); } catch (e) {}   // v29: وقف إشعارات الشات على الجهاز ده
        try { await call('POST', '/api/logout'); } catch (e) {}
        sessionStorage.removeItem('apache_hr_session');
    }

    // يرجع المستخدم الحالي أو null (استخدمها في بداية كل صفحة محمية)
    async function me() {
        try { return (await call('GET', '/api/me')).user; } catch (e) { return null; }
    }

    // الصفحة الرئيسية حسب الصلاحية: المشاهد (مشرف/مكتب/مقر/متابعة) بيروح لصفحة الأداء (تارجته والمحقق منه) بس
    const VIEWER_HOME = './supervisors.html';
    const VIEWER_PAGES = /(supervisors|settings|chat|bookings|custody|wallets)\.html$/;   // v34: الحجوزات والعهدة والمحافظ (مناديب جهته بس)
    // v37: الصلاحيات المخصصة — كل صفحة تابعة لقسم، والمدير بيحدد لكل قسم: مش مسموح / عرض / تعديل
    const PAGE_SEC = { 'dashboard.html': 'dashboard', 'couriers.html': 'couriers', 'shifts.html': 'shifts', 'supervisors.html': 'performance', 'month-targets.html': 'targets', 'bookings.html': 'bookings', 'custody.html': 'custody', 'wallets.html': 'wallets' };
    const SEC_ORDER = ['dashboard', 'custody', 'wallets', 'bookings', 'couriers', 'shifts', 'performance', 'targets'];
    const secPage = sec => Object.keys(PAGE_SEC).find(p => PAGE_SEC[p] === sec);
    const curPage = () => (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    const inRc = () => /\/recruit\//.test(location.pathname);
    const RC_ENT = ['supervisor', 'office', 'areaManager'];   // v38: دول بيشوفوا أداء التعيينات بتاعتهم في نظام الاستقطاب
    function homeFor(u) {
        if (u && u.role === 'recruit') return inRc() ? './home.html' : './recruit/home.html';
        if (u && u.role === 'viewer') return VIEWER_HOME;
        if (u && u.role === 'custom') { const s = SEC_ORDER.find(k => (u.perms || {})[k]); return s ? './' + secPage(s) : (inRc() ? '../systems.html' : './systems.html'); }   // v39: حساب الموارد البشرية بس => صفحة الأنظمة
        return './dashboard.html';
    }
    // القسم ده مسموح للمستخدم؟ 'v' عرض أو 'e' تعديل (المدير والمحرر كله مسموح)
    function can(u, sec, lvl) { if (!u) return false; if (u.role === 'admin' || u.role === 'user') return true; if (u.role !== 'custom') return false; const p = (u.perms || {})[sec]; return lvl === 'e' ? p === 'e' : p === 'v' || p === 'e'; }
    function applyCustom(u) {
        const html = document.documentElement, sec = PAGE_SEC[curPage()];
        html.classList.add('is-custom');
        const hide = () => {
            document.querySelectorAll('.sidebar a.nav-item[href]').forEach(a => { const pg = (a.getAttribute('href') || '').split('/').pop().toLowerCase(); const sc = PAGE_SEC[pg]; if (sc && !can(u, sc, 'v')) a.style.display = 'none'; });
            document.querySelectorAll('.sidebar .nav-label').forEach(l => { let n = l.nextElementSibling, vis = false; while (n && !n.classList.contains('nav-label')) { if (n.matches('a.nav-item') && n.style.display !== 'none') vis = true; n = n.nextElementSibling; } if (!vis) l.style.display = 'none'; });
            if (sec && !can(u, sec, 'e') && !document.getElementById('roBanner')) {
                const b = document.createElement('div'); b.id = 'roBanner';
                b.style.cssText = 'margin:10px 16px 0;padding:8px 12px;border-radius:10px;background:rgba(96,165,250,.12);border:1px solid rgba(96,165,250,.35);color:#bfdbfe;font-size:.78rem;font-weight:700';
                b.textContent = 'صلاحيتك في الصفحة دي عرض بس — أي تعديل هيترفض.';
                const main = document.querySelector('.main-content,main,.content'); if (main) main.insertBefore(b, main.firstChild);
            }
            html.classList.toggle('is-custom-ready', true);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hide); else hide();
        // الكتابة في صفحة عرض بس بتترفض هنا برسالة واضحة (والسيرفر بيرفضها برضه)
        if (sec && !can(u, sec, 'e') && window.Store && !Store._ro) {
            const orig = Store.request.bind(Store); Store._ro = true;
            Store.request = (m, url, data) => { if (String(m).toUpperCase() !== 'GET' && !/\/api\/(batch|account|logout|chat\/)/.test(url)) return Promise.reject(new Error('صلاحيتك في الصفحة دي عرض بس')); return orig(m, url, data); };
        }
    }
    function lastUser() { try { return (JSON.parse(sessionStorage.getItem('apache_hr_session')) || {}).user || null; } catch (e) { return null; } }

    // حماية الصفحات: لو مش مسجل دخول يحوله لصفحة الدخول، ولو مشاهد وفاتح صفحة مش مسموحة يحوله للتارجت بتاعه
    // (الحماية الحقيقية على السيرفر في Code.gs — ده بس عشان المشاهد ميشوفش صفحات فاضية)
    async function requireLogin() {
        const u = await me();
        if (!u) { window.location.href = './index.html'; return null; }
        sessionStorage.setItem('apache_hr_session', JSON.stringify({ success: true, user: u }));
        // v38: حساب الاستقطاب ميفتحش صفحات نظام المتابعة (غير الشات)
        if (u.role === 'recruit' && !inRc() && !/chat\.html$/.test(location.pathname)) { window.location.replace('./recruit/home.html'); return null; }
        if (u.role === 'viewer' && !VIEWER_PAGES.test(location.pathname)) { window.location.replace(VIEWER_HOME); return null; }
        if (u.role === 'viewer') document.documentElement.classList.add('is-viewer');
        if (u.role === 'custom') {
            const sec = PAGE_SEC[curPage()];
            if (sec && !can(u, sec, 'v')) { window.location.replace(homeFor(u)); return null; }
            applyCustom(u);
        }
        if (!inRc()) sysLink(u);
        return u;
    }
    // v39: لينك «تبديل النظام» (صفحة الترحيب) للي عنده أكتر من نظام: الموارد البشرية / إدارة مرشحين طلبات / إدارة تشغيل طلبات
    function sysLink(u) {
        if (!u || (u.systems || []).length < 2) return;
        const add = () => {
            const sb = document.querySelector('.sidebar'); if (!sb || sb.querySelector('.sys-link')) return;
            const a = document.createElement('a'); a.href = './systems.html?pick=1'; a.className = 'nav-item v-ok sys-link';
            a.innerHTML = '<i class="fas fa-table-cells-large"></i><span>تبديل النظام</span>';
            const out = [...sb.querySelectorAll('a.nav-item')].find(x => /logout|تسجيل الخروج/.test((x.getAttribute('onclick') || '') + x.textContent));
            if (out) out.parentNode.insertBefore(a, out); else (sb.querySelector('nav') || sb).appendChild(a);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
    }
    const roleLabel = r => r === 'admin' ? 'مدير النظام' : r === 'viewer' ? 'مشاهد' : r === 'custom' ? 'صلاحيات مخصصة' : r === 'recruit' ? 'الاستقطاب' : 'محرر';

    return { login, resetPassword, logout, me, requireLogin, call, homeFor, lastUser, roleLabel, can, PAGE_SEC };
})();
