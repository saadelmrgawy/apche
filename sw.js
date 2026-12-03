/* sw.js (v22) — بيخلي السيستم يتثبّت كأبلكيشن. بيجيب أحدث نسخة من النت دايماً، ولو النت قطع بيفتح آخر نسخة متخزنة من الصفحات بس.
   البيانات (Supabase) عمرها ما بتتخزن هنا: دايماً بتيجي من السيرفر مباشرة. */
const CACHE = 'apache-shell-v39';
const SHELL = ['./', './index.html', './dashboard.html', './couriers.html', './shifts.html', './supervisors.html', './month-targets.html', './settings.html', './chat.html', './bookings.html', './custody.html', './wallets.html', './install.html', './chat.js',
  './recruit/index.html', './recruit/home.html', './recruit/cands.html', './recruit/perf.html', './recruit/targets.html', './recruit/staff.html', './recruit/rc.js', './recruit/rc.css',
  './systems.html', './hr/dashboard.html', './hr/employees.html', './hr/payroll.html', './hr/payroll2.html', './hr/expenses.html', './hr/reports.html', './hr/policies.html', './hr/settings.html', './hr/storage.js', './hr/auth.js', './hr/db.js', './hr/paycore.js', './hr/printkit.js',
  './compact.css', './ops.css', './ops.js', './compact.js', './auth.js', './storage.js', './db.js', './structure.js', './report.js', './manifest.json', './icons/icon-192.png', './icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null))))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/download/')) return; // ملفات التحميل (APK وبرنامج الكمبيوتر) من غير كاش // أي حاجة برا الموقع (السيرفر، الخطوط) ملهاش دعوة بالكاش
  e.respondWith(
    fetch(req).then(res => { if (res && res.ok) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)); } return res; })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});

/* v29: إشعارات الشات والبرنامج مقفول (Web Push) — المحتوى بيوصل متشفّر من السيرفر لحد الجهاز */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { t: 'أباتشي', b: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    // الشات مفتوح قدامك = الصفحة نفسها بتنبّهك (من غير إشعار مكرر)
    if (list.some(c => c.visibilityState === 'visible' && c.focused)) return;
    return self.registration.showNotification(d.t || 'أباتشي', {
      body: d.b || 'رسالة جديدة', icon: './icons/icon-192.png', badge: './icons/favicon.png', tag: d.tag || 'chat', renotify: true,
      dir: 'rtl', lang: 'ar', vibrate: [120, 60, 120], data: { url: './chat.html' + (d.c ? '?c=' + d.c : '') }
    });
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './chat.html', self.location.href).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => c.url.startsWith(self.location.origin));
    if (w) return w.navigate(url).then(c => (c || w).focus()).catch(() => w.focus());
    return self.clients.openWindow(url);
  }));
});
