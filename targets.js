/* v33: حساب التارجت (ساعات + أوردرات) — مشترك بين صفحة التارجت وصفحة الأداء
   التارجت نفسه بيتحسب لوحده على السيرفر (autoTarget في index.ts)، والبونص بس اللي بيتكتب بإيد.
   الجهة بتحقق التارجت لما توصل للساعات والأوردرات الاتنين. */
(function (g) {
    const n0 = v => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
    const mn = (a, b) => a == null ? b : b == null ? a : Math.min(a, b);
    function calc(r, VIEW) {
        const a = r.ach || { hours: 0, days: 0, riders: 0, avgRiders: 0, avgDaily: 0, daily: {}, m: {} }, m = a.m || {};
        const dates = (VIEW && VIEW.dates) || [], days = dates.length, dim = (VIEW && VIEW.daysInMonth) || 30;
        const t1D = n0(r.t1Daily) || n0(r.t1Monthly) / dim, t1M = n0(r.t1Monthly) || n0(r.t1Daily) * dim;
        const t2D = n0(r.t2Daily) || n0(r.t2Monthly) / dim, t2M = n0(r.t2Monthly) || n0(r.t2Daily) * dim;
        const o1D = n0(r.o1Daily) || n0(r.o1Monthly) / dim, o1M = n0(r.o1Monthly) || n0(r.o1Daily) * dim;
        const o2D = n0(r.o2Daily) || n0(r.o2Monthly) / dim, o2M = n0(r.o2Monthly) || n0(r.o2Daily) * dim;
        const lastDay = days ? +String(dates[days - 1]).slice(8, 10) : 0;
        const hours = n0(a.hours), ord = n0(m.ordersDone);
        const pH1 = t1M > 0 ? hours / t1M : null, pO1 = o1M > 0 ? ord / o1M : null;
        const pH2 = t2M > 0 ? hours / t2M : null, pO2 = o2M > 0 ? ord / o2M : null;
        const pct1 = mn(pH1, pO1), pct2 = mn(pH2, pO2);
        const due = t1D * days, dueO = o1D * days;
        const pace = mn(due > 0 ? hours / due : null, dueO > 0 ? ord / dueO : null);
        const projected = days ? (hours / days) * dim : 0, projO = days ? (ord / days) * dim : 0;
        const daysLeft = Math.max(0, dim - lastDay);
        const rem1 = Math.max(0, t1M - hours), rem2 = Math.max(0, t2M - hours);
        const remO1 = Math.max(0, o1M - ord), remO2 = Math.max(0, o2M - ord);
        const per = x => daysLeft ? x / daysLeft : x;
        const need1 = per(rem1), need2 = per(rem2), needO1 = per(remO1), needO2 = per(remO2);
        const met1 = t1M > 0 && hours >= t1M && (!(o1M > 0) || ord >= o1M);
        const met2 = t2M > 0 && hours >= t2M && (!(o2M > 0) || ord >= o2M);
        const onWay = t1M > 0 && projected >= t1M && (!(o1M > 0) || projO >= o1M);
        let st = 'na', stL = 'مفيش تارجت', bonus = 0;
        if (met2) { st = 't2'; stL = 'حقق التارجت التاني'; bonus = n0(r.bonus2) || n0(r.bonus1); }
        else if (met1) { st = 't1'; stL = 'حقق التارجت الأول'; bonus = n0(r.bonus1); }
        else if (t1M > 0 && !days) { st = 'na'; stL = 'مفيش سحبة للشهر'; }
        else if (onWay) { st = 'ok'; stL = 'ماشي صح'; }
        else if (t1M > 0 && pace != null && pace >= 0.85) { st = 'near'; stL = 'قريب'; }
        else if (t1M > 0) { st = 'bad'; stL = 'متأخر'; }
        return { a, t1D, t1M, t2D, t2M, o1D, o1M, o2D, o2M, hours, ord, pH1, pO1, pH2, pO2, pct1, pct2, due, pace, projected, projO,
            daysLeft, rem1, rem2, remO1, remO2, need1, need2, needO1, needO2, st, stL, bonus, days, dim };
    }
    const f0 = v => Math.round(v).toLocaleString('en-US'), f1 = v => (Math.round(v * 10) / 10).toLocaleString('en-US');
    // سطر الأوردرات تحت سطر الساعات في الجداول
    const ordT = (d, m) => m > 0 ? `<small style="display:block;color:#60a5fa;font-weight:700" title="تارجت الأوردرات (يومي / شهري)">أوردر ${f1(d)} / ${f0(m)}</small>` : '';
    const ordA = c => c.o1M > 0 || c.ord > 0 ? `<small style="display:block;color:#60a5fa;font-weight:700" title="الأوردرات المكتملة">أوردر ${f0(c.ord)}${c.pO1 != null ? ' · ' + Math.round(c.pO1 * 100) + '%' : ''}</small>` : '';
    g.Tgt = { calc, n0, ordT, ordA };
})(window);
