'use strict';
/* StrideAssist reviews API
   - GET  /api/reviews        public list of visible reviews
   - POST /api/reviews        anyone can send a review
   - GET  /admin              owner page to hide or delete reviews (needs ADMIN_KEY)
   - GET  /health             for uptime pings
   Storage: Postgres when DATABASE_URL is set (use Neon, free). Otherwise memory (lost on restart, for testing only). */
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const PORT = process.env.PORT || 3000;
const ORIGINS = (process.env.ALLOWED_ORIGIN || 'https://strideassist.github.io').split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const AUTO_APPROVE = String(process.env.AUTO_APPROVE || 'true').toLowerCase() !== 'false';
const ROLES = ['Parent or carer', 'Physiotherapist or doctor', 'Student or maker', 'Visitor'];

/* ---------- storage ---------- */
function memoryStore() {
  const rows = []; let next = 1;
  return {
    kind: 'memory',
    async init() {},
    async list(all) { return rows.filter(r => all || r.visible).sort((a, b) => b.id - a.id).slice(0, 200); },
    async add(r) { const row = { id: next++, ...r, created_at: new Date().toISOString() }; rows.push(row); return row; },
    async setVisible(id, v) { const r = rows.find(x => x.id === id); if (r) r.visible = v; return !!r; },
    async remove(id) { const i = rows.findIndex(x => x.id === id); if (i >= 0) rows.splice(i, 1); return i >= 0; },
    async duplicate(name, text) { return rows.some(r => r.name === name && r.text === text); }
  };
}
function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: url.includes('localhost') ? false : { rejectUnauthorized: false }, max: 4 });
  return {
    kind: 'postgres',
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS reviews (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, rating INT NOT NULL,
        text TEXT NOT NULL, visible BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    },
    async list(all) {
      const q = all ? 'SELECT * FROM reviews ORDER BY id DESC LIMIT 500' : 'SELECT * FROM reviews WHERE visible ORDER BY id DESC LIMIT 200';
      return (await pool.query(q)).rows;
    },
    async add(r) {
      return (await pool.query('INSERT INTO reviews (name, role, rating, text, visible) VALUES ($1,$2,$3,$4,$5) RETURNING *', [r.name, r.role, r.rating, r.text, r.visible])).rows[0];
    },
    async setVisible(id, v) { return (await pool.query('UPDATE reviews SET visible=$2 WHERE id=$1', [id, v])).rowCount > 0; },
    async remove(id) { return (await pool.query('DELETE FROM reviews WHERE id=$1', [id])).rowCount > 0; },
    async duplicate(name, text) { return (await pool.query('SELECT 1 FROM reviews WHERE name=$1 AND text=$2 LIMIT 1', [name, text])).rowCount > 0; }
  };
}
const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : memoryStore();

/* ---------- helpers ---------- */
const clean = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const looksLikeSpam = s => /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|in|net|org|xyz|ru|cn)\b|@[a-z0-9-]+\.[a-z]{2,})/i.test(s);
const hits = new Map();   // ip -> [timestamps]
function limited(ip) {
  const now = Date.now(), hour = 3600e3, list = (hits.get(ip) || []).filter(t => now - t < 24 * hour);
  const lastHour = list.filter(t => now - t < hour).length;
  if (lastHour >= 3 || list.length >= 8) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter(t => now - t < 864e5); f.length ? hits.set(k, f) : hits.delete(k); } }, 3600e3).unref();
function isAdmin(req) {
  if (!ADMIN_KEY) return false;
  const a = Buffer.from(String(req.get('x-admin-key') || '')), b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const publicRow = r => ({ id: r.id, name: r.name, role: r.role, rating: r.rating, text: r.text, date: new Date(r.created_at).toISOString().slice(0, 10) });

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(cors({
  origin(origin, cb) { cb(null, !origin || ORIGINS.includes(origin) || ORIGINS.includes('*')); },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'x-admin-key']
}));

app.get('/health', (req, res) => res.json({ ok: true, storage: store.kind }));

app.get('/api/reviews', async (req, res) => {
  try { res.set('Cache-Control', 'public, max-age=15'); res.json((await store.list(false)).map(publicRow)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'Could not load reviews.' }); }
});

app.post('/api/reviews', async (req, res) => {
  try {
    const b = req.body || {};
    if (clean(b.website)) return res.json({ ok: true, visible: false });          // honeypot: bots fill this
    const name = clean(b.name).slice(0, 60), text = clean(b.text).slice(0, 600), role = ROLES.includes(b.role) ? b.role : 'Visitor';
    const rating = Math.round(Number(b.rating));
    if (!name) return res.status(400).json({ error: 'Please add your name.' });
    if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Please choose 1 to 5 stars.' });
    if (text.length < 10) return res.status(400).json({ error: 'Please write at least 10 characters.' });
    if (looksLikeSpam(name) || looksLikeSpam(text)) return res.status(400).json({ error: 'Please leave out web links and email addresses.' });
    if (limited(req.ip)) return res.status(429).json({ error: 'Too many reviews from this device. Please try again later.' });
    if (await store.duplicate(name, text)) return res.json({ ok: true, visible: AUTO_APPROVE });
    await store.add({ name, role, rating, text, visible: AUTO_APPROVE });
    res.status(201).json({ ok: true, visible: AUTO_APPROVE });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not save your review. Please try again.' }); }
});

/* ---------- admin ---------- */
const guard = (req, res, next) => {
  if (!ADMIN_KEY) return res.status(503).json({ error: 'Admin is off: set ADMIN_KEY.' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'Wrong key.' });
  next();
};
app.get('/api/admin/reviews', guard, async (req, res) => res.json(await store.list(true)));
app.post('/api/admin/reviews/:id/visible', guard, async (req, res) => {
  const ok = await store.setVisible(parseInt(req.params.id, 10), !!(req.body || {}).visible); res.status(ok ? 200 : 404).json({ ok });
});
app.delete('/api/admin/reviews/:id', guard, async (req, res) => {
  const ok = await store.remove(parseInt(req.params.id, 10)); res.status(ok ? 200 : 404).json({ ok });
});
app.get('/admin', (req, res) => {
  res.set('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reviews admin</title>
<style>body{font:16px system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px}input,button{font:inherit;padding:8px 12px}.r{border:2px solid #000;padding:12px;margin:12px 0}.h{opacity:.5}small{color:#555}button{cursor:pointer}</style></head><body>
<h1>Reviews admin</h1><p><input id="k" type="password" placeholder="Admin key"> <button id="go">Load</button></p><div id="out"></div>
<script>
const out=document.getElementById('out');let key='';
async function api(path,opt){const r=await fetch(path,Object.assign({headers:{'x-admin-key':key,'Content-Type':'application/json'}},opt));return r.json()}
async function load(){const d=await api('/api/admin/reviews');out.textContent='';if(!Array.isArray(d)){out.textContent=d.error||'Error';return}
if(!d.length)out.textContent='No reviews yet.';
d.forEach(r=>{const el=document.createElement('div');el.className='r'+(r.visible?'':' h');
const t=document.createElement('b');t.textContent=r.name+' · '+'★'.repeat(r.rating)+' · '+r.role;
const p=document.createElement('p');p.textContent=r.text;const s=document.createElement('small');s.textContent=new Date(r.created_at).toLocaleString()+(r.visible?' · shown':' · hidden');
const b1=document.createElement('button');b1.textContent=r.visible?'Hide':'Show';b1.onclick=async()=>{await api('/api/admin/reviews/'+r.id+'/visible',{method:'POST',body:JSON.stringify({visible:!r.visible})});load()};
const b2=document.createElement('button');b2.textContent='Delete';b2.style.marginLeft='8px';b2.onclick=async()=>{if(b2.dataset.s){await api('/api/admin/reviews/'+r.id,{method:'DELETE'});load()}else{b2.dataset.s=1;b2.textContent='Click again to delete'}};
el.append(t,p,s,document.createElement('br'),b1,b2);out.appendChild(el)})}
document.getElementById('go').onclick=()=>{key=document.getElementById('k').value;load()};
</script></body></html>`);
});

store.init().then(() => {
  if (store.kind === 'memory') console.warn('WARNING: no DATABASE_URL, using memory storage. Reviews are lost on restart.');
  if (!ADMIN_KEY) console.warn('NOTE: ADMIN_KEY not set, the admin page is switched off.');
  app.listen(PORT, () => console.log(`Reviews API on :${PORT} (${store.kind}, auto-approve ${AUTO_APPROVE}, origins ${ORIGINS.join(', ')})`));
}).catch(e => { console.error('Database error:', e.message); process.exit(1); });
