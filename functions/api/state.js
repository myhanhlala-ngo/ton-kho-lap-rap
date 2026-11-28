// Cloudflare Pages Function – shared data for the "재고 실사 대사 보고서" page (index.html)
//
// GET  /api/state?doc=<id>&since=<rev>  -> { rows:[{k,v,rev,deleted}], rev, needKey }
// POST /api/state  { doc, puts:[{k,v,base}], dels:[{k,base}], key? }   (edit key also in header X-Edit-Key)
//      -> { ok:[{k,rev,del?}], conflicts:[{k,v,rev,deleted}] }
//      a put/del is accepted only if the stored revision of that key is still `base` (else -> conflict, the page merges)
//
// Needs a D1 database bound to the Pages project as  DB.
// Optional: an environment variable EDIT_KEY – when set, saving requires that code (viewing stays open).
const H = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: H });

async function init(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS app_state (doc TEXT NOT NULL, k TEXT NOT NULL, v TEXT, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (doc, k))'),
    db.prepare('CREATE INDEX IF NOT EXISTS app_state_rev ON app_state (doc, rev)'),
    db.prepare('CREATE TABLE IF NOT EXISTS app_rev (doc TEXT PRIMARY KEY, rev INTEGER NOT NULL)'),
  ]);
}
async function nextRev(db, doc) {
  await db.prepare('INSERT OR IGNORE INTO app_rev (doc, rev) VALUES (?, 0)').bind(doc).run();
  const r = await db.prepare('UPDATE app_rev SET rev = rev + 1 WHERE doc = ? RETURNING rev').bind(doc).first();
  return r.rev;
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: 'NO_DB' }, 503);
  const u = new URL(request.url), doc = u.searchParams.get('doc') || 'default', since = +(u.searchParams.get('since') || 0) || 0;
  await init(env.DB);
  const { results } = await env.DB.prepare('SELECT k, v, rev, deleted FROM app_state WHERE doc = ? AND rev > ? ORDER BY rev').bind(doc, since).all();
  const top = await env.DB.prepare('SELECT rev FROM app_rev WHERE doc = ?').bind(doc).first();
  return json({ rows: results.map(r => ({ k: r.k, v: r.deleted ? null : r.v, rev: r.rev, deleted: r.deleted ? 1 : 0 })), rev: top ? top.rev : 0, needKey: !!env.EDIT_KEY });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: 'NO_DB' }, 503);
  let b; try { b = JSON.parse(await request.text()); } catch (e) { return json({ error: 'BAD_JSON' }, 400); }
  const key = request.headers.get('X-Edit-Key') || (b && b.key) || '';
  if (env.EDIT_KEY && key !== env.EDIT_KEY) return json({ error: 'KEY' }, 401);
  const db = env.DB, doc = String((b && b.doc) || 'default');
  await init(db);
  const ok = [], conflicts = [];
  const cur = async k => db.prepare('SELECT v, rev, deleted FROM app_state WHERE doc = ? AND k = ?').bind(doc, k).first();
  for (const p of (b.puts || [])) {
    if (!p || typeof p.k !== 'string' || typeof p.v !== 'string') continue;
    const base = +p.base || 0, c = await cur(p.k);
    if (c && !c.deleted && p.k.startsWith('m:') && c.v) { // a page with an older build (old tab still open) must not overwrite data saved by a newer build
      const av = (x) => { try { return +JSON.parse(x).appv || 0; } catch (e) { return 0; } };
      if (av(c.v) > av(p.v)) { conflicts.push({ k: p.k, v: c.v, rev: c.rev, deleted: 0, old: 1 }); continue; } }
    if (c && c.rev !== base && !(c.deleted && base === 0)) { conflicts.push({ k: p.k, v: c.deleted ? null : c.v, rev: c.rev, deleted: c.deleted ? 1 : 0 }); continue; }
    const rev = await nextRev(db, doc);
    // conditional write: still at the revision we checked (protects against a simultaneous save)
    const res = c
      ? await db.prepare('UPDATE app_state SET v = ?, rev = ?, deleted = 0 WHERE doc = ? AND k = ? AND rev = ?').bind(p.v, rev, doc, p.k, c.rev).run()
      : await db.prepare('INSERT OR IGNORE INTO app_state (doc, k, v, rev, deleted) VALUES (?, ?, ?, ?, 0)').bind(doc, p.k, p.v, rev).run();
    if (!res.meta.changes) { const c2 = await cur(p.k); conflicts.push({ k: p.k, v: c2 && !c2.deleted ? c2.v : null, rev: c2 ? c2.rev : 0, deleted: c2 && c2.deleted ? 1 : 0 }); continue; }
    ok.push({ k: p.k, rev });
  }
  for (const d of (b.dels || [])) {
    if (!d || typeof d.k !== 'string') continue;
    const base = +d.base || 0, c = await cur(d.k);
    if (!c || c.deleted) { ok.push({ k: d.k, rev: c ? c.rev : 0, del: 1 }); continue; }
    if (c.rev !== base) { conflicts.push({ k: d.k, v: c.v, rev: c.rev, deleted: 0 }); continue; }
    const rev = await nextRev(db, doc);
    const res = await db.prepare('UPDATE app_state SET v = NULL, deleted = 1, rev = ? WHERE doc = ? AND k = ? AND rev = ?').bind(rev, doc, d.k, c.rev).run();
    if (!res.meta.changes) { const c2 = await cur(d.k); conflicts.push({ k: d.k, v: c2 && !c2.deleted ? c2.v : null, rev: c2 ? c2.rev : 0, deleted: c2 && c2.deleted ? 1 : 0 }); continue; }
    ok.push({ k: d.k, rev, del: 1 });
  }
  return json({ ok, conflicts });
}
