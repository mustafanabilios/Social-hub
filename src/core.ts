// Shared types, helpers, data access and the scheduler.
import { publishTarget, checkTarget, refreshIfNeeded, fetchStats } from './platforms';
import { putMedia, deleteMedia } from './storage';

export interface Env {
  DB: D1Database;
  MEDIA?: R2Bucket;
  MEDIA_KV?: KVNamespace;
  ASSETS: Fetcher;
  ADMIN_PASSWORD?: string;
  [key: string]: unknown;
}

export interface MediaItem { key: string; type: 'image' | 'video'; mime: string; size: number }
export interface Channel {
  id: string; project_id: string; platform: string; account_id: string;
  username: string | null; display_name: string | null; avatar: string | null;
  access_token: string | null; refresh_token: string | null; expires_at: number | null;
  meta: string; created_at: number;
}
export interface Post {
  id: string; project_id: string; text: string; media: string; options: string;
  scheduled_at: number | null; status: string; created_at: number;
}
export interface Target {
  id: string; post_id: string; channel_id: string; status: string; state: string;
  external_id: string | null; url: string | null; error: string | null; published_at: number | null;
}
export interface PublishResult {
  status: 'published' | 'processing' | 'failed' | 'needs_action';
  external_id?: string; url?: string; error?: string; state?: unknown;
}

export const now = () => Math.floor(Date.now() / 1000);
export const uid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
export const parse = <T = any>(s: string | null | undefined, d: T): T => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}
export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

export async function getSetting(env: Env, key: string) {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first<{ value: string }>();
  return r?.value ?? null;
}
export async function setSetting(env: Env, key: string, value: string) {
  await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key, value).run();
}
export async function secretSetting(env: Env, key: string) {
  let v = await getSetting(env, key);
  if (!v) {
    const b = new Uint8Array(32); crypto.getRandomValues(b);
    v = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    await setSetting(env, key, v);
  }
  return v;
}
export async function baseUrl(env: Env) { return (await getSetting(env, 'base_url')) || ''; }
export const mediaUrl = (base: string, key: string) => `${base}/m/${key}`;

// ---------- Projects ----------
export async function listProjects(env: Env) {
  const { results } = await env.DB.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM channels c WHERE c.project_id=p.id) AS channel_count,
      (SELECT MIN(scheduled_at) FROM posts x WHERE x.project_id=p.id AND x.status='scheduled') AS next_post_at,
      (SELECT COUNT(*) FROM posts x WHERE x.project_id=p.id AND x.status='scheduled') AS scheduled_count,
      (SELECT COUNT(*) FROM posts x WHERE x.project_id=p.id AND x.status IN ('failed','partial','needs_action')) AS attention_count
    FROM projects p ORDER BY p.created_at`).all();
  const chans = await env.DB.prepare('SELECT project_id, platform FROM channels').all<{ project_id: string; platform: string }>();
  return results.map((p: any) => ({ ...p, platforms: [...new Set(chans.results.filter(c => c.project_id === p.id).map(c => c.platform))] }));
}
export async function createProject(env: Env, b: { name: string; color?: string; app_store_url?: string; icon_url?: string }) {
  if (!b.name?.trim()) throw new HttpError(400, 'اسم المشروع مطلوب');
  const id = uid();
  await env.DB.prepare('INSERT INTO projects(id,name,color,app_store_url,icon_url,created_at) VALUES(?,?,?,?,?,?)')
    .bind(id, b.name.trim(), b.color || '#0A84FF', b.app_store_url || null, b.icon_url || null, now()).run();
  return { id, name: b.name.trim() };
}
export async function updateProject(env: Env, id: string, b: any) {
  const p = await env.DB.prepare('SELECT * FROM projects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'المشروع غير موجود');
  await env.DB.prepare('UPDATE projects SET name=?, color=?, app_store_url=?, icon_url=? WHERE id=?')
    .bind(b.name ?? p.name, b.color ?? p.color, b.app_store_url ?? p.app_store_url, b.icon_url ?? p.icon_url, id).run();
}
export async function deleteProject(env: Env, id: string) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM post_targets WHERE post_id IN (SELECT id FROM posts WHERE project_id=?)').bind(id),
    env.DB.prepare('DELETE FROM posts WHERE project_id=?').bind(id),
    env.DB.prepare('DELETE FROM stats WHERE channel_id IN (SELECT id FROM channels WHERE project_id=?)').bind(id),
    env.DB.prepare('DELETE FROM channels WHERE project_id=?').bind(id),
    env.DB.prepare('DELETE FROM projects WHERE id=?').bind(id),
  ]);
}

// ---------- Channels ----------
export function publicChannel(c: Channel) {
  const { access_token, refresh_token, ...rest } = c;
  return { ...rest, meta: parse(c.meta, {}), connected: !!access_token || c.platform === 'reddit' };
}
export async function listChannels(env: Env, projectId?: string) {
  const q = projectId
    ? env.DB.prepare('SELECT * FROM channels WHERE project_id=? ORDER BY platform').bind(projectId)
    : env.DB.prepare('SELECT * FROM channels ORDER BY project_id, platform');
  return (await q.all<Channel>()).results.map(publicChannel);
}
export async function getChannel(env: Env, id: string) {
  return env.DB.prepare('SELECT * FROM channels WHERE id=?').bind(id).first<Channel>();
}
export async function upsertChannel(env: Env, c: Partial<Channel> & { project_id: string; platform: string; account_id: string }) {
  const existing = await env.DB.prepare('SELECT id, meta FROM channels WHERE project_id=? AND platform=? AND account_id=?')
    .bind(c.project_id, c.platform, c.account_id).first<{ id: string; meta: string }>();
  if (existing) {
    await env.DB.prepare(`UPDATE channels SET username=?, display_name=?, avatar=?, access_token=?, refresh_token=COALESCE(?, refresh_token), expires_at=?, meta=? WHERE id=?`)
      .bind(c.username ?? null, c.display_name ?? null, c.avatar ?? null, c.access_token ?? null, c.refresh_token ?? null, c.expires_at ?? null,
        JSON.stringify({ ...parse(existing.meta, {}), ...parse(c.meta, {}) }), existing.id).run();
    return existing.id;
  }
  const id = uid();
  await env.DB.prepare(`INSERT INTO channels(id,project_id,platform,account_id,username,display_name,avatar,access_token,refresh_token,expires_at,meta,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, c.project_id, c.platform, c.account_id, c.username ?? null, c.display_name ?? null,
    c.avatar ?? null, c.access_token ?? null, c.refresh_token ?? null, c.expires_at ?? null, c.meta || '{}', now()).run();
  return id;
}
export async function saveTokens(env: Env, id: string, t: { access_token: string; refresh_token?: string | null; expires_at?: number | null }) {
  await env.DB.prepare('UPDATE channels SET access_token=?, refresh_token=COALESCE(?, refresh_token), expires_at=? WHERE id=?')
    .bind(t.access_token, t.refresh_token ?? null, t.expires_at ?? null, id).run();
}
export async function addReddit(env: Env, b: { project_id: string; subreddit: string }) {
  const sub = (b.subreddit || '').replace(/^\/?r\//i, '').trim();
  if (!sub) throw new HttpError(400, 'اكتب اسم الـ subreddit');
  return upsertChannel(env, { project_id: b.project_id, platform: 'reddit', account_id: sub.toLowerCase(), username: 'r/' + sub, display_name: 'r/' + sub });
}
export async function updateChannel(env: Env, id: string, b: { meta?: Record<string, unknown>; project_id?: string }) {
  const c = await getChannel(env, id);
  if (!c) throw new HttpError(404, 'القناة غير موجودة');
  await env.DB.prepare('UPDATE channels SET meta=?, project_id=? WHERE id=?')
    .bind(JSON.stringify({ ...parse(c.meta, {}), ...(b.meta || {}) }), b.project_id || c.project_id, id).run();
}
export async function deleteChannel(env: Env, id: string) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM post_targets WHERE channel_id=? AND status IN ('pending','processing')").bind(id),
    env.DB.prepare('DELETE FROM stats WHERE channel_id=?').bind(id),
    env.DB.prepare('DELETE FROM channels WHERE id=?').bind(id),
  ]);
}

// ---------- Media ----------
export async function storeMedia(env: Env, body: ReadableStream | ArrayBuffer, mime: string, size: number, name = '') {
  const type: 'image' | 'video' = mime.startsWith('video/') ? 'video' : 'image';
  if (!/^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime))$/.test(mime)) throw new HttpError(400, 'نوع الملف غير مدعوم (JPG/PNG/WEBP/MP4/MOV)');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov' }[mime];
  const key = `${crypto.randomUUID()}.${ext}`;
  const realSize = (await putMedia(env, key, body, mime)) || size;
  await env.DB.prepare('INSERT INTO media(key,type,mime,size,name,created_at) VALUES(?,?,?,?,?,?)').bind(key, type, mime, realSize, name, now()).run();
  return { key, type, mime, size: realSize, url: mediaUrl(await baseUrl(env), key) };
}
export async function mediaFromUrl(env: Env, url: string) {
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new HttpError(400, `تعذر تحميل الملف (${r.status})`);
  const mime = (r.headers.get('content-type') || '').split(';')[0].trim();
  const size = Number(r.headers.get('content-length') || 0);
  if (size > 0) {
    const fixed = new FixedLengthStream(size);
    r.body.pipeTo(fixed.writable);
    return storeMedia(env, fixed.readable, mime, size, url.split('/').pop() || '');
  }
  return storeMedia(env, await r.arrayBuffer(), mime, 0, url.split('/').pop() || '');
}
export async function listMedia(env: Env, limit = 60) {
  const base = await baseUrl(env);
  const { results } = await env.DB.prepare('SELECT * FROM media ORDER BY created_at DESC LIMIT ?').bind(limit).all<any>();
  return results.map(m => ({ ...m, url: mediaUrl(base, m.key) }));
}
async function resolveMedia(env: Env, keys: string[]): Promise<MediaItem[]> {
  const out: MediaItem[] = [];
  for (const k of keys || []) {
    const m = await env.DB.prepare('SELECT * FROM media WHERE key=?').bind(k).first<any>();
    if (!m) throw new HttpError(400, `الملف ${k} غير موجود`);
    out.push({ key: m.key, type: m.type, mime: m.mime, size: m.size });
  }
  return out;
}

// ---------- Posts ----------
export interface PostInput {
  project_id: string; text?: string; media?: string[]; channel_ids?: string[];
  scheduled_at?: number | null; draft?: boolean;
  options?: { youtube_title?: string; reddit_title?: string };
}
export function validateForChannel(platform: string, text: string, media: MediaItem[]): string | null {
  const videos = media.filter(m => m.type === 'video').length;
  const len = [...text].length;
  switch (platform) {
    case 'instagram': if (!media.length) return 'إنستغرام يحتاج صورة أو فيديو'; if (media.some(m => m.type === 'image' && m.mime !== 'image/jpeg')) return 'إنستغرام يقبل صور JPG فقط'; if (media.length > 10) return 'إنستغرام: حد أقصى 10 ملفات'; if (len > 2200) return 'إنستغرام: النص أطول من 2200 حرف'; break;
    case 'threads': if (len > 500) return 'ثريدز: النص أطول من 500 حرف'; if (media.length > 20) return 'ثريدز: حد أقصى 20 ملف'; if (!len && !media.length) return 'ثريدز: البوست فاضي'; break;
    case 'x': if (len > 280) return 'X: النص أطول من 280 حرف'; if (videos > 1 || (videos && media.length > 1)) return 'X: فيديو واحد فقط بدون صور'; if (media.length > 4) return 'X: حد أقصى 4 صور'; if (!len && !media.length) return 'X: البوست فاضي'; break;
    case 'youtube': if (videos !== 1 || media.length !== 1) return 'يوتيوب شورتس يحتاج فيديو واحد بالضبط'; break;
    case 'tiktok': if (videos !== 1 || media.length !== 1) return 'تيك توك يحتاج فيديو واحد بالضبط'; if (len > 2200) return 'تيك توك: النص أطول من 2200 حرف'; break;
    case 'reddit': if (!len) return 'ريديت يحتاج نص'; break;
  }
  return null;
}
export async function createPost(env: Env, b: PostInput) {
  const project = await env.DB.prepare('SELECT id FROM projects WHERE id=?').bind(b.project_id).first();
  if (!project) throw new HttpError(404, 'المشروع غير موجود');
  const text = (b.text || '').trim();
  const media = await resolveMedia(env, b.media || []);
  let channels = (await env.DB.prepare('SELECT * FROM channels WHERE project_id=?').bind(b.project_id).all<Channel>()).results;
  if (b.channel_ids?.length) channels = channels.filter(c => b.channel_ids!.includes(c.id));
  if (!channels.length) throw new HttpError(400, 'اختر قناة واحدة على الأقل من قنوات هذا المشروع');
  const errors = channels.map(c => validateForChannel(c.platform, text, media)).filter(Boolean);
  if (errors.length) throw new HttpError(400, errors.join(' • '));
  const id = uid();
  const when = b.draft ? null : (b.scheduled_at && b.scheduled_at > now() ? Math.floor(b.scheduled_at) : now());
  const status = b.draft ? 'draft' : 'scheduled';
  const stmts = [env.DB.prepare('INSERT INTO posts(id,project_id,text,media,options,scheduled_at,status,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, b.project_id, text, JSON.stringify(media.map(m => m.key)), JSON.stringify(b.options || {}), when, status, now())];
  for (const c of channels) stmts.push(env.DB.prepare('INSERT INTO post_targets(id,post_id,channel_id,status) VALUES(?,?,?,?)').bind(uid(), id, c.id, 'pending'));
  await env.DB.batch(stmts);
  return { id, status, scheduled_at: when, channels: channels.map(c => `${c.platform}:${c.username}`) };
}
export async function updatePost(env: Env, id: string, b: { text?: string; scheduled_at?: number | null; draft?: boolean; media?: string[]; options?: any }) {
  const p = await env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first<Post>();
  if (!p) throw new HttpError(404, 'البوست غير موجود');
  if (!['draft', 'scheduled'].includes(p.status)) throw new HttpError(400, 'لا يمكن تعديل بوست بدأ نشره');
  const text = b.text !== undefined ? b.text.trim() : p.text;
  const mediaKeys = b.media ?? parse<string[]>(p.media, []);
  const media = await resolveMedia(env, mediaKeys);
  const chans = (await env.DB.prepare('SELECT c.platform FROM post_targets t JOIN channels c ON c.id=t.channel_id WHERE t.post_id=?').bind(id).all<{ platform: string }>()).results;
  const errors = chans.map(c => validateForChannel(c.platform, text, media)).filter(Boolean);
  if (errors.length) throw new HttpError(400, errors.join(' • '));
  let status = p.status, when = p.scheduled_at;
  if (b.draft === true) { status = 'draft'; when = null; }
  else if (b.scheduled_at !== undefined || b.draft === false) { status = 'scheduled'; when = b.scheduled_at && b.scheduled_at > now() ? Math.floor(b.scheduled_at) : (b.scheduled_at === undefined && when ? when : now()); }
  await env.DB.prepare('UPDATE posts SET text=?, media=?, options=?, scheduled_at=?, status=? WHERE id=?')
    .bind(text, JSON.stringify(mediaKeys), JSON.stringify({ ...parse(p.options, {}), ...(b.options || {}) }), when, status, id).run();
  return { id, status, scheduled_at: when };
}
export async function deletePost(env: Env, id: string) {
  await env.DB.batch([env.DB.prepare('DELETE FROM post_targets WHERE post_id=?').bind(id), env.DB.prepare('DELETE FROM posts WHERE id=?').bind(id)]);
}
export async function retryPost(env: Env, id: string) {
  await env.DB.batch([
    env.DB.prepare("UPDATE post_targets SET status='pending', error=NULL, state='{}' WHERE post_id=? AND status='failed'").bind(id),
    env.DB.prepare("UPDATE posts SET status='scheduled', scheduled_at=? WHERE id=?").bind(now(), id),
  ]);
}
export async function markTargetDone(env: Env, id: string) {
  const t = await env.DB.prepare('SELECT post_id FROM post_targets WHERE id=?').bind(id).first<{ post_id: string }>();
  if (!t) throw new HttpError(404, 'غير موجود');
  await env.DB.prepare("UPDATE post_targets SET status='published', published_at=? WHERE id=?").bind(now(), id).run();
  await refreshPostStatus(env, t.post_id);
}
export async function listPosts(env: Env, f: { project_id?: string; status?: string; from?: number; to?: number; limit?: number }) {
  const where: string[] = [], args: unknown[] = [];
  if (f.project_id) { where.push('p.project_id=?'); args.push(f.project_id); }
  if (f.status) { where.push('p.status=?'); args.push(f.status); }
  if (f.from) { where.push('COALESCE(p.scheduled_at,p.created_at)>=?'); args.push(f.from); }
  if (f.to) { where.push('COALESCE(p.scheduled_at,p.created_at)<=?'); args.push(f.to); }
  const sql = `SELECT p.*, pr.name AS project_name FROM posts p JOIN projects pr ON pr.id=p.project_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY COALESCE(p.scheduled_at, p.created_at) DESC LIMIT ?`;
  const posts = (await env.DB.prepare(sql).bind(...args, f.limit || 100).all<Post & { project_name: string }>()).results;
  if (!posts.length) return [];
  const ids = posts.map(p => p.id);
  const targets = (await env.DB.prepare(`SELECT t.id, t.post_id, t.status, t.url, t.error, t.published_at, c.platform, c.username, c.id AS channel_id
    FROM post_targets t JOIN channels c ON c.id=t.channel_id WHERE t.post_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<any>()).results;
  const base = await baseUrl(env);
  return posts.map(p => ({
    ...p, options: parse(p.options, {}),
    media: parse<string[]>(p.media, []).map(k => ({ key: k, url: mediaUrl(base, k), type: /\.(mp4|mov)$/.test(k) ? 'video' : 'image' })),
    targets: targets.filter(t => t.post_id === p.id),
  }));
}
async function refreshPostStatus(env: Env, postId: string) {
  const ts = (await env.DB.prepare('SELECT status FROM post_targets WHERE post_id=?').bind(postId).all<{ status: string }>()).results.map(t => t.status);
  let status = 'published';
  if (ts.some(s => s === 'pending' || s === 'processing')) status = 'publishing';
  else if (ts.some(s => s === 'needs_action')) status = 'needs_action';
  else if (ts.every(s => s === 'failed')) status = 'failed';
  else if (ts.some(s => s === 'failed')) status = 'partial';
  await env.DB.prepare('UPDATE posts SET status=? WHERE id=?').bind(status, postId).run();
}

// ---------- Scheduler ----------
async function runTarget(env: Env, t: Target, mode: 'publish' | 'check') {
  const post = await env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(t.post_id).first<Post>();
  const ch = await getChannel(env, t.channel_id);
  if (!post || !ch) {
    await env.DB.prepare("UPDATE post_targets SET status='failed', error=? WHERE id=?").bind('القناة حُذفت', t.id).run();
    return;
  }
  let res: PublishResult;
  try {
    const fresh = await refreshIfNeeded(env, ch);
    const base = await baseUrl(env);
    const media = await resolveMedia(env, parse<string[]>(post.media, []));
    res = mode === 'publish'
      ? await publishTarget(env, fresh, post, media, base)
      : await checkTarget(env, fresh, post, media, base, parse(t.state, {}));
    // Fast path: images usually finish within seconds, so check once right away.
    if (mode === 'publish' && res.status === 'processing') {
      await new Promise(r => setTimeout(r, 4000));
      res = await checkTarget(env, fresh, post, media, base, res.state as any);
    }
  } catch (e: any) {
    res = { status: 'failed', error: String(e?.message || e).slice(0, 500) };
  }
  // A processing step that has been stuck for over 2 hours is a failure.
  if (res.status === 'processing') {
    const st: any = res.state || {};
    st.since = st.since || parse<any>(t.state, {}).since || now();
    if (now() - st.since > 7200) res = { status: 'failed', error: 'انتهت مهلة المعالجة لدى المنصة' };
    else res.state = st;
  }
  await env.DB.prepare('UPDATE post_targets SET status=?, state=?, external_id=COALESCE(?,external_id), url=COALESCE(?,url), error=?, published_at=? WHERE id=?')
    .bind(res.status, JSON.stringify(res.state ?? {}), res.external_id ?? null, res.url ?? null, res.error ?? null,
      res.status === 'published' ? now() : null, t.id).run();
}

export async function runScheduler(env: Env, opts: { stats?: boolean } = {}) {
  // 1) Claim due posts.
  const due = (await env.DB.prepare("SELECT id FROM posts WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at LIMIT 10").bind(now()).all<{ id: string }>()).results;
  for (const { id } of due) {
    const claim = await env.DB.prepare("UPDATE posts SET status='publishing' WHERE id=? AND status='scheduled'").bind(id).run();
    if (!claim.meta.changes) continue;
    const targets = (await env.DB.prepare("SELECT * FROM post_targets WHERE post_id=? AND status='pending'").bind(id).all<Target>()).results;
    await Promise.all(targets.map(t => runTarget(env, t, 'publish')));
    await refreshPostStatus(env, id);
  }
  // 2) Advance targets still processing on the platform side.
  const processing = (await env.DB.prepare("SELECT * FROM post_targets WHERE status='processing' LIMIT 20").all<Target>()).results;
  for (const t of processing) { await runTarget(env, t, 'check'); await refreshPostStatus(env, t.post_id); }
  // 3) Daily: stats snapshot + clean up old media to stay inside the free storage tier.
  if (opts.stats) { await captureStats(env); await cleanupMedia(env); }
}

export async function cleanupMedia(env: Env, days = 30) {
  const old = (await env.DB.prepare('SELECT key FROM media WHERE created_at<?').bind(now() - days * 86400).all<{ key: string }>()).results;
  for (const { key } of old) {
    const inUse = await env.DB.prepare("SELECT 1 FROM posts WHERE media LIKE ? AND status IN ('draft','scheduled','publishing') LIMIT 1").bind(`%${key}%`).first();
    if (inUse) continue;
    await deleteMedia(env, key);
    await env.DB.prepare('DELETE FROM media WHERE key=?').bind(key).run();
  }
}

export async function captureStats(env: Env, projectId?: string) {
  const chans = (await (projectId
    ? env.DB.prepare("SELECT * FROM channels WHERE project_id=? AND platform!='reddit'").bind(projectId)
    : env.DB.prepare("SELECT * FROM channels WHERE platform!='reddit'")).all<Channel>()).results;
  for (const c of chans) {
    try {
      const fresh = await refreshIfNeeded(env, c);
      const s = await fetchStats(env, fresh);
      await env.DB.prepare('INSERT INTO stats(id,channel_id,captured_at,followers,data) VALUES(?,?,?,?,?)')
        .bind(uid(), c.id, now(), s.followers ?? null, JSON.stringify(s.data || {})).run();
    } catch (e) { console.log('stats error', c.platform, String(e)); }
  }
}

export async function projectStats(env: Env, projectId: string, days = 30) {
  const since = now() - days * 86400;
  const chans = (await env.DB.prepare('SELECT * FROM channels WHERE project_id=?').bind(projectId).all<Channel>()).results;
  const channels = [];
  for (const c of chans) {
    const series = (await env.DB.prepare('SELECT captured_at, followers, data FROM stats WHERE channel_id=? AND captured_at>=? ORDER BY captured_at').bind(c.id, since).all<any>()).results;
    const last = series[series.length - 1];
    const first = series[0];
    const published = await env.DB.prepare("SELECT COUNT(*) AS n FROM post_targets WHERE channel_id=? AND status='published' AND published_at>=?").bind(c.id, since).first<{ n: number }>();
    channels.push({
      id: c.id, platform: c.platform, username: c.username, avatar: c.avatar,
      followers: last?.followers ?? null, followers_change: last && first && last.followers != null && first.followers != null ? last.followers - first.followers : null,
      latest: parse(last?.data, {}), posts_published: published?.n || 0,
      series: series.map(s => ({ t: s.captured_at, v: s.followers })),
    });
  }
  const totals = await env.DB.prepare(`SELECT
      SUM(CASE WHEN status='published' THEN 1 ELSE 0 END) AS published,
      SUM(CASE WHEN status='scheduled' THEN 1 ELSE 0 END) AS scheduled,
      SUM(CASE WHEN status IN ('failed','partial') THEN 1 ELSE 0 END) AS failed
    FROM posts WHERE project_id=? AND COALESCE(scheduled_at,created_at)>=?`).bind(projectId, since).first<any>();
  return { days, totals, channels, total_followers: channels.reduce((a, c) => a + (c.followers || 0), 0) };
}
