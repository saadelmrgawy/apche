/**
 * rc.js (v38) — مشترك بين صفحات نظام الاستقطاب (التسويق)
 * نظام منفصل بقايمته وصفحاته، بس نفس الأبلكيشن ونفس الحسابات ونفس الشات ونفس قاعدة البيانات.
 * لازم يتحمّل بعد ../storage.js و ../auth.js
 */
const RC = (() => {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toEn = s => String(s == null ? '' : s).replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x0660).replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x06F0);
  const fmt = v => (Math.round((+v || 0) * 10) / 10).toLocaleString('en-US');
  const pct = p => p == null || !isFinite(p) ? '—' : Math.round(p * 100) + '%';
  const nkey = s => toEn(s).toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '').replace(/[\s:：_\-.,،()]+/g, '').replace(/^مقر/, '');
  const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const days = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
  const dShow = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? `${+m[3]}/${+m[2]}` : (d || '—'); };
  const dFull = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : (d || '—'); };
  const dayName = d => { try { return new Date(d + 'T12:00:00Z').toLocaleDateString('ar-EG', { weekday: 'long', timeZone: 'UTC' }); } catch (e) { return ''; } };
  const hoShow = v => { const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(v || '')); if (!m) return '—'; let h = +m[2]; const ap = h < 12 ? 'ص' : 'م'; h = h % 12 || 12; return dShow(m[1]) + ' · ' + h + ':' + m[3] + ' ' + ap; };
  const monthName = m => { const [y, mo] = m.split('-'); return ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'][+mo - 1] + ' ' + y; };

  /* ---------- المراحل ---------- */
  const ST = {
    att: { l: 'مرحلة الحضور', c: '#60a5fa', i: 'fa-chalkboard-user' },
    ps1: { l: 'بري سكريننج (الحضور)', c: '#a78bfa', i: 'fa-phone' },
    ho: { l: 'التسليمات', c: '#f59e0b', i: 'fa-box-open' },
    ps2: { l: 'بري سكريننج (الاستلام)', c: '#c084fc', i: 'fa-phone-volume' },
    done: { l: 'اتعيّن — مستني إيدي', c: '#10b981', i: 'fa-user-check' },
    linked: { l: 'اتعيّن واتربط بإيدي', c: '#22c55e', i: 'fa-link' },
    frz: { l: 'الفريز', c: '#94a3b8', i: 'fa-snowflake' },
  };
  const REF = { mk: 'المسوّق', supervisor: 'مشرف', office: 'مكتب 4PL', areaManager: 'مدير مقر' };
  const ROLE_LBL = { admin: 'مدير النظام', mgr: 'مسؤول التسويق', mk: 'مسوّق', prep: 'مسؤول التحضير', comm: 'مسؤول التواصل', ent: 'متابعة التعيينات' };
  const chip = st => { const s = ST[st] || { l: st, c: '#888', i: 'fa-circle' }; return `<span class="rc-st" style="--c:${s.c}"><i class="fas ${s.i}"></i>${esc(s.l)}</span>`; };

  /* ---------- القايمة الجانبية (بتتبني فوراً عشان شريط الموبايل) ---------- */
  // [الصفحة, الأيقونة, الاسم, مين يشوفها]
  const NAV = [
    ['label', 'الاستقطاب'],
    ['home.html', 'fa-house', 'الرئيسية', 'admin mgr mk prep comm'],
    ['cands.html', 'fa-user-plus', 'المرشحين والمراحل', 'admin mgr mk prep comm ent'],
    ['label', 'الأهداف والأداء'],
    ['perf.html', 'fa-ranking-star', 'الأداء الشهري', 'admin mgr mk prep comm ent'],
    ['targets.html', 'fa-bullseye', 'التارجت الشهري', 'admin mgr'],
    ['label', 'النظام'],
    ['staff.html', 'fa-address-book', 'السجلات والحسابات', 'admin mgr'],
    ['../dashboard.html', 'fa-right-left', 'نظام المتابعة (إدارة طلبات)', 'admin'],
    ['../supervisors.html', 'fa-right-left', 'نظام المتابعة (الأداء)', 'ent'],
  ];
  function sidebar() {
    const sb = $('sidebar'); if (!sb || sb.dataset.built) return;
    const cur = (location.pathname.split('/').pop() || 'home.html').toLowerCase();
    sb.dataset.built = '1';
    sb.innerHTML = `<div class="sidebar-brand"><div class="brand-mark"><img src="../assets/apache.png" alt="APACHE" onerror="this.style.display='none'"></div>
      <div><h1>APACHE</h1><small>نظام الاستقطاب — التسويق</small></div></div>`
      + NAV.map(n => n[0] === 'label' ? `<div class="nav-label">${n[1]}</div>`
        : `<a href="./${n[0]}" class="nav-item v-ok${cur === n[0] ? ' active' : ''}" data-r="${n[3]}"><i class="fas ${n[1]}"></i><span>${n[2]}</span></a>`).join('')
      + `<a href="./index.html" class="nav-item v-ok" onclick="RC.logout(event)"><i class="fas fa-right-from-bracket"></i><span>تسجيل الخروج</span></a>
      <div class="sidebar-foot"><div class="user-chip"><div class="user-avatar" id="avatarTxt">—</div><div style="flex:1;min-width:0;"><div class="u-name" id="userName">—</div><div class="u-role" id="userRole">—</div></div></div></div>`;
  }
  function hideNav(r) {
    document.querySelectorAll('#sidebar a.nav-item[data-r]').forEach(a => { if (!a.dataset.r.split(' ').includes(r)) a.style.display = 'none'; });
    document.querySelectorAll('#sidebar .nav-label').forEach(l => { let n = l.nextElementSibling, vis = false; while (n && !n.classList.contains('nav-label')) { if (n.matches('a.nav-item') && n.style.display !== 'none') vis = true; n = n.nextElementSibling; } if (!vis) l.style.display = 'none'; });
    document.documentElement.classList.add('rc-' + r);   // الصلاحية تبان (عشان شريط الموبايل يتحدث)
  }
  window.toggleSidebar = () => { $('sidebar').classList.toggle('open'); const o = $('sidebarOverlay'); if (o) o.classList.toggle('show'); };
  async function logout(e) { if (e) e.preventDefault(); await AuthModule.logout(); location.href = './index.html'; }

  /* ---------- الدخول + بيانات النظام ---------- */
  let ME = null, B = null;
  async function boot(allowed) {
    sidebar();
    const u = await AuthModule.me();
    if (!u) { location.replace('./index.html'); return null; }
    try { sessionStorage.setItem('apache_hr_session', JSON.stringify({ success: true, user: u })); } catch (e) {}
    try { B = await Store.request('GET', '/api/rc/boot'); }
    catch (e) { noAccess(e.message); return null; }
    ME = Object.assign({}, u, { rc: B.me });
    const r = B.me.r;
    hideNav(r);
    const nm = u.name || u.username;
    if ($('userName')) $('userName').textContent = nm;
    if ($('userRole')) $('userRole').textContent = ROLE_LBL[r] + (B.me.shift ? ' — ' + B.me.shift : '') + (r === 'ent' ? ' — ' + B.me.names.join('، ') : '');
    if ($('avatarTxt')) $('avatarTxt').textContent = String(nm).trim().split(/\s+/).slice(0, 2).map(w => w[0] || '').join('');
    if (allowed && !allowed.split(' ').includes(r)) { location.replace(r === 'ent' ? './perf.html' : './home.html'); return null; }
    return ME;
  }
  function noAccess(msg) {
    const m = document.querySelector('.wrap') || document.body;
    m.innerHTML = `<div class="card empty" style="padding:30px;text-align:center"><i class="fas fa-lock" style="font-size:2rem;color:var(--apache-red-light)"></i>
      <p style="margin:12px 0;font-weight:800">${esc(msg || 'حسابك مش ليه صلاحية على نظام الاستقطاب')}</p>
      <a class="btn btn-ghost" href="../index.html"><i class="fas fa-arrow-right"></i> ارجع لنظام المتابعة</a></div>`;
  }
  const api = (m, p, d) => Store.request(m, p, d || {});

  /* ---------- واجهة ---------- */
  function toast(msg, type = 'success') {
    let t = $('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.innerHTML = '<i class="fas fa-check-circle"></i><span id="toastMsg"></span>'; document.body.appendChild(t); }
    t.className = 'toast ' + type;
    t.querySelector('i').className = 'fas ' + (type === 'error' ? 'fa-circle-xmark' : 'fa-check-circle');
    t.querySelector('span').textContent = msg;
    t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), type === 'error' ? 5000 : 3200);
  }
  // نافذة: modal(html) بترجع العنصر — وأي زرار [data-x] بيقفلها
  function modal(html, wide) {
    const m = document.createElement('div'); m.className = 'modal show rc-m';
    m.innerHTML = `<div class="modal-box${wide ? ' wide' : ''}">${html}</div>`;
    m.addEventListener('click', e => { if (e.target === m || e.target.closest('[data-x]')) m.remove(); });
    document.body.appendChild(m);
    return m;
  }
  function confirmBox(title, text, ok, danger) {
    return new Promise(res => {
      const m = modal(`<h4><i class="fas fa-circle-question" style="color:var(--apache-yellow)"></i> ${esc(title)}</h4><p style="color:#bbb;line-height:1.9;font-size:.86rem">${esc(text)}</p>
        <div class="modal-actions"><button class="btn btn-ghost" data-x>إلغاء</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-ok>${esc(ok || 'تأكيد')}</button></div>`);
      m.querySelector('[data-ok]').onclick = () => { m.remove(); res(true); };
      m.addEventListener('click', e => { if (e.target === m || e.target.closest('[data-x]')) res(false); });
    });
  }
  async function busy(btn, fn) {
    if (btn && btn.disabled) return;
    const h = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>'; }
    try { return await fn(); } catch (e) { toast(e.message, 'error'); throw e; } finally { if (btn) { btn.disabled = false; btn.innerHTML = h; } }
  }

  /* ---------- الاسم بالإنجليزي تلقائي من العربي (بالأسماء المصرية الشائعة، وبعدين حرف بحرف) — يتعدّل بإيدك ---------- */
  const NAMES = {
    'محمد': 'Mohamed', 'احمد': 'Ahmed', 'محمود': 'Mahmoud', 'مصطفي': 'Mostafa', 'علي': 'Ali', 'حسن': 'Hassan', 'حسين': 'Hussein', 'ابراهيم': 'Ibrahim',
    'اسماعيل': 'Ismail', 'خالد': 'Khaled', 'عمر': 'Omar', 'عمرو': 'Amr', 'يوسف': 'Youssef', 'يحيي': 'Yehia', 'زكريا': 'Zakaria', 'سعيد': 'Saeed', 'سيد': 'Sayed',
    'عادل': 'Adel', 'اشرف': 'Ashraf', 'اسامه': 'Osama', 'ايمن': 'Ayman', 'ايهاب': 'Ehab', 'هشام': 'Hesham', 'هاني': 'Hany', 'هيثم': 'Haitham', 'وليد': 'Waleed',
    'طارق': 'Tarek', 'ياسر': 'Yasser', 'ياسين': 'Yassin', 'كريم': 'Karim', 'كمال': 'Kamal', 'جمال': 'Gamal', 'مجدي': 'Magdy', 'نبيل': 'Nabil', 'نصر': 'Nasr',
    'سمير': 'Samir', 'سامي': 'Samy', 'شريف': 'Sherif', 'شادي': 'Shady', 'رامي': 'Ramy', 'رضا': 'Reda', 'رمضان': 'Ramadan', 'صلاح': 'Salah', 'صابر': 'Saber',
    'عاطف': 'Atef', 'عصام': 'Essam', 'عماد': 'Emad', 'فتحي': 'Fathy', 'فاروق': 'Farouk', 'فواد': 'Fouad', 'قاسم': 'Kassem', 'ماهر': 'Maher', 'مدحت': 'Medhat',
    'مراد': 'Morad', 'مسعد': 'Mosaad', 'منصور': 'Mansour', 'ممدوح': 'Mamdouh', 'نادر': 'Nader', 'ناصر': 'Nasser', 'هاشم': 'Hashem', 'وائل': 'Wael', 'يونس': 'Younes',
    'زياد': 'Ziad', 'زين': 'Zein', 'سعد': 'Saad', 'سليمان': 'Soliman', 'سلامه': 'Salama', 'شعبان': 'Shaaban', 'صبري': 'Sabry', 'ضياء': 'Diaa', 'عبده': 'Abdo',
    'عرفه': 'Arafa', 'عزت': 'Ezzat', 'عيد': 'Eid', 'فرج': 'Farag', 'فريد': 'Farid', 'قطب': 'Kotb', 'لطفي': 'Lotfy', 'متولي': 'Metwally', 'مختار': 'Mokhtar',
    'مرسي': 'Morsy', 'مسعود': 'Masoud', 'معتز': 'Moataz', 'منير': 'Monir', 'موسي': 'Moussa', 'نجيب': 'Naguib', 'نور': 'Nour', 'هلال': 'Helal', 'حمدي': 'Hamdy',
    'حامد': 'Hamed', 'حماده': 'Hamada', 'حازم': 'Hazem', 'حسام': 'Hossam', 'حسني': 'Hosny', 'حلمي': 'Helmy', 'حنفي': 'Hanafy', 'خليل': 'Khalil', 'خميس': 'Khamis',
    'رجب': 'Ragab', 'رافت': 'Raafat', 'رشاد': 'Rashad', 'رفعت': 'Refaat', 'سالم': 'Salem', 'ثروت': 'Tharwat', 'توفيق': 'Tawfik', 'تامر': 'Tamer', 'بكر': 'Bakr',
    'بدوي': 'Badawy', 'بلال': 'Belal', 'انس': 'Anas', 'انور': 'Anwar', 'امين': 'Amin', 'امير': 'Amir', 'اسلام': 'Eslam', 'ادم': 'Adam', 'ادهم': 'Adham',
    'باسم': 'Bassem', 'جابر': 'Gaber', 'جلال': 'Galal', 'جوده': 'Gouda', 'حسانين': 'Hassanein', 'شحاته': 'Shehata', 'شوقي': 'Shawky', 'عاشور': 'Ashour',
    'مهدي': 'Mahdy', 'مومن': 'Moamen', 'مازن': 'Mazen', 'محسن': 'Mohsen', 'نعمان': 'Noaman', 'رووف': 'Raouf', 'فهمي': 'Fahmy', 'سيف': 'Seif', 'عثمان': 'Osman',
    'عوض': 'Awad', 'عويس': 'Owais', 'غريب': 'Ghareeb', 'فوزي': 'Fawzy', 'كامل': 'Kamel', 'مجاهد': 'Mogahed', 'محفوظ': 'Mahfouz', 'مرزوق': 'Marzouk', 'مصطفا': 'Mostafa',
    'مبروك': 'Mabrouk', 'منتصر': 'Montaser', 'نبوي': 'Nabawy', 'هاشم': 'Hashem', 'وجيه': 'Wagih', 'يسري': 'Yousry', 'يسرى': 'Yousry', 'زغلول': 'Zaghloul',
    'شاكر': 'Shaker', 'شهاب': 'Shehab', 'صالح': 'Saleh', 'طه': 'Taha', 'عامر': 'Amer', 'عزيز': 'Aziz', 'عزالدين': 'Ezzeldin', 'نورالدين': 'Noureldin',
    'سعدالدين': 'Saadeldin', 'جادالله': 'Gadallah', 'عطيه': 'Attia', 'عبدالله': 'Abdallah', 'عبدالعزيز': 'Abdelaziz', 'عبدالرحمن': 'Abdelrahman',
    'رحمن': 'Rahman', 'رحيم': 'Rahim', 'عزيم': 'Azim', 'حميد': 'Hamid', 'حكيم': 'Hakim', 'غفار': 'Ghaffar', 'فتاح': 'Fattah', 'لطيف': 'Latif', 'منعم': 'Moneim',
    'مجيد': 'Maguid', 'ناصر': 'Nasser', 'هادي': 'Hady', 'باقي': 'Baky', 'جواد': 'Gawad', 'حليم': 'Halim', 'رازق': 'Razek', 'رووف': 'Raouf', 'سلام': 'Salam',
    'شافي': 'Shafy', 'صمد': 'Samad', 'عال': 'Aal', 'عظيم': 'Azim', 'قادر': 'Kader', 'كريم': 'Karim', 'مطلب': 'Motaleb', 'معطي': 'Moaty', 'ودود': 'Wadoud',
    'وهاب': 'Wahab', 'جليل': 'Galil', 'حفيظ': 'Hafiz', 'خالق': 'Khalek', 'رووف': 'Raouf', 'سميع': 'Samie', 'غني': 'Ghany', 'قوي': 'Kawy', 'مولي': 'Mawla',
    'شافعي': 'Shafey', 'شربيني': 'Sherbiny', 'دسوقي': 'Desouky', 'منوفي': 'Menoufy', 'صعيدي': 'Saeedy', 'مصري': 'Masry', 'جمل': 'Gamal', 'نجار': 'Naggar',
    'حداد': 'Haddad', 'شيخ': 'Sheikh', 'بنا': 'Banna', 'فقي': 'Feky', 'عربي': 'Araby', 'سباعي': 'Sebaey', 'فار': 'Far', 'قاضي': 'Kady', 'حسيني': 'Hosseiny',
    'فاطمه': 'Fatma', 'مريم': 'Mariam', 'منه': 'Menna', 'ندي': 'Nada', 'نورا': 'Noura', 'هبه': 'Heba', 'اسماء': 'Asmaa', 'اميره': 'Amira', 'ايه': 'Aya', 'سلمي': 'Salma',
  };
  const CH = { 'ا': 'a', 'أ': 'a', 'إ': 'e', 'آ': 'a', 'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'g', 'ح': 'h', 'خ': 'kh', 'د': 'd', 'ذ': 'z', 'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh',
    'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z', 'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'k', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'ة': 'a', 'و': 'o', 'ي': 'y', 'ى': 'a', 'ئ': 'e', 'ؤ': 'o', 'ء': '' };
  const norm = w => w.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/[ً-ْـ]/g, '');
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
  function letters(w) {
    let o = '';
    [...w].forEach((ch, i, a) => {
      let t = CH[ch] == null ? '' : CH[ch];
      if (ch === 'و') t = i === 0 ? 'w' : 'o';
      if (ch === 'ي') t = i === 0 ? 'y' : i === a.length - 1 ? 'y' : 'i';
      if (ch === 'ا' && i > 0) t = 'a';
      if (ch === 'ع' && i > 0 && i === a.length - 1) t = 'a';
      const prev = o.slice(-1), V = 'aeiou';
      if (o && t && !V.includes(prev) && !V.includes(t[0]) && i > 0 && !(prev === 'h' && /[skgt]/.test(o.slice(-2, -1)))) o += 'a';   // حرف متحرك بين حرفين ساكنين
      o += t;
    });
    return o;
  }
  function word(w) {
    const n = norm(w);
    if (!n) return '';
    if (NAMES[n]) return NAMES[n];
    if (/^عبد/.test(n) && n.length > 3) { const rest = n.slice(3).replace(/^ال/, ''); return 'Abdel' + (NAMES[rest] ? NAMES[rest] : letters(rest)).toLowerCase(); }
    if (/^ال/.test(n) && n.length > 3) { const rest = n.slice(2); return 'El' + (NAMES[rest] ? NAMES[rest] : letters(rest)).toLowerCase(); }
    if (/^ابو/.test(n) && n.length > 3) { const rest = n.slice(3).replace(/^ال/, ''); return 'Abo' + (NAMES[rest] ? NAMES[rest] : letters(rest)).toLowerCase(); }
    return cap(letters(n));
  }
  function translit(ar) {
    const ws = String(ar || '').replace(/[^ء-ي\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < ws.length; i++) {   // «عبد الرحمن» كلمتين = «Abdelrahman» كلمة واحدة
      let w = ws[i];
      if ((norm(w) === 'عبد' || norm(w) === 'ابو') && ws[i + 1]) { w = w + ws[i + 1]; i++; }
      out.push(cap(word(w)));
    }
    return out.join(' ');
  }

  /* ---------- الرقم القومي (زي السيرفر بالظبط) ---------- */
  const GOV = { '01': 'القاهرة', '02': 'الإسكندرية', '03': 'بورسعيد', '04': 'السويس', '11': 'دمياط', '12': 'الدقهلية', '13': 'الشرقية', '14': 'القليوبية', '15': 'كفر الشيخ',
    '16': 'الغربية', '17': 'المنوفية', '18': 'البحيرة', '19': 'الإسماعيلية', '21': 'الجيزة', '22': 'بني سويف', '23': 'الفيوم', '24': 'المنيا', '25': 'أسيوط', '26': 'سوهاج',
    '27': 'قنا', '28': 'أسوان', '29': 'الأقصر', '31': 'البحر الأحمر', '32': 'الوادي الجديد', '33': 'مطروح', '34': 'شمال سيناء', '35': 'جنوب سيناء', '88': 'خارج مصر' };
  function nid(v, today) {
    const d = toEn(v).replace(/\D/g, '');
    if (!d) return { err: '' };
    if (!/^[23]\d{13}$/.test(d)) return { err: d.length !== 14 ? `${d.length} من 14 رقم` : 'لازم يبدأ بـ 2 أو 3' };
    const y = (d[0] === '2' ? 1900 : 2000) + +d.slice(1, 3), bd = `${y}-${d.slice(3, 5)}-${d.slice(5, 7)}`;
    const t = new Date(bd + 'T12:00:00Z'); if (!isFinite(t) || t.toISOString().slice(0, 10) !== bd) return { err: 'تاريخ الميلاد اللي جواه مش صحيح' };
    if (!GOV[d.slice(7, 9)]) return { err: 'كود المحافظة مش صحيح' };
    const age = Math.floor(days(bd, today) / 365.25);
    if (age < 18) return { err: 'السن أقل من 18' };
    if (age > 65) return { err: 'السن أكبر من 65' };
    return { v: d, birth: bd, age, gov: GOV[d.slice(7, 9)], male: +d[12] % 2 === 1 };
  }
  const phone = v => { let d = toEn(v).replace(/\D/g, ''); if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length === 12) d = d.slice(2); if (d.length === 10 && d[0] === '1') d = '0' + d; return d; };
  const phoneOk = p => /^01[0125]\d{8}$/.test(p);

  /* ---------- أزرار المراحل (حسب الدور) ---------- */
  function acts(c) {
    const r = ME && ME.rc.r, boss = r === 'admin' || r === 'mgr', prep = boss || r === 'prep', comm = boss || r === 'comm', today = B.today, b = [];
    const btn = (a, ic, l, cls) => `<button class="rc-a ${cls || ''}" onclick="RC.act(${c.id},'${a}',this)" title="${l}"><i class="fas ${ic}"></i><span>${l}</span></button>`;
    if (c.stage === 'att' && prep && c.attDate <= today) b.push(btn('att1', 'fa-check', 'حضر', 'ok'), btn('att0', 'fa-xmark', 'محضرش', 'no'));
    if (c.stage === 'ps1' && comm) b.push(btn('ps1ok', 'fa-phone', 'حضر فعلاً', 'ok'), btn('ps1no', 'fa-phone-slash', 'محضرش', 'no'));
    if (c.stage === 'ho' && prep) b.push(btn('ho1', 'fa-box-open', 'استلم', 'ok'));
    if (c.stage === 'ho' && comm) b.push(btn('hoat', 'fa-clock', 'غيّر الميعاد', ''));
    if (c.stage === 'ps2' && comm) b.push(btn('ps2ok', 'fa-phone', 'استلم فعلاً', 'ok'), btn('ps2no', 'fa-phone-slash', 'مستلمش', 'no'));
    if (c.stage === 'frz' && (boss || (r === 'mk' && String(c.mkId) === String(B.me.staffId)))) b.push(btn('unfrz', 'fa-rotate-left', 'رجّعه', ''));
    return b.join('');
  }
  let onChange = () => {};
  function onAct(fn) { onChange = fn; }
  const ITEMS_CB = sel => (B.items || []).map(x => `<label class="rc-cb"><input type="checkbox" value="${esc(x)}" ${!sel || sel.includes(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('');
  function dtNow(addH) { const d = new Date(Date.now() + (addH || 0) * 3600000), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`; }
  async function act(id, a, btn) {
    const c = (window.RC_FIND && window.RC_FIND(id)) || { id };
    const send = async extra => { const r = await busy(btn, () => api('POST', '/api/rc/act', Object.assign({ id, act: a }, extra || {}))); toast(r.msg || 'تم'); onChange(r); return r; };
    if (a === 'att0') { if (await confirmBox('محضرش المحاضرة؟', `${c.nameAr || ''} — هيتسجل غياب ${(+c.miss || 0) + 1} من ${B.maxMiss}، ولو كمّل ${B.maxMiss} أيام بيتحول للفريز.`, 'أيوه محضرش', true)) return send().catch(() => null); return; }
    if (a === 'ps1no') { if (await confirmBox('طلع محضرش؟', 'هيرجع لمرحلة الحضور (غياب يوم) وهيوصل تحذير لمسؤول التحضير اللي أكد إنه حضر.', 'أيوه محضرش', true)) return send().catch(() => null); return; }
    if (a === 'ps2no') { if (await confirmBox('طلع مستلمش؟', 'هيرجع لقايمة التسليمات وهيوصل تحذير لمسؤول التحضير اللي أكد إنه استلم.', 'أيوه مستلمش', true)) return send().catch(() => null); return; }
    if (a === 'ps1ok' || a === 'hoat') {
      const m = modal(`<h4><i class="fas fa-box-open" style="color:var(--apache-yellow)"></i> ${a === 'hoat' ? 'تغيير ميعاد التسليم' : 'حضر فعلاً — ميعاد استلام مرفقات العمل'}</h4>
        <p class="rc-hint">${esc(c.nameAr || '')} ${c.phone ? '— <a href="tel:' + esc(c.phone) + '" dir="ltr">' + esc(c.phone) + '</a>' : ''}</p>
        <div class="field"><label>تاريخ ووقت التسليم (اللي اتفقت عليه مع المندوب في المكالمة)</label><input type="datetime-local" id="rcHo" class="rc-in" value="${esc(c.hoAt || dtNow(24))}"></div>
        ${a === 'ps1ok' ? `<div class="field"><label>مرفقات العمل</label><div class="rc-cbs" id="rcItems">${ITEMS_CB(null)}</div></div><div class="field"><label>ملاحظة (اختياري)</label><input id="rcNote" class="rc-in" maxlength="300"></div>` : ''}
        <div class="modal-actions"><button class="btn btn-ghost" data-x>إلغاء</button><button class="btn btn-primary" id="rcGo"><i class="fas fa-check"></i> تأكيد</button></div>`);
      m.querySelector('#rcGo').onclick = async e => {
        const extra = { hoAt: m.querySelector('#rcHo').value };
        if (a === 'ps1ok') { extra.items = [...m.querySelectorAll('#rcItems input:checked')].map(x => x.value); extra.note = m.querySelector('#rcNote').value; }
        try { await send(extra); m.remove(); } catch (x) {}
      };
      return;
    }
    if (a === 'unfrz') {
      const m = modal(`<h4><i class="fas fa-rotate-left" style="color:var(--apache-yellow)"></i> رجوع من الفريز</h4><p class="rc-hint">${esc(c.nameAr || '')} هيرجع لمرحلة الحضور بعدّاد غياب جديد.</p>
        <div class="field"><label>تاريخ المحاضرة الجديدة</label><input type="date" id="rcLec" class="rc-in" value="${esc(addDays(B.today, 1))}" min="${esc(B.today)}"></div>
        <div class="modal-actions"><button class="btn btn-ghost" data-x>إلغاء</button><button class="btn btn-primary" id="rcGo"><i class="fas fa-check"></i> رجّعه</button></div>`);
      m.querySelector('#rcGo').onclick = async () => { try { await send({ lec: m.querySelector('#rcLec').value }); m.remove(); } catch (x) {} };
      return;
    }
    return send().catch(() => null);
  }

  /* ---------- إكسيل ---------- */
  let xlP = null;
  function loadXlsx() {
    if (window.XLSX && XLSX.utils) return Promise.resolve();
    if (xlP) return xlP;
    const one = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = () => (window.XLSX ? res() : rej()); s.onerror = rej; document.head.appendChild(s); });
    xlP = one('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js').catch(() => one('../vendor/xlsx.full.min.js')).catch(() => { xlP = null; throw new Error('مقدرتش أحمّل مكتبة الإكسيل — اتأكد من النت'); });
    return xlP;
  }
  async function exportXL(name, sheets) {
    await loadXlsx();
    const wb = XLSX.utils.book_new();
    sheets.forEach(s => { const ws = XLSX.utils.aoa_to_sheet(s.rows); ws['!cols'] = (s.rows[0] || []).map(() => ({ wch: 18 })); XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 30)); });
    XLSX.writeFile(wb, name + '.xlsx');
  }

  sidebar();
  return { $, esc, toEn, fmt, pct, nkey, addDays, days, dShow, dFull, dayName, hoShow, monthName, ST, REF, ROLE_LBL, chip, boot, api, toast, modal, confirmBox, busy,
    translit, nid, phone, phoneOk, acts, act, onAct, exportXL, logout, get me() { return ME; }, get B() { return B; }, set B(v) { B = v; } };
})();
