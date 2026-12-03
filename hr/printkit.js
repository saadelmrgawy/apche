/**
 * printkit.js - محرك الطباعة المشترك (A4 · هيدر رسمي · فوتر توقيعات في كل صفحة · ترقيم صفحات)
 *
 * الاستخدام في أي صفحة:
 *   <script src="printkit.js"></script>
 *   PrintKit.config({ by: () => 'اسم المستخدم', doc() { return { title, sub, ref, orient, meta:[[label,value]], kpis:[[label,value]] }; } });
 * وبعدها أي طباعة (زرار أو Ctrl+P) بتطلع بالتنسيق الرسمي تلقائيًا.
 */
const PrintKit = (() => {
    const cfg = {
        company: 'أباتشي',
        companyEn: 'APACHE',
        dept: 'إدارة الموارد البشرية',
        logo: '../assets/apache.png',
        // التوقيعات: بتتكرر أسفل كل صفحة (الأول على اليمين)
        signers: [
            { title: 'رئيس مجلس الإدارة', name: 'مستر محمود محمد نصار' },
            { title: 'مدير الموارد البشرية', name: 'مستر سعد شكري المرجاوي' },
            { title: 'مدير الحسابات', name: 'أستاذ أحمد كمال خليفة' }
        ],
        by: () => '',
        doc: () => ({ title: document.title || '', orient: 'landscape' })
    };
    const GOLD = '#FFC72C', INK = '#161616';
    const pad = n => String(n).padStart(2, '0');
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const css = s => String(s == null ? '' : s).replace(/[\\"\n\r]/g, ' ');
    const nowStr = () => { const d = new Date(); return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
    function config(o) { Object.assign(cfg, o || {}); }

    /* ---------- التنسيق (على الشاشة مخفي، وقت الطباعة ظاهر) ---------- */
    const BASE = `
.pk-doc{display:none}
@media print{
  *{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  html,body{background:#fff!important;color:${INK}!important}
  body{min-height:0;overflow:visible;font-size:9pt}
  .sidebar,.top,.tabs,.btn,.noprint,.ptitle,.banner,#toast,#waBox,.dp-btn,.txdd{display:none!important}
  .main{margin:0!important;min-height:0}
  .wrap{padding:0!important;max-width:none!important}
  .panel{display:none!important}.panel.on{display:block!important}
  .pk-doc{display:block}

  /* ===== الهيدر الرسمي (أول صفحة) ===== */
  .pk-head{margin:0 0 5mm;color:${INK}}
  .pk-bar{height:3.2mm;background:${GOLD};border-bottom:1.4pt solid ${INK}}
  .pk-top{display:flex;align-items:center;gap:8mm;padding:3.2mm 0 3mm;border-bottom:1.2pt solid ${INK}}
  .pk-brand{display:flex;align-items:center;gap:3.4mm;min-width:66mm}
  .pk-brand img{width:17mm;height:17mm;object-fit:contain}
  .pk-mono{display:flex;align-items:center;justify-content:center;width:17mm;height:17mm;background:${INK};color:${GOLD};font-weight:900;font-size:20pt}
  .pk-brand b{display:block;font-size:16pt;font-weight:900;line-height:1.15}
  .pk-brand span{display:block;font-size:7.6pt;color:#444;letter-spacing:.4pt;margin-top:.6mm}
  .pk-title{flex:1;text-align:center}
  .pk-title h1{margin:0;font-size:16.5pt;font-weight:900;line-height:1.25}
  .pk-title p{margin:1mm 0 0;font-size:9pt;color:#444;font-weight:700}
  .pk-ref{min-width:56mm;font-size:7.8pt;line-height:1.75;border:.7pt solid #777;padding:1.6mm 2.6mm}
  .pk-ref div{display:flex;justify-content:space-between;gap:3mm}
  .pk-ref span{color:#555}.pk-ref b{font-weight:800}
  .pk-meta{display:grid;grid-template-columns:repeat(4,1fr);margin-top:3mm;border:.8pt solid #777;background:#fafafa}
  .pk-meta>div{padding:1.5mm 2.6mm;border-left:.5pt solid #c4c4c4;border-top:.5pt solid #c4c4c4;font-size:8.6pt;min-width:0}
  .pk-meta>div:nth-child(-n+4){border-top:0}
  .pk-meta>div:nth-child(4n){border-left:0}
  .pk-meta span{display:block;font-size:7pt;color:#555;font-weight:700}
  .pk-meta b{display:block;font-weight:800;overflow-wrap:anywhere}
  .pk-kpis{display:grid;grid-template-columns:repeat(var(--n),1fr);margin-top:3mm;border:.9pt solid ${INK};border-bottom:2.4pt solid ${GOLD}}
  .pk-kpis>div{padding:2mm 2.4mm;text-align:center;border-left:.5pt solid #bbb;min-width:0}
  .pk-kpis>div:last-child{border-left:0;background:${INK};color:#fff}
  .pk-kpis span{display:block;font-size:7pt;color:#555;font-weight:700}
  .pk-kpis>div:last-child span{color:${GOLD}}
  .pk-kpis b{display:block;font-size:12.5pt;font-weight:900;margin-top:.6mm;white-space:nowrap}

  /* ===== الجداول ===== */
  .sc{overflow:visible!important;border:0!important;border-radius:0!important}
  table{width:100%!important;border-collapse:collapse;table-layout:auto;font-size:8pt;color:${INK}}
  thead{display:table-header-group}
  tfoot{display:table-row-group}
  tr{break-inside:avoid;page-break-inside:avoid}
  th{position:static!important;white-space:normal!important;background:${INK}!important;color:#fff!important;font-size:7.6pt;font-weight:800;text-align:center;padding:1.8mm 1.2mm;border:.6pt solid #000;border-bottom:1.6pt solid ${GOLD};line-height:1.35;vertical-align:middle}
  td{background:#fff!important;color:${INK}!important;padding:1.15mm 1.4mm;border:.5pt solid #adadad;vertical-align:middle;line-height:1.4}
  tbody tr:nth-child(even) td{background:#f4f4f4!important}
  tbody td:first-child{font-weight:700}
  td.num{white-space:nowrap;text-align:center;font-variant-numeric:tabular-nums}
  td small{font-size:7pt;color:#444}
  tfoot td,tr.tot td{background:#FFE6A0!important;font-weight:900;border-top:1.6pt solid ${INK};border-bottom:1.6pt solid ${INK}}
  tr.sub td{background:#ececec!important;font-weight:800}
  .neg,.pos,.warn,.mut,.link{color:${INK}!important}
  .tag{border:.5pt solid #777!important;color:${INK}!important;border-radius:2mm;padding:0 1.4mm;font-size:6.6pt;background:#fff}
  .card{background:#fff!important;border:.7pt solid #8a8a8a!important;border-radius:0!important;padding:3mm!important;margin:0 0 4mm!important;break-inside:avoid;box-shadow:none!important}
  .card h3{background:${INK};color:#fff;font-size:9.4pt;margin:-3mm -3mm 3mm;padding:1.6mm 3mm;border-bottom:1.6pt solid ${GOLD}}
  .kpis{display:grid!important;grid-template-columns:repeat(4,1fr)!important;gap:2.4mm;margin:0 0 4mm!important}
  .kpi{background:#fff!important;border:.7pt solid #777!important;border-top:2pt solid ${GOLD}!important;border-radius:0!important;padding:2mm 2.6mm!important;break-inside:avoid}
  .kpi span{font-size:7.4pt;color:#444!important}.kpi b{font-size:11pt;margin-top:.6mm}
  h3{break-after:avoid}
  input,select,textarea{border:0!important;background:none!important;appearance:none;-webkit-appearance:none;color:${INK}!important;font:inherit;padding:0!important}
}`;
    function ensureBase() {
        if (document.getElementById('pk-base')) return;
        const st = document.createElement('style');
        st.id = 'pk-base';
        st.textContent = BASE;
        document.head.appendChild(st);
    }

    /* ---------- @page: الورقة + هيدر متكرر + فوتر توقيعات في كل صفحة ---------- */
    function pageCss(d) {
        const land = d.orient !== 'portrait';
        const pw = land ? 277 : 190;                       // عرض مساحة الطباعة بالمم
        const w3 = (pw / 3).toFixed(2) + 'mm';
        const f = 'font-family:Cairo,Tahoma,Arial,sans-serif;';
        const run = css(cfg.company + ' — ' + cfg.dept);
        const ttl = css(d.title);
        const sig = (s, mid) =>
            `content:"${css(s.title)}\\A ${css(s.name)}\\A \\A التوقيع: ..............................";white-space:pre;text-align:center;${f}font-size:8.4pt;font-weight:800;line-height:1.75;` +
            `border-top:1.2pt solid ${INK};padding:2.4mm 2mm 0;vertical-align:top;color:${INK};` + (mid ? 'border-left:.5pt solid #aaa;border-right:.5pt solid #aaa;' : '');
        const S = cfg.signers || [];
        const sigCss = S.length === 3
            ? `@bottom-right{${sig(S[0])}}@bottom-center{width:${w3};${sig(S[1], true)}}@bottom-left{${sig(S[2])}}`
            : '';
        const hd = `${f}font-size:7.8pt;color:#333;border-bottom:.7pt solid #888;padding-bottom:1.6mm;vertical-align:bottom;`;
        return `@page{size:${land ? 'A4 landscape' : 'A4 portrait'};margin:22mm 10mm ${S.length ? 37 : 14}mm;
  @top-right{content:"${run}";${hd}font-weight:800}
  @top-center{content:"صفحة " counter(page) " من " counter(pages);${hd}font-weight:800}
  @top-left{content:"${ttl}";${hd}}
  ${sigCss}}
@page :first{@top-right{content:"";border:0}@top-left{content:"";border:0}@top-center{content:"صفحة " counter(page) " من " counter(pages);border:0;${f}font-size:7.8pt;font-weight:800;color:#444}}`;
    }

    function buildHead(d) {
        const meta = (d.meta || []).filter(m => m && m[1] !== undefined && m[1] !== '');
        const kpis = (d.kpis || []).filter(Boolean);
        const mono = `<span class="pk-mono">${esc(cfg.companyEn.charAt(0))}</span>`;
        const logo = cfg.logo ? `<img src="${esc(cfg.logo)}" alt="" onerror="this.outerHTML='${mono.replace(/"/g, '&quot;')}'">` : mono;
        const by = cfg.by();
        const el = document.createElement('div');
        el.className = 'pk-doc pk-head';
        el.innerHTML =
            `<div class="pk-bar"></div>` +
            `<div class="pk-top">` +
              `<div class="pk-brand">${logo}<div><b>${esc(cfg.company)}</b><span>${esc(cfg.companyEn)} — ${esc(cfg.dept)}</span></div></div>` +
              `<div class="pk-title"><h1>${esc(d.title)}</h1>${d.sub ? '<p>' + esc(d.sub) + '</p>' : ''}</div>` +
              `<div class="pk-ref">` +
                (d.ref ? `<div><span>رقم المرجع</span><b>${esc(d.ref)}</b></div>` : '') +
                `<div><span>تاريخ الإصدار</span><b>${esc(nowStr())}</b></div>` +
                (by ? `<div><span>أعدّه</span><b>${esc(by)}</b></div>` : '') +
                `<div><span>التصنيف</span><b>سري — داخلي</b></div>` +
              `</div>` +
            `</div>` +
            (meta.length ? `<div class="pk-meta">${meta.map(m => `<div><span>${esc(m[0])}</span><b>${esc(m[1])}</b></div>`).join('')}</div>` : '') +
            (kpis.length ? `<div class="pk-kpis" style="--n:${kpis.length}">${kpis.map(k => `<div><span>${esc(k[0])}</span><b>${esc(k[1])}</b></div>`).join('')}</div>` : '');
        return el;
    }

    function clear() {
        document.querySelectorAll('.pk-head').forEach(n => n.remove());
        const ps = document.getElementById('pk-page'); if (ps) ps.remove();
    }

    function before() {
        ensureBase();
        clear();
        let d;
        try { d = Object.assign({ orient: 'landscape' }, cfg.doc() || {}); }
        catch (e) { d = { title: document.title || '', orient: 'landscape' }; }
        const st = document.createElement('style');
        st.id = 'pk-page';
        st.textContent = pageCss(d);
        document.head.appendChild(st);
        const main = document.querySelector('.main') || document.body;
        main.insertBefore(buildHead(d), main.querySelector('.wrap') || null);
    }

    ensureBase();
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', clear);
    return { config, before, clear };
})();
