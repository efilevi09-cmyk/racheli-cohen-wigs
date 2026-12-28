/*
 * racheli-cohen-wigs-api - Cloudflare Worker
 * Backend משותף לאתר הסטטי racheli-cohen-wigs-site.pages.dev:
 * שומר אוספי תוכן (סטוריז/פיד/אני כלה/מסעות) ב-Workers KV, וקבצי מדיה (תמונות/סרטונים) ב-R2
 * (אובייקטים בינאריים, לא base64 - כדי לתמוך בסרטונים גדולים ללא מגבלת 25MB של KV),
 * כך שתוכן שמועלה דרך האדמין גלוי לכל מבקרת באתר - לא רק בדפדפן שהעלתה ממנו.
 * כולל גם לוז פגישות: שעות פעילות (hours) ורשימת פגישות שנקבעו (appointments).
 * כולל גם ספירת צפיות אמיתית (views) לפריטי פיד/"אני כלה" - כל פריט מתחיל מ-10 צפיות בסיס.
 *
 * Bindings נדרשים: RACHELI_KV (KV namespace), RACHELI_MEDIA (R2 bucket - racheli-cohen-wigs-media)
 * Secret נדרש: ADMIN_TOKEN (טוקן הרשאת כתיבה - נשלח מהאדמין בכותרת X-Admin-Token)
 */

const ALLOWED_ORIGINS = [
  'https://racheli-cohen-wigs-site.pages.dev',
];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // מאפשר גם כל פריסות התצוגה המקדימה של אותו פרויקט ב-Cloudflare Pages
  // (לדוגמה: https://abc123.racheli-cohen-wigs-site.pages.dev)
  try {
    const host = new URL(origin).host;
    return /^[a-z0-9-]+\.racheli-cohen-wigs-site\.pages\.dev$/.test(host);
  } catch (e) {
    return false;
  }
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, X-File-Name, X-Content-Type',
    'Vary': 'Origin',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(origin)),
  });
}

/* טוקן הרשאת כתיבה - הגנה בסיסית מפני כתיבה אקראית מהרשת (לא הגנת-על: זהו אתר סטטי בלי שרת
   משלו, כך שהטוקן חייב להיות מוטמע גם בקוד הלקוח (admin.js) כדי שהאדמין יוכל לשלוח אותו).
   מספיק כדי למנוע ונדליזם/בוטים אוטומטיים, לא כדי להגן מפני מישהו שבודק את קוד המקור של האתר. */
const ADMIN_TOKEN = '454e6250a4d24c3960d044d213a005e12a3f1a8691a97178';

function requireAuth(request) {
  const token = request.headers.get('X-Admin-Token');
  return !!token && token === ADMIN_TOKEN;
}

/* ---------- קידוד/פענוח base64 בטוח לקבצים בינאריים גדולים (בלי לגלוש בעומק הקריאה) ---------- */
function bufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
function base64ToBuffer(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function uuid() {
  return crypto.randomUUID();
}

const VALID_COLLECTIONS = ['topics', 'feed', 'bride_journey', 'new_wig_journey', 'renew_wig_journey', 'articles'];
const VIEWS_BASE = 10; /* כל פריט חדש "מתחיל" מ-10 צפיות, כפי שרחלי ביקשה */

/* ---------- אנליטיקס צפיות עמודים: כמה פעמים נצפה כל עמוד וכמה זמן (שניות) בילו בו בסך הכול ---------- */
function isValidPageId(s) { return typeof s === 'string' && /^[a-z0-9_-]{1,40}$/.test(s); }
const MAX_PAGEVIEW_DURATION = 3600; /* תקרת שפיות לערך בודד - מונעת עיוות ממוצע ע"י באג/תקלה (לשונית פתוחה שעות) */

/* ---------- בדיקות תקינות בסיסיות ללוז הפגישות ---------- */
function isValidDateStr(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
function isValidTimeStr(s) { return typeof s === 'string' && /^\d{2}:\d{2}$/.test(s); }

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const path = url.pathname;

    /* ---- GET/PUT /api/collection/:name ---- */
    let m = path.match(/^\/api\/collection\/([a-z_]+)\/?$/);
    if (m) {
      const name = m[1];
      if (!VALID_COLLECTIONS.includes(name)) return json({ error: 'unknown collection' }, 404, origin);
      const key = 'collection:' + name;

      if (request.method === 'GET') {
        const stored = await env.RACHELI_KV.get(key, 'json');
        return json({ data: stored || [] }, 200, origin);
      }

      if (request.method === 'PUT') {
        if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400, origin); }
        if (!Array.isArray(body)) return json({ error: 'expected an array' }, 400, origin);
        await env.RACHELI_KV.put(key, JSON.stringify(body));
        return json({ ok: true }, 200, origin);
      }

      return json({ error: 'method not allowed' }, 405, origin);
    }

    /* ---- GET/PUT /api/hours  (הגדרת שעות הפעילות השבועיות + תאריכים חסומים - נקודת אמת אחת
       שגם האדמין קוראת/כותבת וגם טופס קביעת הפגישה הציבורי קורא כדי לחשב שעות פנויות) ---- */
    if (path === '/api/hours') {
      if (request.method === 'GET') {
        const stored = await env.RACHELI_KV.get('config:hours', 'json');
        return json({ data: stored || null }, 200, origin);
      }
      if (request.method === 'PUT') {
        if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400, origin); }
        if (!body || typeof body !== 'object') return json({ error: 'expected an object' }, 400, origin);
        await env.RACHELI_KV.put('config:hours', JSON.stringify(body));
        return json({ ok: true }, 200, origin);
      }
      return json({ error: 'method not allowed' }, 405, origin);
    }

    /* ---- GET /api/appointments/taken?date=YYYY-MM-DD  (ציבורי - אילו שעות כבר תפוסות בתאריך
       נתון, בלי לחשוף שום פרט מזהה של הלקוחות שקבעו אותן) ---- */
    if (path === '/api/appointments/taken' && request.method === 'GET') {
      const date = url.searchParams.get('date');
      if (!isValidDateStr(date)) return json({ error: 'invalid date' }, 400, origin);
      const list = (await env.RACHELI_KV.get('list:appointments', 'json')) || [];
      const taken = list.filter((a) => a.date === date).map((a) => a.time);
      return json({ taken }, 200, origin);
    }

    /* ---- GET /api/appointments  (אדמין בלבד - רשימה מלאה לניהול) ---- */
    if (path === '/api/appointments' && request.method === 'GET') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      const list = (await env.RACHELI_KV.get('list:appointments', 'json')) || [];
      list.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
      return json({ data: list }, 200, origin);
    }

    /* ---- POST /api/appointments  (ציבורי - קביעת פגישה חדשה מטופס האתר, עם בדיקת כפילות
       מול הרשימה הקיימת לאותו תאריך+שעה בדיוק - קריאה-ואז-כתיבה; אין נעילות אמיתיות ב-KV,
       אז בעומס תיאורטי-גבוה-מאוד של שתי קביעות בו-זמנית לאותה שעה קיים סיכוי קטן לשני
       רישומים זהים, אבל זה מספיק טוב בהיקף של סטודיו פאות בודד) ---- */
    if (path === '/api/appointments' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400, origin); }
      const { date, time, name, phone, email, context } = body || {};
      if (!isValidDateStr(date)) return json({ error: 'invalid date' }, 400, origin);
      if (!isValidTimeStr(time)) return json({ error: 'invalid time' }, 400, origin);
      if (!name || !phone) return json({ error: 'missing name or phone' }, 400, origin);

      const list = (await env.RACHELI_KV.get('list:appointments', 'json')) || [];
      if (list.some((a) => a.date === date && a.time === time)) {
        return json({ error: 'slot taken' }, 409, origin);
      }

      const record = {
        id: 'apt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        date, time,
        name: String(name).slice(0, 100),
        phone: String(phone).slice(0, 40),
        email: email ? String(email).slice(0, 120) : '',
        context: context ? String(context).slice(0, 200) : '',
        createdAt: new Date().toISOString(),
      };
      list.push(record);
      await env.RACHELI_KV.put('list:appointments', JSON.stringify(list));
      return json({ ok: true, appointment: record }, 200, origin);
    }

    /* ---- DELETE /api/appointments/:id  (אדמין בלבד - ביטול פגישה) ---- */
    m = path.match(/^\/api\/appointments\/([A-Za-z0-9_-]+)$/);
    if (m && request.method === 'DELETE') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      const list = (await env.RACHELI_KV.get('list:appointments', 'json')) || [];
      const next = list.filter((a) => a.id !== m[1]);
      await env.RACHELI_KV.put('list:appointments', JSON.stringify(next));
      return json({ ok: true }, 200, origin);
    }

    /* ---- GET /api/views?ids=a,b,c  (ציבורי - שליפת ספירת צפיות אמיתית בעבור כמה פריטים בבת אחת.
       כל פריט שעדיין לא נספר מקבל ברירת מחדל של 10 צפיות בסיס, כדי שלא תוצג "0" לפריטים חדשים) ---- */
    if (path === '/api/views' && request.method === 'GET') {
      const idsParam = url.searchParams.get('ids') || '';
      const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100);
      const counts = {};
      for (const id of ids) {
        const stored = await env.RACHELI_KV.get('views:' + id);
        counts[id] = stored ? Number(stored) : VIEWS_BASE;
      }
      return json({ counts }, 200, origin);
    }

    /* ---- POST /api/views/:id  (ציבורי - רישום צפיה אמיתית אחת בפריט. מניעת ספירה כפולה מאותה
       מבקרת באותה טעינת-עמוד מתבצעת בצד הלקוח (לא נשלחת בקשה שנייה לאותו פריט), לא כאן) ---- */
    m = path.match(/^\/api\/views\/([A-Za-z0-9_-]+)$/);
    if (m && request.method === 'POST') {
      const key = 'views:' + m[1];
      const current = await env.RACHELI_KV.get(key);
      const next = (current ? Number(current) : VIEWS_BASE) + 1;
      await env.RACHELI_KV.put(key, String(next));
      return json({ id: m[1], count: next }, 200, origin);
    }

    /* ---- POST /api/analytics/visit  (ציבורי - "פינג" קצר מכל טעינת עמוד באתר: באיזה עמוד
       ביקרו וכמה זמן (שניות) נשארו בו. נשלח מהדפדפן ברגע שעוזבים/מחליפים לשונית, לא בזמן אמת,
       דרך navigator.sendBeacon - לכן אין כאן אימות הרשאה, בדיוק כמו /api/views למעלה.
       שימו לב: בכוונה *לא* בשם "pageview" בנתיב - חוסמי פרסומות (כמו uBlock) חוסמים כל כתובת
       שמכילה את המילה הזו כברירת מחדל, מה שהיה גורם לכל מי שמתקין כזה תוסף לא להיספר כלל) ---- */
    if (path === '/api/analytics/visit' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'invalid json' }, 400, origin); }
      const { page, duration } = body || {};
      if (!isValidPageId(page)) return json({ error: 'invalid page' }, 400, origin);
      let seconds = Number(duration);
      if (!Number.isFinite(seconds) || seconds < 0) return json({ error: 'invalid duration' }, 400, origin);
      seconds = Math.min(Math.round(seconds), MAX_PAGEVIEW_DURATION);

      const key = 'analytics:page:' + page;
      const current = (await env.RACHELI_KV.get(key, 'json')) || { views: 0, totalSeconds: 0 };
      current.views = (current.views || 0) + 1;
      current.totalSeconds = (current.totalSeconds || 0) + seconds;
      await env.RACHELI_KV.put(key, JSON.stringify(current));
      return json({ ok: true }, 200, origin);
    }

    /* ---- GET /api/analytics  (אדמין בלבד - סיכום צפיות + זמן שהייה לכל עמודי האתר) ---- */
    if (path === '/api/analytics' && request.method === 'GET') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      const list = await env.RACHELI_KV.list({ prefix: 'analytics:page:' });
      const pages = [];
      for (const entry of list.keys) {
        const rec = await env.RACHELI_KV.get(entry.name, 'json');
        if (!rec) continue;
        pages.push({
          page: entry.name.slice('analytics:page:'.length),
          views: rec.views || 0,
          totalSeconds: rec.totalSeconds || 0,
        });
      }
      return json({ data: pages }, 200, origin);
    }

    /* ---- POST /api/media  (העלאת קובץ חדש) ----
       מאוחסן ב-R2 (env.RACHELI_MEDIA) כקובץ בינארי - לא עוד base64 ב-KV, כדי לתמוך בסרטונים גדולים. */
    if (path === '/api/media' && request.method === 'POST') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      const contentType = request.headers.get('X-Content-Type') || request.headers.get('Content-Type') || 'application/octet-stream';
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 500 * 1024 * 1024) return json({ error: 'file too large (max 500MB)' }, 413, origin);
      const id = uuid();
      await env.RACHELI_MEDIA.put('media/' + id, buf, { httpMetadata: { contentType } });
      return json({ id, url: url.origin + '/api/media/' + id }, 200, origin);
    }

    /* ---- GET/PUT/DELETE /api/media/:id  (הגשת קובץ קיים / שמירת קובץ תחת מזהה שנקבע מראש בצד הלקוח) ----
       ה-id יכול להיות מזהה שנוצר בשרת (uuid, דרך POST /api/media למעלה) או מזהה שנוצר מראש
       בקוד הלקוח (admin.js), למשל "tipuach-1700000000123" - כדי לתמוך בשני המקרים המזהה כאן
       מקבל אותיות/ספרות/מקף/קו-תחתון, לא רק תבנית uuid.
       קבצים ישנים שהועלו לפני המעבר ל-R2 עדיין שמורים ב-KV (מפתח media:<id>) - אם לא נמצא ב-R2
       עושים נפילה (fallback) ל-KV הישן כדי לא לשבור מדיה קיימת. */
    m = path.match(/^\/api\/media\/([A-Za-z0-9_-]+)$/);
    if (m && request.method === 'GET') {
      const obj = await env.RACHELI_MEDIA.get('media/' + m[1]);
      if (obj) {
        return new Response(obj.body, {
          status: 200,
          headers: Object.assign(
            {
              'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
              'Cache-Control': 'public, max-age=31536000, immutable',
            },
            corsHeaders(origin)
          ),
        });
      }
      const rec = await env.RACHELI_KV.get('media:' + m[1], 'json');
      if (!rec) return new Response('Not found', { status: 404, headers: corsHeaders(origin) });
      const bytes = base64ToBuffer(rec.data);
      return new Response(bytes, {
        status: 200,
        headers: Object.assign(
          { 'Content-Type': rec.contentType, 'Cache-Control': 'public, max-age=31536000, immutable' },
          corsHeaders(origin)
        ),
      });
    }
    if (m && request.method === 'PUT') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      const contentType = request.headers.get('X-Content-Type') || request.headers.get('Content-Type') || 'application/octet-stream';
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 500 * 1024 * 1024) return json({ error: 'file too large (max 500MB)' }, 413, origin);
      await env.RACHELI_MEDIA.put('media/' + m[1], buf, { httpMetadata: { contentType } });
      return json({ id: m[1], url: url.origin + '/api/media/' + m[1] }, 200, origin);
    }
    if (m && request.method === 'DELETE') {
      if (!requireAuth(request)) return json({ error: 'unauthorized' }, 401, origin);
      await env.RACHELI_MEDIA.delete('media/' + m[1]);
      await env.RACHELI_KV.delete('media:' + m[1]);
      return json({ ok: true }, 200, origin);
    }

    return json({ error: 'not found' }, 404, origin);
  },
};
