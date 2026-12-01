// Prompt Arena – zelf te hosten server
// Geen externe packages nodig: alleen Node.js 22.5 of nieuwer (ingebouwde http en SQLite).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------- Configuratie (via omgevingsvariabelen) ----------
const PORT = +(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
// Header met de unieke login (UPN / e-mail) die de SSO-proxy meestuurt.
// Standaard: Azure App Service Authentication ("Easy Auth") met Microsoft Entra ID.
const ID_HEADER = (process.env.AUTH_HEADER_ID || 'x-ms-client-principal-name').toLowerCase();
// Optionele header met de weergavenaam. Leeg = naam uit X-MS-CLIENT-PRINCIPAL of uit de login.
const NAME_HEADER = (process.env.AUTH_HEADER_NAME || '').toLowerCase();
const ADMINS = new Set((process.env.ADMINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const DEV_USER = process.env.DEV_USER || ''; // ALLEEN voor lokaal testen
const SECRET = process.env.ID_SALT || 'prompt-arena'; // maakt interne gebruikers-id's onherleidbaar
const MAX_BODY = 64 * 1024;

if (DEV_USER) console.warn('[LET OP] DEV_USER staat aan: iedereen is "' + DEV_USER + '". Nooit in productie gebruiken.');
if (!process.env.ID_SALT) console.warn('[LET OP] Stel ID_SALT in op een geheime, willekeurige waarde.');

// ---------- Database ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'arena.sqlite'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(col TEXT NOT NULL, id TEXT NOT NULL, uid TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(col,id));
CREATE TABLE IF NOT EXISTS users(uid TEXT PRIMARY KEY, name TEXT, team TEXT, ts INTEGER);`);
const q = {
  all: db.prepare('SELECT col,id,uid,ts,data FROM docs'),
  get: db.prepare('SELECT col,id,uid,ts,data FROM docs WHERE col=? AND id=?'),
  put: db.prepare('INSERT INTO docs(col,id,uid,ts,data) VALUES(?,?,?,?,?) ON CONFLICT(col,id) DO UPDATE SET ts=excluded.ts,data=excluded.data'),
  ins: db.prepare('INSERT OR IGNORE INTO docs(col,id,uid,ts,data) VALUES(?,?,?,?,?)'),
  del: db.prepare('DELETE FROM docs WHERE col=? AND id=?'),
  delRef: db.prepare("DELETE FROM docs WHERE col=? AND json_extract(data,?)=?"),
  users: db.prepare('SELECT uid,name,team FROM users'),
  user: db.prepare('INSERT INTO users(uid,name,ts) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET name=excluded.name'),
  team: db.prepare('UPDATE users SET team=?, ts=? WHERE uid=?'),
};
let rev = Date.now(); // verandert bij elke wijziging; clients pollen hierop

// Lege arena? Dan drie voorbeeldprompts, zodat niemand op een leeg scherm begint.
// Uitzetten met SEED_EXAMPLES=false. Een beheerder kan ze later verwijderen.
if (process.env.SEED_EXAMPLES !== 'false' && !db.prepare('SELECT 1 FROM docs LIMIT 1').get()) {
  const ex = [
    { title: 'Schadedossier in 5 punten', cat: 'Samenvatten', purpose: 'Een dossier overdragen aan een collega', result: 'Een overzicht van een halve pagina waarmee de collega direct verder kan',
      text: 'Je bent een ervaren schadebehandelaar bij een verzekeraar. Vat het dossier hieronder samen in maximaal 5 bullets voor een collega die het overneemt. Noem: wat er gebeurd is, de stand van zaken, openstaande acties met deadline, afspraken met de klant en aandachtspunten. Schrijf zakelijk en helder.\n\n[PLAK HIER HET GEANONIMISEERDE DOSSIER]' },
    { title: 'Begrijpelijke uitleg bij een afwijzing', cat: 'Klantmail & brieven', purpose: 'Klant laten weten dat een claim niet vergoed wordt', result: 'Een korte, warme e-mail die minder vervolgvragen oplevert',
      text: 'Je bent een klantvriendelijke medewerker van een coöperatieve verzekeraar. Schrijf een e-mail aan [KLANTNAAM] waarin je uitlegt dat de schade aan [OMSCHRIJVING SCHADE] niet vergoed wordt omdat [REDEN UIT DE POLISVOORWAARDEN]. Toon: empathisch, eerlijk en op B1-niveau. Begin met begrip, leg de reden in maximaal 3 zinnen uit en sluit af met wat de klant nog wél kan doen.' },
    { title: 'Actielijst uit vergadernotities', cat: 'Interne communicatie', purpose: 'Na een overleg snel de afspraken rondsturen', result: 'Een overzichtelijke actielijst die je direct kunt mailen',
      text: 'Zet de aantekeningen hieronder om in een tabel met de kolommen Actie, Eigenaar en Deadline. Voeg eronder maximaal 3 besluiten toe. Staat er geen eigenaar of deadline bij, schrijf dan [NOG BEPALEN].\n\n[PLAK HIER JE AANTEKENINGEN]' },
  ];
  ex.forEach((p, i) => q.ins.run('prompts', 'voorbeeld-' + (i + 1), 'voorbeeld', Date.now() - (3 - i) * 6e4, JSON.stringify({ ...p, battle: '', req: '', wk: '' })));
}

// ---------- Hulpfuncties ----------
const wkKey = d => { const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day); const y = t.getUTCFullYear(); const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7); return y + '-W' + String(w).padStart(2, '0'); };
const curWk = () => wkKey(new Date());
const nextWk = () => wkKey(new Date(Date.now() + 7 * 864e5));
const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const TEAMS = ['Klantcontact', 'Schade', 'Particulier', 'Zakelijk', 'Agrarisch', 'Advies & verkoop', 'HR', 'Marketing & communicatie', 'Finance', 'IT & data', 'Management', 'Overig'];
const CATS = ['Samenvatten', 'Klantmail & brieven', 'Schadebehandeling', 'Polis & advies', 'Analyse', 'Interne communicatie', 'Leren & uitleggen', 'Overig'];
const PII = [/[\w.+-]+@[\w-]+\.[a-z]{2,}/i, /\bNL\d{2}\s?[A-Z]{4}(\s?\d){10}\b/i, /\b\d{9}\b/, /(\b06|\+316)[\s-]?\d{8}\b/, /\b\d{4}\s?[A-Z]{2}\s+\d+/];
class Bad extends Error { constructor(m, s = 400) { super(m); this.status = s; } }

function identify(req) {
  let login = DEV_USER || req.headers[ID_HEADER];
  if (!login) return null;
  login = String(login).trim().toLowerCase();
  let name = NAME_HEADER ? req.headers[NAME_HEADER] : '';
  if (!name && req.headers['x-ms-client-principal']) {
    try {
      const p = JSON.parse(Buffer.from(req.headers['x-ms-client-principal'], 'base64').toString('utf8'));
      const c = (p.claims || []).find(c => c.typ === 'name' || c.typ === 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name');
      if (c) name = c.val;
    } catch { /* negeren */ }
  }
  if (!name) name = login.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const uid = crypto.createHmac('sha256', SECRET).update(login).digest('hex').slice(0, 20);
  q.user.run(uid, str(String(name), 80), Date.now());
  return { uid, name, admin: ADMINS.has(login) };
}

function state() {
  const out = { rev, prompts: [], reviews: [], tries: [], thanks: [], requests: [], ideas: [], ideavotes: [], users: {} };
  for (const r of q.all.all()) if (out[r.col]) out[r.col].push({ ...JSON.parse(r.data), id: r.id, uid: r.uid, ts: r.ts });
  for (const u of q.users.all()) out.users[u.uid] = { name: u.name || '', team: u.team || '' };
  return out;
}
const exists = (col, id) => !!q.get.get(col, String(id || ''));
const ownerOf = (col, id) => (q.get.get(col, String(id || '')) || {}).uid;

// Per collectie: welke velden mogen erin, en welk document-id.
function create(col, b, u) {
  const now = Date.now(), wk = curWk();
  let id, data, upsert = false;
  switch (col) {
    case 'prompts': {
      data = { title: str(b.title, 90), cat: CATS.includes(b.cat) ? b.cat : 'Overig', purpose: str(b.purpose, 200), text: str(b.text, 6000), result: str(b.result, 400), battle: b.battle ? wk : '', req: exists('requests', b.req) ? String(b.req) : '' };
      if (data.title.length < 4 || data.purpose.length < 4 || data.text.length < 20 || data.result.length < 4) throw new Bad('Vul titel, doel, prompt en resultaat in.');
      if (PII.some(r => r.test(data.text + ' ' + data.result))) throw new Bad('De prompt lijkt persoonsgegevens te bevatten.');
      id = newId(); break;
    }
    case 'reviews': {
      const pid = String(b.pid || ''), stars = Math.round(+b.stars);
      if (!exists('prompts', pid)) throw new Bad('Prompt bestaat niet.');
      if (ownerOf('prompts', pid) === u.uid) throw new Bad('Je eigen prompt kun je niet beoordelen.');
      if (!(stars >= 1 && stars <= 5)) throw new Bad('Kies 1 tot 5 sterren.');
      data = { pid, stars, good: str(b.good, 500), better: str(b.better, 500) };
      if (!data.good && !data.better) throw new Bad('Schrijf wat goed werkt of wat beter kan.');
      id = pid + '__' + u.uid; upsert = true; break;
    }
    case 'tries': {
      const pid = String(b.pid || '');
      if (!exists('prompts', pid) || ownerOf('prompts', pid) === u.uid) throw new Bad('Niet mogelijk.');
      data = { pid }; id = pid + '__' + u.uid; break;
    }
    case 'thanks': {
      const rid = String(b.rid || '');
      if (!exists('reviews', rid) || ownerOf('reviews', rid) === u.uid) throw new Bad('Niet mogelijk.');
      data = { rid }; id = rid + '__' + u.uid; break;
    }
    case 'requests': {
      data = { text: str(b.text, 200) }; if (data.text.length < 8) throw new Bad('Beschrijf je vraag iets uitgebreider.');
      if (PII.some(r => r.test(data.text))) throw new Bad('Haal de persoonsgegevens uit je vraag.');
      id = newId(); break;
    }
    case 'ideas': {
      data = { text: str(b.text, 160), for: nextWk() }; if (data.text.length < 8) throw new Bad('Beschrijf de uitdaging iets uitgebreider.');
      id = newId(); break;
    }
    case 'ideavotes': {
      const iid = String(b.iid || ''); if (!exists('ideas', iid)) throw new Bad('Voorstel bestaat niet.');
      data = { iid }; id = iid + '__' + u.uid; break;
    }
    default: throw new Bad('Onbekend onderdeel.', 404);
  }
  data.wk = wk;
  (upsert ? q.put : q.ins).run(col, id, u.uid, now, JSON.stringify(data));
  rev = Date.now();
  return { id };
}

function remove(col, id, u) {
  const row = q.get.get(col, id);
  if (!row) return;
  if (row.uid !== u.uid && !u.admin) throw new Bad('Alleen de maker of een beheerder kan dit verwijderen.', 403);
  db.exec('BEGIN');
  try {
    q.del.run(col, id);
    if (col === 'prompts') { // ook bijbehorende reacties en pogingen opruimen
      for (const r of q.all.all().filter(r => r.col === 'reviews' && JSON.parse(r.data).pid === id)) { q.del.run('reviews', r.id); q.delRef.run('thanks', '$.rid', r.id); }
      q.delRef.run('tries', '$.pid', id);
    }
    if (col === 'reviews') q.delRef.run('thanks', '$.rid', id);
    if (col === 'ideas') q.delRef.run('ideavotes', '$.iid', id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  rev = Date.now();
}

// ---------- HTTP ----------
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store',
};
const INDEX = path.join(__dirname, 'public', 'index.html');
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': type });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((ok, fail) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { fail(new Bad('Te groot.', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(new Bad('Ongeldige gegevens.')); } });
    req.on('error', fail);
  });
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/health') return send(res, 200, { ok: true });
    const u = identify(req);
    if (!u) return send(res, 401, { error: 'Niet ingelogd. Deze app hoort achter de Univé-inlog (SSO) te staan.' });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Niet gevonden' });
    // Wijzigingen alleen vanaf de eigen pagina (blokkeert verzoeken van andere sites)
    if (req.method !== 'GET' && req.headers['x-arena'] !== '1') throw new Bad('Ongeldig verzoek.', 403);
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    if (req.method === 'GET' && parts[1] === 'me') return send(res, 200, { uid: u.uid, name: u.name, admin: u.admin });
    if (req.method === 'GET' && parts[1] === 'rev') return send(res, 200, { rev });
    if (req.method === 'GET' && parts[1] === 'state') return send(res, 200, state());
    if (req.method === 'GET' && parts[1] === 'export') { if (!u.admin) throw new Bad('Alleen voor beheerders.', 403); return send(res, 200, state()); }
    if (req.method === 'POST' && parts[1] === 'team') {
      const b = await readBody(req); if (!TEAMS.includes(b.team)) throw new Bad('Onbekend team.');
      q.team.run(b.team, Date.now(), u.uid); rev = Date.now(); return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts.length === 2) return send(res, 200, create(parts[1], await readBody(req), u));
    if (req.method === 'DELETE' && parts.length === 3) { remove(parts[1], decodeURIComponent(parts[2]), u); return send(res, 200, { ok: true }); }
    send(res, 404, { error: 'Niet gevonden' });
  } catch (e) {
    if (e instanceof Bad) return send(res, e.status, { error: e.message });
    console.error(e); send(res, 500, { error: 'Er ging iets mis op de server.' });
  }
}).listen(PORT, () => console.log('Prompt Arena draait op poort ' + PORT));
