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
    function homeFor(u) { return u && u.role === 'viewer' ? VIEWER_HOME : './dashboard.html'; }
    function lastUser() { try { return (JSON.parse(sessionStorage.getItem('apache_hr_session')) || {}).user || null; } catch (e) { return null; } }

    // حماية الصفحات: لو مش مسجل دخول يحوله لصفحة الدخول، ولو مشاهد وفاتح صفحة مش مسموحة يحوله للتارجت بتاعه
    // (الحماية الحقيقية على السيرفر في Code.gs — ده بس عشان المشاهد ميشوفش صفحات فاضية)
    async function requireLogin() {
        const u = await me();
        if (!u) { window.location.href = './index.html'; return null; }
        sessionStorage.setItem('apache_hr_session', JSON.stringify({ success: true, user: u }));
        if (u.role === 'viewer' && !VIEWER_PAGES.test(location.pathname)) { window.location.replace(VIEWER_HOME); return null; }
        if (u.role === 'viewer') document.documentElement.classList.add('is-viewer');
        return u;
    }
    const roleLabel = r => r === 'admin' ? 'مدير النظام' : r === 'viewer' ? 'مشاهد' : 'محرر';

    return { login, resetPassword, logout, me, requireLogin, call, homeFor, lastUser, roleLabel };
})();
