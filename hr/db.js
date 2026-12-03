/**
 * hr/db.js (v39) — نفس DB القديم لصفحات الموارد البشرية (DB.get / DB.set)، بس على Supabase.
 * الصور: أي صورة بتتحفظ (data:image...) بتترفع لوحدها كملف في Supabase Storage، وفي البيانات بيتكتب مسارها بس (uploads/الاسم).
 *        ولما الصفحة تقرا البيانات، المسار بيتبدل برابط مؤقت للصورة — فالصفحات بتعرض الصور زي ما هي من غير أي تعديل.
 * لازم يتحمّل storage.js قبل هذا الملف.
 */
const DB = (() => {
    const UP_RE = /^uploads\/([\w.-]{1,150})$/;
    // رابط مؤقت من Supabase => يرجع المسار الأصلي uploads/الاسم
    const SIGNED_RE = /\/storage\/v1\/object\/sign\/apache-hr\/[ab]\/([\w.-]{1,150})\?token=/;
    const isDataImg = v => typeof v === "string" && v.length > 64 && /^data:image\//.test(v);

    function guard(e) {
        if (e && e.message === Store.NOT_LOGGED) { window.location.href = '../index.html'; return true; }
        return false;
    }
    function collect(v, out) {
        if (typeof v === 'string') { const m = UP_RE.exec(v); if (m) out.add(m[1]); }
        else if (Array.isArray(v)) v.forEach(x => collect(x, out));
        else if (v && typeof v === 'object') Object.keys(v).forEach(k => collect(v[k], out));
    }
    function swap(v, fn) {
        if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { if (typeof v[i] === 'string') v[i] = fn(v[i]); else swap(v[i], fn); } }
        else if (v && typeof v === 'object') Object.keys(v).forEach(k => { if (typeof v[k] === 'string') v[k] = fn(v[k]); else swap(v[k], fn); });
        return v;
    }
    async function withUrls(value) {
        if (!value || typeof value !== 'object') return value;
        const refs = new Set(); collect(value, refs);
        if (!refs.size) return value;
        let urls = {}; try { urls = await Store.getFileUrls([...refs]); } catch (e) {}
        return swap(value, s => { const m = UP_RE.exec(s); return m && urls[m[1]] ? urls[m[1]] : s; });
    }
    async function get(collection, fallback = null) {
        try {
            const { value } = await Store.request('GET', '/api/data/' + encodeURIComponent(collection));
            return value === null || value === undefined ? fallback : await withUrls(value);
        } catch (e) {
            if (guard(e)) return fallback;
            throw e;
        }
    }
    async function set(collection, value) {
        try {
            // 1) الصور الجديدة => ملفات  2) الروابط المؤقتة => المسار الأصلي
            const imgs = [];
            const scan = v => {
                if (typeof v === 'string') { if (isDataImg(v) && !DataImg.done.has(v)) imgs.push(v); }
                else if (Array.isArray(v)) v.forEach(scan);
                else if (v && typeof v === 'object') Object.keys(v).forEach(k => scan(v[k]));
            };
            scan(value);
            for (const d of [...new Set(imgs)]) await DataImg.upload(d, collection);
            const clean = value === undefined ? null : JSON.parse(JSON.stringify(value, (k, v) => {
                if (typeof v !== 'string') return v;
                if (DataImg.done.has(v)) return DataImg.done.get(v);
                const m = SIGNED_RE.exec(v); if (m) return 'uploads/' + m[1];
                return v;
            }));
            await Store.request('PUT', '/api/data/' + encodeURIComponent(collection), { value: clean });
        } catch (e) {
            if (!guard(e)) throw e;
        }
    }

    /* ---------- نفس دوال الصور القديمة (للتوافق) ---------- */
    const refName = r => String(r).replace(/^uploads\//, '');
    function imgSrc(ref) {
        if (!ref) return '';
        if (/^(data:|https?:)/.test(ref)) return ref;
        return Store.upUrl(refName(ref));
    }
    async function preload(refs) { const n = (refs || []).filter(r => r && UP_RE.test(r)).map(refName); if (n.length) await Store.getFileUrls(n); }
    async function saveImage(src, label) {
        const data = typeof src === 'string' ? src : await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(src); });
        return DataImg.upload(data, label);
    }
    async function deleteImage(ref) { if (ref && UP_RE.test(ref)) await Store.delFile(refName(ref)); }
    async function migrateImages(list) {
        let changed = false;
        for (const e of list) for (const k of ['photo', 'idFront', 'idBack']) if (isDataImg(e[k])) { e[k] = await DataImg.upload(e[k], (e.id || 'emp') + '_' + k); changed = true; }
        return changed;
    }
    return { get, set, imgSrc, preload, saveImage, deleteImage, migrateImages };
})();
