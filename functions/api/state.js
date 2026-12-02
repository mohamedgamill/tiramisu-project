// تخزين بيانات المخزون في قاعدة بيانات Cloudflare D1 (الربط باسم DB).
// كل البيانات محفوظة في صف واحد، ومعاها رقم نسخة (version)
// علشان لو جهازين عدّلوا في نفس الوقت، محدش يمسح شغل التاني.
//
// خامات مشتركة مع موقع جيميز (الربط باسم JIMMY = قاعدة بيانات جيميز):
// اللبن والبيض والسكر ليهم رصيد واحد. أي تغيير في رصيدهم هنا بيتبعت لجيميز
// كـ "فرق" (مثلاً -20 مل لبن) في جدول inbox عندهم، والتغييرات اللي جاية من جيميز
// بتستنى في جدول inbox هنا، وبتظهر فوق الرصيد المحفوظ وتندمج فيه مع أول حفظ.

const MAX_BYTES = 900_000;
const SHARED = [            // [id هنا في التيراميسو, id في جيميز]
  ['milk', 'milk'],
  ['yolks', 'eggs'],
  ['sugar', 'sugar'],
];
let tableReady = false;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
const r2 = n => Math.round(n * 100) / 100;

async function ensureTable(env) {
  if (tableReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS app_state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       data TEXT NOT NULL,
       version INTEGER NOT NULL,
       updated_at TEXT NOT NULL
     )`
  ).run();
  for (const col of ['tok TEXT', 'ext INTEGER NOT NULL DEFAULT 0']) {
    try { await env.DB.prepare('ALTER TABLE app_state ADD COLUMN ' + col).run(); } catch (e) { /* موجود */ }
  }
  const inbox = 'CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, deltas TEXT NOT NULL, src TEXT, ts INTEGER)';
  await env.DB.prepare(inbox).run();
  if (env.JIMMY) await env.JIMMY.prepare(inbox).run();
  tableReady = true;
}

async function load(db) {
  const row = await db.prepare('SELECT data, version, ext FROM app_state WHERE id = 1').first();
  const { results } = await db.prepare('SELECT id, deltas FROM inbox ORDER BY id').all();
  const entries = results.map(r => ({ id: r.id, deltas: JSON.parse(r.deltas) }));
  const ext = Math.max(row ? row.ext || 0 : 0, ...entries.map(e => e.id), 0);
  return { row, entries, ext };
}

function sum(entries) {
  const out = {};
  entries.forEach(e => Object.entries(e.deltas).forEach(([k, v]) => { out[k] = (out[k] || 0) + v; }));
  return out;
}
function addStock(state, deltas) {
  Object.entries(deltas).forEach(([id, d]) => {
    const item = state.items.find(x => x.id === id);
    if (item && d) item.stock = r2(item.stock + d);
  });
  return state;
}
const overlay = ({ row, entries }) => addStock(JSON.parse(row.data), sum(entries));

function view(cur) {
  return cur.row ? { state: overlay(cur), version: cur.row.version, ext: cur.ext } : { state: null, version: 0, ext: cur.ext };
}

export async function onRequestGet({ env }) {
  if (!env.DB) return json({ error: 'db_missing' }, 503);
  await ensureTable(env);
  return json(view(await load(env.DB)));
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) return json({ error: 'db_missing' }, 503);
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return json({ error: 'bad_request' }, 400);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }

  const { state, version } = body || {};
  if (!state || !Array.isArray(state.items) || !Array.isArray(state.history) ||
      typeof state.totalProduced !== 'number' || !Number.isInteger(version) || version < 0) {
    return json({ error: 'bad_request' }, 400);
  }

  await ensureTable(env);
  const now = new Date().toISOString();
  const cur = await load(env.DB);
  // جهاز تاني حفظ قبلنا: نرجّع آخر بيانات علشان الجهاز ده يتحدّث.
  const conflict = () => json({ error: 'conflict', ...view(cur) }, 409);

  if (!cur.row) {
    if (version !== 0) return conflict();
    const res = await env.DB.prepare(
      'INSERT OR IGNORE INTO app_state (id, data, version, updated_at, ext) VALUES (1, ?, 1, ?, 0)'
    ).bind(JSON.stringify(state), now).run();
    return res.meta.changes === 1 ? json({ version: 1, ext: 0, applied: {} }) : conflict();
  }
  if (cur.row.version !== version) return conflict();

  // الجهاز ده شاف: البيانات المحفوظة + تغييرات جيميز لحد رقم ext اللي اتبعتله.
  const seenExt = Number.isInteger(body.ext) ? body.ext : cur.ext;
  const seen = sum(cur.entries.filter(e => e.id <= seenExt));
  const later = sum(cur.entries.filter(e => e.id > seenExt));
  const stored = JSON.parse(cur.row.data);

  // تغييرات الخامات المشتركة اللي اتعملت هنا -> تتبعت لجيميز
  const out = {};
  for (const [tid, jid] of SHARED) {
    const before = stored.items.find(x => x.id === tid), after = state.items.find(x => x.id === tid);
    if (!before || !after) continue;
    const d = r2(after.stock - (before.stock + (seen[tid] || 0)));
    if (d) out[jid] = d;
  }

  addStock(state, later);
  const data = JSON.stringify(state);
  if (data.length > MAX_BYTES) return json({ error: 'too_large' }, 413);
  const tok = crypto.randomUUID();
  const [upd] = await env.DB.batch([
    env.DB.prepare(
      'UPDATE app_state SET data = ?, version = version + 1, updated_at = ?, tok = ?, ext = ? WHERE id = 1 AND version = ?'
    ).bind(data, now, tok, cur.ext, version),
    env.DB.prepare('DELETE FROM inbox WHERE id <= ? AND (SELECT tok FROM app_state WHERE id = 1) = ?').bind(cur.ext, tok),
  ]);
  if (upd.meta.changes !== 1) return conflict();

  if (Object.keys(out).length && env.JIMMY) {
    const ins = env.JIMMY.prepare('INSERT INTO inbox (deltas, src, ts) VALUES (?, ?, ?)').bind(JSON.stringify(out), 'tiramisu', Date.now());
    try { await ins.run(); } catch (e) { try { await ins.run(); } catch (e2) { console.error('jimmy sync failed', e2, out); } }
  }
  return json({ version: version + 1, ext: cur.ext, applied: later });
}
