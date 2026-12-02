/**
 * report.js — نافذة «إضافة سحبة» (تقرير أداء المناديب من برنامج طلبات). مشتركة بين «إدارة طلبات» و«سحبة طلبات» ولوحة التحكم.
 * لازم يتحمّل بعد db.js. الاستخدام: ReportUI.open({ onDone: info => ... })
 * طريقتين: رفع ملف (Excel / CSV) أو كوبي وبيست من الشيت.
 * التاريخ بيتعرف لوحده: من عمود التاريخ، أو من التاريخ المكتوب فوق الجدول، أو من اسم الملف. لو مش موجود خالص بس بيسأل عليه.
 */
const ReportUI = (() => {
    const fmt = n => Math.round(n).toLocaleString('en-US');
    const showDate = v => DB.showDate(v);
    let el = null, P = null, RAW = null, busy = false, onDone = null, mode = 'file', FNAME = '', DSRC = '';

    const CSS = `
#repModal .rep-seg{display:flex;gap:6px;background:rgba(0,0,0,.35);border:1px solid var(--apache-border,#333);border-radius:12px;padding:4px;margin:10px 0}
#repModal .rep-seg button{flex:1;padding:9px 8px;border-radius:9px;font-weight:800;font-size:.8rem;color:#aaa;cursor:pointer}
#repModal .rep-seg button.on{background:var(--apache-yellow,#FFC72C);color:#111}
#repModal .rep-date{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 10px;font-size:.8rem;font-weight:700}
#repModal .rep-date input{background:rgba(0,0,0,.6);border:1.5px solid var(--apache-border,#333);padding:8px 10px;border-radius:10px;color:#fff;font-family:inherit;color-scheme:dark}
#repModal .rep-date small{color:#888;font-weight:600}
#repModal textarea.rep-paste{width:100%;min-height:150px;resize:vertical;direction:ltr;text-align:left;font-family:'JetBrains Mono',monospace;font-size:.72rem;line-height:1.6;white-space:pre;background:rgba(0,0,0,.6);border:1.5px solid var(--apache-border,#333);padding:11px 13px;border-radius:12px;color:#ddd}
#repModal .rep-paste-box{display:none}#repModal.paste .rep-paste-box{display:block}#repModal.paste .rep-file-box{display:none}`;

    // تاريخ (أو فترة) مكتوب في نص: 2026-11-27 / 27-11-2026 / 27/11/2026 / 20261127
    function datesIn(text) {
        const s = String(text == null ? '' : text), out = [], p = n => String(n).padStart(2, '0');
        const ok = (y, m, d) => y >= 2020 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
        const push = (y, m, d) => { if (ok(+y, +m, +d)) out.push(`${y}-${p(m)}-${p(d)}`); };
        let m, re = /(20\d{2})[-_.\/ ](\d{1,2})[-_.\/ ](\d{1,2})(?!\d)/g;
        while ((m = re.exec(s))) push(m[1], m[2], m[3]);
        re = /(?<!\d)(\d{1,2})[-_.\/ ](\d{1,2})[-_.\/ ](20\d{2})/g;
        while ((m = re.exec(s))) { let d = +m[1], mo = +m[2]; if (mo > 12 && d <= 12) [d, mo] = [mo, d]; push(m[3], mo, d); }
        if (!out.length) { re = /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g; while ((m = re.exec(s))) push(m[1], m[2], m[3]); }
        return [...new Set(out)].sort();
    }
    // التاريخ من الخلايا اللي فوق صف العناوين، وبعدين من اسم الملف
    function guessDate(raw, fname) {
        const top = [], rows = raw.rows || [];
        // بس الصفوف اللي فوق صف العناوين (صفوف المناديب نفسها فيها تواريخ تانية زي نهاية العقد)
        let hi = rows.slice(0, 8).findIndex(r => (r || []).some(c => /^(rider_?id|riderid|id|الايدي|الايدى|الإيدي|كود المندوب)$/i.test(String(c == null ? '' : c).trim())));
        if (hi < 0) hi = 0;
        rows.slice(0, hi).forEach(r => (r || []).forEach(c => {
            if (c instanceof Date) top.push(DB_iso(c)); else if (typeof c !== 'number') top.push(...datesIn(c));
        }));
        const fromTop = [...new Set(top.filter(Boolean))].sort(), fromName = datesIn(fname);
        const pick = (l, src) => l.length ? { from: l[0], to: l[l.length - 1], src } : null;
        return pick(fromTop, 'الملف') || pick(fromName, 'اسم الملف');
    }
    const DB_iso = d => { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };


    function build() {
        const st = document.createElement('style'); st.textContent = CSS; document.head.append(st);
        el = document.createElement('div');
        el.className = 'modal'; el.id = 'repModal';
        el.innerHTML = `
  <div class="modal-box" style="max-width:740px">
    <h4><i class="fas fa-file-arrow-up"></i> إضافة سحبة طلبات (تقرير أداء المناديب)</h4>
    <div class="hint-box">
      السحبة زي ما بتنزل من برنامج طلبات (<b>Rider Performance</b>) أو تاب «التقرير». النظام بيتعرّف على العناوين بالإنجليزي أو بالعربي
      (<code>rider_id</code> · <code>Planned Hours</code> · <code>Actual Working Hours</code> ...).<br>
      <b>التاريخ بيتعرف لوحده</b> من الملف أو من اسمه (زي <code>Rider Performance 2026-11-27.xlsx</code>).<br>
      السحبة فيها <b>الإيدي بس</b>: لو الإيدي متسجل في «إدارة طلبات» بيظهر باسمه، ولو مش متسجل بيروح لقايمة التنبيهات في «إدارة طلبات» عشان تدخل بياناته.<br>
      لو رفعت يوم اترفع قبل كده، بياناته <b>بتتبدّل</b> بالجديدة (مفيش تكرار).
    </div>
    <div class="rep-seg"><button type="button" data-m="file" class="on"><i class="fas fa-file-excel"></i> رفع ملف</button><button type="button" data-m="paste"><i class="fas fa-paste"></i> كوبي وبيست</button></div>
    <div class="rep-date" id="repDateBox" style="display:none"><i class="fas fa-calendar-day" style="color:var(--apache-yellow)"></i> مش لاقي تاريخ في الملف ولا في اسمه — السحبة دي بتاعة يوم كام؟
      <input type="date" id="repDate"></div>
    <div class="rep-file-box">
      <label class="file-btn"><i class="fas fa-file-excel"></i> <span id="repPick">اختيار ملف السحبة (xlsx / xls / csv)</span>
        <input type="file" id="repFile" accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt" style="display:none"></label>
    </div>
    <div class="rep-paste-box">
      <textarea class="rep-paste" id="repText" spellcheck="false" placeholder="افتح السحبة في Excel، حدّد كل الجدول مع صف العناوين (Ctrl+A ثم Ctrl+C) والصقه هنا (Ctrl+V)"></textarea>
    </div>
    <div class="prev" id="repPrev">
      <div class="prev-grid">
        <div><b id="rDays" style="color:var(--apache-yellow)">0</b><span>يوم</span></div>
        <div><b id="rRows" style="color:var(--green)">0</b><span>مندوب اشتغل (صف)</span></div>
        <div><b id="rNew" style="color:var(--apache-red-light)">0</b><span>إيدي مش في إدارة طلبات</span></div>
      </div>
      <div class="prev-note" id="rNote"></div>
    </div>
    <div class="prev-note" id="repProg" style="color:var(--apache-yellow);font-weight:800"></div>
    <div class="err-line" id="repErr"></div>
    <div class="modal-actions">
      <button class="btn btn-primary" id="repGo" disabled><i class="fas fa-cloud-arrow-up"></i> حفظ السحبة</button>
      <button class="btn btn-ghost" id="repCancel">إلغاء</button>
    </div>
  </div>`;
        document.body.append(el);
        el.addEventListener('click', e => { if (e.target === el && !busy) close(); });
        $('repCancel').onclick = () => { if (!busy) close(); };
        $('repFile').addEventListener('change', e => pick(e.target.files[0]));
        $('repGo').onclick = go;
        $('repDate').addEventListener('change', () => { if (RAW) analyze(); });
        let t; $('repText').addEventListener('input', () => { clearTimeout(t); t = setTimeout(pasted, 300); });
        el.querySelectorAll('.rep-seg button').forEach(b => b.onclick = () => setMode(b.dataset.m));
    }
    const $ = id => el.querySelector('#' + id);
    function close() { el.classList.remove('show'); }
    function prog(t) { $('repProg').textContent = t || ''; }
    function reset() { P = null; RAW = null; $('repGo').disabled = true; $('repErr').textContent = ''; $('repPrev').classList.remove('show'); prog(''); }
    function setMode(m) {
        if (busy) return;
        mode = m; el.classList.toggle('paste', m === 'paste');
        el.querySelectorAll('.rep-seg button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
        reset();
        if (m === 'paste' && $('repText').value.trim()) pasted();
    }

    async function pick(f) {
        if (!f) return;
        reset(); $('repPick').textContent = f.name; FNAME = f.name;
        busy = true; prog('جاري قراءة الملف... (الملفات الكبيرة ممكن تاخد دقيقة)');
        try { RAW = await DB.readReportTable(f, prog); await analyze(); }
        catch (e) { $('repErr').textContent = e.message; prog(''); }
        busy = false;
    }
    async function pasted() {
        const txt = $('repText').value;
        reset();
        if (!txt.trim()) return;
        FNAME = '';
        RAW = { sheet: '', rows: DB.parseDelimited(txt) };
        await analyze();
    }

    async function analyze() {
        P = null; $('repGo').disabled = true; $('repErr').textContent = ''; $('repPrev').classList.remove('show');
        try {
            prog('جاري تحليل الصفوف...');
            let r = DB.parseReport(RAW.rows, {});
            DSRC = '';
            if (r.needDate) {      // مفيش عمود تاريخ: ندوّر عليه في الملف أو اسمه
                const g = guessDate(RAW, FNAME);
                if (g && g.from !== g.to) throw new Error(`الملف ده مجمّع لأكتر من يوم (من ${showDate(g.from)} لـ ${showDate(g.to)}) ومفيهوش عمود تاريخ لكل صف — نزّل السحبة يوم بيوم من طلبات.`);
                if (!g && !$('repDate').value) {   // مفيش تاريخ خالص: نقترح اليوم اللي بعد آخر سحبة (أو امبارح) والمستخدم يأكد بس
                    const ix = await DB.reportIndex().catch(() => ({ dates: [] })), ds = (ix.dates || []).map(x => x.date).sort();
                    const base = ds.length ? new Date(ds[ds.length - 1] + 'T12:00:00Z').getTime() + 86400000 : Date.now() - 86400000;
                    const nd = new Date(Math.min(base, Date.now())), p2 = n => String(n).padStart(2, '0');
                    $('repDate').value = `${nd.getUTCFullYear()}-${p2(nd.getUTCMonth() + 1)}-${p2(nd.getUTCDate())}`;
                    DSRC = 'اقتراح: اليوم اللي بعد آخر سحبة — غيّره من فوق لو مش مظبوط';
                }
                const d = g ? g.from : $('repDate').value;
                $('repDateBox').style.display = g ? 'none' : '';
                if (!d) { prog(''); $('repErr').textContent = 'مش لاقي تاريخ السحبة في الملف — اختاره من فوق.'; return; }
                DSRC = g ? g.src : (DSRC || 'اللي اخترته');
                r = DB.parseReport(RAW.rows, { date: d });
            } else $('repDateBox').style.display = 'none';
            if (r.error) throw new Error(r.error);
            if (!r.rows.length) throw new Error('مفيش صفوف فيها نشاط (كل المناديب في السحبة دي ساعاتهم صفر).');
            const [cs, idx] = await Promise.all([DB.getList('couriers'), DB.reportIndex().catch(() => ({ dates: [] }))]);
            const have = new Set(cs.map(c => String(c.id).trim()));
            const unreg = [...r.people.keys()].filter(id => !have.has(id));
            const old = new Set((idx.dates || []).map(d => d.date));
            const rep = r.dates.filter(d => old.has(d));
            $('rDays').textContent = fmt(r.dates.length); $('rRows').textContent = fmt(r.rows.length); $('rNew').textContent = fmt(unreg.length);
            const notes = [];
            notes.push(r.dates.length === 1 ? `يوم ${showDate(r.dates[0])}${r.noDate ? (/^اقتراح/.test(DSRC) ? ` (${DSRC})` : ` (التاريخ من ${DSRC})`) : ''} — ${fmt(r.couriers)} مندوب.`
                : `الفترة: من ${showDate(r.dates[0])} إلى ${showDate(r.dates[r.dates.length - 1])} — ${fmt(r.couriers)} مندوب مختلف.`);
            if (RAW.sheet) notes.push(`التاب المستخدم: «${RAW.sheet}».`);
            if (rep.length) notes.push(`⚠ ${fmt(rep.length)} يوم موجود قبل كده وهيتبدّل بالجديد${rep.length <= 6 ? ' (' + rep.map(showDate).join('، ') + ')' : ''}.`);
            if (r.stats.dup) notes.push(`${fmt(r.stats.dup)} صف مكرر لنفس المندوب في نفس اليوم (اتاخد آخر صف).`);
            if (r.stats.bad) notes.push(`${fmt(r.stats.bad)} صف التاريخ أو الإيدي فيه غلط واتجاهل.`);
            if (r.stats.empty) notes.push(`${fmt(r.stats.empty)} مندوب مالهوش شغل في اليوم ده (صفر) واتجاهل.`);
            if (unreg.length) notes.push(`⚠ ${fmt(unreg.length)} إيدي مش موجود في «إدارة طلبات» — هيظهروا في قايمة التنبيهات هناك عشان تدخل بياناتهم.`);
            if (r.rows.length > 20000) notes.push('السحبة كبيرة: الحفظ هيتم على دفعات وممكن ياخد كام دقيقة — سيب الصفحة مفتوحة لحد ما يخلص.');
            $('rNote').textContent = notes.join(' ');
            $('repPrev').classList.add('show');
            P = r; $('repGo').disabled = false; prog('');
        } catch (e) { $('repErr').textContent = e.message; prog(''); }
    }

    async function go() {
        if (!P || busy) return;
        busy = true; $('repGo').disabled = true; $('repErr').textContent = '';
        try {
            const fin = await DB.uploadReport(P, prog);
            const info = fin.info || {};
            prog('');
            close();
            if (onDone) onDone({ days: P.dates.length, rows: P.rows.length, from: P.dates[0], to: P.dates[P.dates.length - 1], info, auto: fin.auto });
        } catch (e) { $('repErr').textContent = 'حصلت مشكلة أثناء الحفظ: ' + e.message + ' — ارفعها تاني (الأيام بتتبدّل فمفيش تكرار).'; $('repGo').disabled = false; prog(''); }
        busy = false;
    }

    function open(opts) {
        if (!el) build();
        onDone = opts && opts.onDone;
        $('repFile').value = ''; $('repText').value = ''; $('repPick').textContent = 'اختيار ملف السحبة (xlsx / xls / csv)';
        $('repDate').value = ''; $('repDateBox').style.display = 'none'; FNAME = '';
        setMode('file');
        el.classList.add('show');
    }
    return { open };
})();
