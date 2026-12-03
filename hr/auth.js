/**
 * hr/auth.js (v39) — الدخول في نظام الموارد البشرية = نفس دخول برنامج أباتشي (صفحة الدخول الرئيسية).
 * كل صفحة بتتأكد إن الحساب ليه صلاحية على القسم بتاعها (والسيرفر بيتأكد برضه في كل طلب).
 * لازم يتحمّل storage.js قبل هذا الملف.
 */
const AuthModule = (() => {
    const call = (method, url, data) => Store.request(method, url, data);
    // كل صفحة تابعة لقسم (hrEmp الموظفين، hrPay المرتبات، hrExp المصروفات، hrDoc التقارير والعقود، hrPol اللوائح)
    const PAGE_SEC = { 'employees.html': 'hrEmp', 'payroll.html': 'hrPay', 'payroll2.html': 'hrPay', 'expenses.html': 'hrExp', 'reports.html': 'hrDoc', 'policies.html': 'hrPol' };
    const ORDER = ['dashboard.html', 'employees.html', 'payroll.html', 'expenses.html', 'reports.html', 'policies.html'];
    const page = () => (location.pathname.split('/').pop() || 'dashboard.html').toLowerCase();
    const lvl = (b, sec) => { if (!b) return ''; const P = b.perms || {}; let p = P[sec] || ''; if (b.ws === 'b') { if (!P.hrB) return ''; if (P.hrB === 'v' && p === 'e') p = 'v'; } return p; };
    const canPage = (b, pg) => { if (pg === 'settings.html') return !!(b.perms || {}).admin; const s = PAGE_SEC[pg]; return s ? !!lvl(b, s) : ['hrEmp', 'hrPay', 'hrExp', 'hrDoc', 'hrPol'].some(k => lvl(b, k)); };

    async function login() { location.href = '../index.html'; return { success: false }; }
    async function resetPassword() { location.href = '../index.html'; return {}; }
    async function logout() {
        try { await call('POST', '/api/logout'); } catch (e) {}
        try { sessionStorage.removeItem('apache_hrws'); } catch (e) {}
    }
    async function me() { try { return (await call('GET', '/api/me')).user; } catch (e) { return null; } }

    let BOOTED = null;
    async function load() {
        if (BOOTED) return BOOTED;
        try { BOOTED = await Store.boot(); }
        catch (e) {
            if (e.message === Store.NOT_LOGGED) { location.replace('../index.html'); return null; }
            if (/صلاحية على نظام الموارد/.test(e.message)) { location.replace('../systems.html'); return null; }
            throw e;
        }
        return BOOTED;
    }
    async function requireLogin() {
        let b;
        try { b = await load(); } catch (e) { alert(e.message); return null; }
        if (!b) return null;
        const pg = page();
        if (!canPage(b, pg)) { const to = ORDER.find(p => canPage(b, p)); location.replace(to ? './' + to : '../systems.html'); return null; }
        return b.user;
    }

    /* ---------- القائمة الجانبية: نفس الشكل + تبديل النظام + الشات + النظام الثاني ---------- */
    function ui(b) {
        const sb = document.querySelector('aside.sidebar'); if (!sb || sb.dataset.hr) return;
        sb.dataset.hr = '1';
        const pg = page(), sec = PAGE_SEC[pg];
        sb.querySelectorAll('a[href]').forEach(a => {
            const h = (a.getAttribute('href') || '').split('/').pop().toLowerCase();
            if (h === 'performance.html') { a.remove(); return; }            // صفحة الأداء لسه مش موجودة
            if (/\.html$/.test(h) && h !== 'index.html' && !canPage(b, h)) a.style.display = 'none';
            if (h === 'payroll.html' && b.ws === 'b') a.setAttribute('href', './payroll2.html');
            a.querySelectorAll('img[src^="./assets/"]').forEach(i => { i.src = '../assets/' + i.getAttribute('src').slice(9); });
        });
        document.querySelectorAll('img[src^="./assets/"]').forEach(i => { i.src = '../assets/' + i.getAttribute('src').slice(9); });
        const ref = [...sb.querySelectorAll('a[href]')].find(a => /settings\.html$/.test(a.getAttribute('href'))) || sb.querySelector('a[href]');
        const cls = ref ? ref.className.replace(/\bactive\b/, '').trim() : 'nav-item';
        const out = [...sb.querySelectorAll('a[href]')].find(a => /index\.html$/.test(a.getAttribute('href')));
        const add = (href, ic, txt, onclick) => {
            const a = document.createElement('a'); a.href = href; a.className = cls; a.innerHTML = `<i class="fas ${ic}"></i><span>${txt}</span>`;
            if (onclick) a.addEventListener('click', onclick);
            if (out) out.parentNode.insertBefore(a, out); else sb.appendChild(a);
        };
        if (b.canB) add('#', b.ws === 'b' ? 'fa-building-shield' : 'fa-user-lock', b.ws === 'b' ? 'الرجوع للنظام الرسمي' : 'النظام الثاني (غير المؤمَّن)', e => {
            e.preventDefault(); Store.setWs(b.ws === 'b' ? 'a' : 'b');
            location.href = pg === 'payroll2.html' || pg === 'payroll.html' ? './payroll.html' : location.href;
        });
        add('../chat.html', 'fa-comments', 'الشات');
        if ((window.__systems || []).length !== 1) add('../systems.html', 'fa-table-cells-large', 'تبديل النظام');
        const small = sb.querySelector('small'); if (small && b.ws === 'b') small.textContent = 'HR · النظام الثاني';
        // صفحة عرض بس: تنبيه واضح (والسيرفر بيرفض أي تعديل)
        if (sec && lvl(b, sec) === 'v' && !document.getElementById('roBanner')) {
            const bn = document.createElement('div'); bn.id = 'roBanner';
            bn.style.cssText = 'margin:10px 16px 0;padding:8px 12px;border-radius:10px;background:rgba(96,165,250,.12);border:1px solid rgba(96,165,250,.35);color:#bfdbfe;font-size:.78rem;font-weight:700;font-family:inherit';
            bn.textContent = 'صلاحيتك في الصفحة دي عرض بس — أي تعديل هيترفض.';
            const main = document.querySelector('.main'); if (main) main.insertBefore(bn, main.firstChild);
        }
        // حقوق المطوّر
        const ft = document.querySelector('footer.footer');
        if (ft && !ft.querySelector('.dev-credit')) { const s = document.createElement('span'); s.className = 'dev-credit'; s.textContent = 'تطوير: Eng_Saad_Elmrjawi — +201001190450'; s.style.direction = 'rtl'; ft.appendChild(s); }
    }
    function boot() {
        load().then(b => {
            if (!b) return;
            try { window.__systems = (JSON.parse(sessionStorage.getItem('apache_hr_session')) || {}).user.systems; } catch (e) {}
            const go = () => ui(b);
            if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
            if (!canPage(b, page())) { const to = ORDER.find(p => canPage(b, p)); location.replace(to ? './' + to : '../systems.html'); }
        }).catch(() => {});
    }
    boot();
    return { login, resetPassword, logout, me, requireLogin, call };
})();
