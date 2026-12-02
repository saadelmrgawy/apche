/* v14: هيكلة طلبات — مصدر واحد للحقيقة
   محافظة ← مقرات (لكل مقر مدير مقر) ← زونات (زون واحد أو أكتر في المقر)
   في كل زون: مكاتب 4PL (لكل مكتب مدير مكتب) ومشرفين — المكتب أو المشرف ممكن يمسك كذا زون
   المندوب تحت مشرف واحد أو مكتب واحد، وفي زون واحد
   فريق المتابعة (في الشركة) كل موظف بيتابع كذا زون بكل اللي فيها — نهاري وليلي (الزون ليه موظف واحد لكل وردية)
   المقر والمحافظة ومدير المقر والمتابعة بتاعة المندوب بتتحسب لوحدها من الزون — مش بتتكتب بإيد. */
(function (g) {
    const GOVS = ['القاهرة', 'الجيزة', 'الإسكندرية', 'القليوبية', 'الشرقية', 'الدقهلية', 'الغربية', 'المنوفية', 'البحيرة', 'كفر الشيخ',
        'دمياط', 'بورسعيد', 'الإسماعيلية', 'السويس', 'الفيوم', 'بني سويف', 'المنيا', 'أسيوط', 'سوهاج', 'قنا', 'الأقصر', 'أسوان',
        'البحر الأحمر', 'الوادي الجديد', 'مطروح', 'شمال سيناء', 'جنوب سيناء'];
    const DEFAULT_GOVS = ['القاهرة', 'الإسكندرية', 'الجيزة'];
    const clean = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    // نفس مفتاح المطابقة اللي على السيرفر (nkey): من غير مسافات/همزات/تاء مربوطة/ى
    const key = v => clean(v).toLowerCase().replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x0660).replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
        .replace(/[ً-ْـ]/g, '').replace(/[\s:：_\-.,،()]+/g, '');
    const SHIFTS = ['نهاري', 'ليلي'];
    const shiftOf = u => (u && clean(u.shift) === 'ليلي') ? 'ليلي' : 'نهاري';
    const list = v => (Array.isArray(v) ? v : String(v == null ? '' : v).split(/[|،,\n]/)).map(clean).filter(Boolean);

    function build(orgs) {
        const S = { govs: new Map(), hubs: new Map(), zones: new Map(), sups: new Map(), offices: new Map(), fus: new Map(), zoneFu: new Map(), errors: [] };
        (orgs || []).forEach(u => {
            if (!u || !u.type || !clean(u.name)) return;
            const k = key(u.name);
            if (u.type === 'governorate') S.govs.set(k, u);
            else if (u.type === 'hub') S.hubs.set(k, u);
            else if (u.type === 'zone') S.zones.set(k, u);
            else if (u.type === 'supervisor') S.sups.set(k, u);
            else if (u.type === 'office') S.offices.set(k, u);
            else if (u.type === 'followup') S.fus.set(k, u);
        });
        // v17: الزون ممكن يبقى ليه موظف متابعة نهاري وموظف ليلي (واحد لكل وردية)
        S.fus.forEach(u => list(u.zones).forEach(z => { const zk = key(z); const a = S.zoneFu.get(zk) || []; a.push({ name: u.name, shift: shiftOf(u) }); S.zoneFu.set(zk, a); }));
        S.zoneFu.forEach(a => a.sort((x, y) => (x.shift === 'ليلي') - (y.shift === 'ليلي')));
        S.has = S.zones.size > 0;
        return S;
    }
    // الزون -> المقر -> المحافظة + مدير المقر + المتابعة
    function zoneInfo(S, zone) {
        const z = S.zones.get(key(zone)); if (!z) return null;
        const h = S.hubs.get(key(z.hub)) || {};
        const fu = S.zoneFu.get(key(z.name)) || [];
        // المتابعة اللي بتتكتب على المندوب = موظف النهاري (ولو مفيش، الليلي)؛ وكل الموظفين في followUps
        return { zone: z.name, hub: h.name || clean(z.hub), governorate: clean(h.governorate), areaManager: clean(h.manager), followUp: fu.length ? fu[0].name : '' };
    }
    const fuNames = (S, zone) => (S.zoneFu.get(key(zone)) || []).map(f => f.name + (f.shift === 'ليلي' ? ' (ليلي)' : ''));
    const covers = (u, zone) => !!u && list(u.zones).some(z => key(z) === key(zone));
    // بيكمّل بيانات المندوب من الهيكلة ويرجّع الأخطاء (لو فيه)
    function courier(S, c) {
        const out = { ...c }, errs = [];
        if (!S.has) return { rec: out, errs: ['لسه مفيش زونات متسجلة — سجّل الهيكلة الأول (المقرات ثم الزونات ثم المشرفين والمكاتب)'] };
        const zi = clean(c.zone) ? zoneInfo(S, c.zone) : null;
        if (!clean(c.zone)) errs.push('الزون فاضي');
        else if (!zi) errs.push(`الزون «${clean(c.zone)}» مش متسجل`);
        const sup = clean(c.supervisor), off = clean(c.office);
        if (sup && off) errs.push('المندوب لازم يبقى تحت مشرف أو مكتب — مش الاتنين');
        if (!sup && !off) errs.push('اختار المشرف أو المكتب');
        if (sup) { const u = S.sups.get(key(sup)); if (!u) errs.push(`المشرف «${sup}» مش متسجل`); else { out.supervisor = u.name; if (zi && !covers(u, zi.zone)) errs.push(`المشرف «${u.name}» مش ماسك زون «${zi.zone}»`); } }
        if (off) { const u = S.offices.get(key(off)); if (!u) errs.push(`المكتب «${off}» مش متسجل`); else { out.office = u.name; if (zi && !covers(u, zi.zone)) errs.push(`المكتب «${u.name}» مش ماسك زون «${zi.zone}»`); } }
        if (zi) Object.assign(out, zi);
        return { rec: out, errs };
    }
    // التحقق من أي جهة قبل الحفظ
    function checkOrg(S, t, rec, editingName) {
        const nm = clean(rec.name), self = k => editingName != null && key(editingName) === k;
        if (!nm) return 'الاسم مطلوب';
        if (t === 'governorate' && !GOVS.some(x => key(x) === key(nm))) return 'اختار المحافظة من القايمة';
        if (t === 'hub') { if (!clean(rec.governorate)) return 'اختار المحافظة'; if (!S.govs.has(key(rec.governorate))) return `محافظة «${clean(rec.governorate)}» مش مفعّلة — فعّلها من تاب المحافظات الأول`; if (!clean(rec.manager)) return 'اكتب اسم مدير المقر'; }
        if (t === 'zone') { if (!clean(rec.hub)) return 'اختار المقر'; if (!S.hubs.has(key(rec.hub))) return `المقر «${clean(rec.hub)}» مش متسجل`; }
        if (t === 'office' && !clean(rec.manager)) return 'اكتب اسم مدير المكتب';
        if (t === 'supervisor' || t === 'office' || t === 'followup') {
            const zs = list(rec.zones);
            if (!zs.length) return 'اختار زون واحد على الأقل';
            const bad = zs.filter(z => !S.zones.has(key(z))); if (bad.length) return 'زونات مش متسجلة: ' + bad.join('، ');
            if (t === 'followup') {   // موظف واحد لكل زون في نفس الوردية (النهاري والليلي ممكن يمسكوا نفس الزون)
                const sh = shiftOf(rec), other = z => (S.zoneFu.get(key(z)) || []).find(f => f.shift === sh && !self(key(f.name)));
                const taken = zs.filter(other);
                if (taken.length) return `الزونات دي ليها موظف متابعة ${sh} تاني: ` + taken.map(z => `${z} (${other(z).name})`).join('، ') + ' — لو ده موظف الوردية التانية غيّر «الوردية»';
            }
        }
        return '';
    }
    g.Struct = { SHIFTS, shiftOf, fuNames, GOVS, DEFAULT_GOVS, key, list, build, zoneInfo, courier, checkOrg, covers };
})(window);
