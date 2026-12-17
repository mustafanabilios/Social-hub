// Platform adapters: OAuth, token refresh, publishing, status checks and stats.
import {
  Env, Channel, Post, MediaItem, PublishResult, HttpError,
  now, parse, upsertChannel, saveTokens, mediaUrl,
} from './core';
import { headMedia, streamMedia, bytesMedia } from './storage';

export const PLATFORMS: Record<string, { name: string; secrets: string[]; oauth: boolean }> = {
  instagram: { name: 'Instagram', secrets: ['INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET'], oauth: true },
  threads: { name: 'Threads', secrets: ['THREADS_APP_ID', 'THREADS_APP_SECRET'], oauth: true },
  x: { name: 'X', secrets: ['X_CLIENT_ID', 'X_CLIENT_SECRET'], oauth: true },
  youtube: { name: 'YouTube Shorts', secrets: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'], oauth: true },
  tiktok: { name: 'TikTok', secrets: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'], oauth: true },
  reddit: { name: 'Reddit', secrets: [], oauth: false },
};
export const isConfigured = (env: Env, p: string) => PLATFORMS[p]?.secrets.every(s => !!env[s]);
const S = (env: Env, k: string) => String(env[k] || '');
const redirect = (base: string, p: string) => `${base}/oauth/${p}/callback`;

const IG = 'https://graph.instagram.com/v22.0';
const TH = 'https://graph.threads.net/v1.0';
const XA = 'https://api.x.com/2';
const TT = 'https://open.tiktokapis.com/v2';

// ---------- HTTP helpers ----------
const form = (o: Record<string, unknown>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)] as [string, string]));
async function api(url: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(url, init);
  const txt = await r.text();
  const body = parse<any>(txt, { raw: txt });
  if (!r.ok) {
    const msg = body?.error?.message || body?.error_description || body?.detail || body?.title || body?.error?.code || body?.message || (typeof body?.error === 'string' ? body.error : '') || txt.slice(0, 300);
    throw new Error(`${new URL(url).hostname} ${r.status}: ${msg}`);
  }
  return body;
}
const b64url = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function randomString(n = 48) { const b = new Uint8Array(n); crypto.getRandomValues(b); return b64url(b).slice(0, n); }
async function challenge(v: string) { return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))); }
const bearer = (t: string | null) => ({ Authorization: `Bearer ${t}` });

// ---------- OAuth ----------
export async function oauthStart(env: Env, platform: string, projectId: string, base: string) {
  if (!PLATFORMS[platform]?.oauth) throw new HttpError(400, 'منصة غير مدعومة');
  if (!isConfigured(env, platform)) throw new HttpError(400, `مفاتيح ${PLATFORMS[platform].name} غير مضافة بعد`);
  const state = randomString(32), verifier = randomString(64);
  await env.DB.prepare('INSERT INTO oauth_states(state,platform,project_id,verifier,created_at) VALUES(?,?,?,?,?)').bind(state, platform, projectId, verifier, now()).run();
  await env.DB.prepare('DELETE FROM oauth_states WHERE created_at<?').bind(now() - 3600).run();
  const ru = redirect(base, platform);
  switch (platform) {
    case 'instagram': return `https://www.instagram.com/oauth/authorize?${form({ client_id: S(env, 'INSTAGRAM_APP_ID'), redirect_uri: ru, response_type: 'code', state, scope: 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights' })}`;
    case 'threads': return `https://threads.net/oauth/authorize?${form({ client_id: S(env, 'THREADS_APP_ID'), redirect_uri: ru, response_type: 'code', state, scope: 'threads_basic,threads_content_publish,threads_manage_insights' })}`;
    case 'x': return `https://x.com/i/oauth2/authorize?${form({ response_type: 'code', client_id: S(env, 'X_CLIENT_ID'), redirect_uri: ru, state, scope: 'tweet.read tweet.write users.read media.write offline.access', code_challenge: await challenge(verifier), code_challenge_method: 'S256' })}`;
    case 'youtube': return `https://accounts.google.com/o/oauth2/v2/auth?${form({ client_id: S(env, 'GOOGLE_CLIENT_ID'), redirect_uri: ru, response_type: 'code', state, access_type: 'offline', prompt: 'consent', scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly' })}`;
    case 'tiktok': return `https://www.tiktok.com/v2/auth/authorize/?${form({ client_key: S(env, 'TIKTOK_CLIENT_KEY'), redirect_uri: ru, response_type: 'code', state, scope: 'user.info.basic,user.info.profile,user.info.stats,video.upload,video.publish' })}`;
  }
  throw new HttpError(400, 'منصة غير مدعومة');
}

export async function oauthCallback(env: Env, platform: string, url: URL, base: string): Promise<string> {
  const err = url.searchParams.get('error_description') || url.searchParams.get('error');
  if (err) throw new HttpError(400, `رفض الربط: ${err}`);
  const state = url.searchParams.get('state') || '';
  const code = (url.searchParams.get('code') || '').replace(/#_$/, '');
  const st = await env.DB.prepare('SELECT * FROM oauth_states WHERE state=? AND platform=?').bind(state, platform).first<any>();
  if (!st || !code) throw new HttpError(400, 'جلسة الربط انتهت، جرّب مرة ثانية');
  await env.DB.prepare('DELETE FROM oauth_states WHERE state=?').bind(state).run();
  const ru = redirect(base, platform);
  const project_id = st.project_id as string;

  if (platform === 'instagram') {
    const short = await api('https://api.instagram.com/oauth/access_token', { method: 'POST', body: form({ client_id: S(env, 'INSTAGRAM_APP_ID'), client_secret: S(env, 'INSTAGRAM_APP_SECRET'), grant_type: 'authorization_code', redirect_uri: ru, code }) });
    const long = await api(`https://graph.instagram.com/access_token?${form({ grant_type: 'ig_exchange_token', client_secret: S(env, 'INSTAGRAM_APP_SECRET'), access_token: short.access_token ?? short.data?.[0]?.access_token })}`);
    const me = await api(`${IG}/me?${form({ fields: 'user_id,username,name,profile_picture_url', access_token: long.access_token })}`);
    await upsertChannel(env, { project_id, platform, account_id: String(me.user_id || me.id), username: '@' + me.username, display_name: me.name || me.username, avatar: me.profile_picture_url || null, access_token: long.access_token, expires_at: now() + (long.expires_in || 5184000) });
  } else if (platform === 'threads') {
    const short = await api('https://graph.threads.net/oauth/access_token', { method: 'POST', body: form({ client_id: S(env, 'THREADS_APP_ID'), client_secret: S(env, 'THREADS_APP_SECRET'), grant_type: 'authorization_code', redirect_uri: ru, code }) });
    const long = await api(`https://graph.threads.net/access_token?${form({ grant_type: 'th_exchange_token', client_secret: S(env, 'THREADS_APP_SECRET'), access_token: short.access_token })}`);
    const me = await api(`${TH}/me?${form({ fields: 'id,username,name,threads_profile_picture_url', access_token: long.access_token })}`);
    await upsertChannel(env, { project_id, platform, account_id: String(me.id), username: '@' + me.username, display_name: me.name || me.username, avatar: me.threads_profile_picture_url || null, access_token: long.access_token, expires_at: now() + (long.expires_in || 5184000) });
  } else if (platform === 'x') {
    const tok = await api(`${XA}/oauth2/token`, { method: 'POST', headers: { Authorization: 'Basic ' + btoa(`${S(env, 'X_CLIENT_ID')}:${S(env, 'X_CLIENT_SECRET')}`) }, body: form({ grant_type: 'authorization_code', code, redirect_uri: ru, code_verifier: st.verifier }) });
    const me = (await api(`${XA}/users/me?user.fields=profile_image_url,name,username`, { headers: bearer(tok.access_token) })).data;
    await upsertChannel(env, { project_id, platform, account_id: me.id, username: '@' + me.username, display_name: me.name, avatar: me.profile_image_url || null, access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: now() + (tok.expires_in || 7200) });
  } else if (platform === 'youtube') {
    const tok = await api('https://oauth2.googleapis.com/token', { method: 'POST', body: form({ client_id: S(env, 'GOOGLE_CLIENT_ID'), client_secret: S(env, 'GOOGLE_CLIENT_SECRET'), grant_type: 'authorization_code', redirect_uri: ru, code }) });
    const ch = (await api('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: bearer(tok.access_token) })).items?.[0];
    if (!ch) throw new HttpError(400, 'هذا الحساب ما عنده قناة يوتيوب');
    await upsertChannel(env, { project_id, platform, account_id: ch.id, username: ch.snippet.customUrl || ch.snippet.title, display_name: ch.snippet.title, avatar: ch.snippet.thumbnails?.default?.url || null, access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: now() + (tok.expires_in || 3600), meta: JSON.stringify({ privacy: 'public' }) });
  } else if (platform === 'tiktok') {
    const tok = await api(`${TT}/oauth/token/`, { method: 'POST', body: form({ client_key: S(env, 'TIKTOK_CLIENT_KEY'), client_secret: S(env, 'TIKTOK_CLIENT_SECRET'), code, grant_type: 'authorization_code', redirect_uri: ru }) });
    if (tok.error) throw new Error(`TikTok: ${tok.error_description || tok.error}`);
    const me = (await api(`${TT}/user/info/?fields=open_id,avatar_url,display_name,username`, { headers: bearer(tok.access_token) })).data.user;
    await upsertChannel(env, { project_id, platform, account_id: tok.open_id || me.open_id, username: me.username ? '@' + me.username : me.display_name, display_name: me.display_name, avatar: me.avatar_url || null, access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: now() + (tok.expires_in || 86400), meta: JSON.stringify({ mode: 'inbox' }) });
  }
  return project_id;
}

// ---------- Token refresh ----------
export async function refreshIfNeeded(env: Env, ch: Channel): Promise<Channel> {
  if (ch.platform === 'reddit' || !ch.expires_at) return ch;
  const left = ch.expires_at - now();
  let t: { access_token: string; refresh_token?: string; expires_at: number } | null = null;
  if (ch.platform === 'x' && left < 300) {
    const r = await api(`${XA}/oauth2/token`, { method: 'POST', headers: { Authorization: 'Basic ' + btoa(`${S(env, 'X_CLIENT_ID')}:${S(env, 'X_CLIENT_SECRET')}`) }, body: form({ grant_type: 'refresh_token', refresh_token: ch.refresh_token, client_id: S(env, 'X_CLIENT_ID') }) });
    t = { access_token: r.access_token, refresh_token: r.refresh_token, expires_at: now() + (r.expires_in || 7200) };
  } else if (ch.platform === 'youtube' && left < 300) {
    const r = await api('https://oauth2.googleapis.com/token', { method: 'POST', body: form({ client_id: S(env, 'GOOGLE_CLIENT_ID'), client_secret: S(env, 'GOOGLE_CLIENT_SECRET'), grant_type: 'refresh_token', refresh_token: ch.refresh_token }) });
    t = { access_token: r.access_token, expires_at: now() + (r.expires_in || 3600) };
  } else if (ch.platform === 'tiktok' && left < 600) {
    const r = await api(`${TT}/oauth/token/`, { method: 'POST', body: form({ client_key: S(env, 'TIKTOK_CLIENT_KEY'), client_secret: S(env, 'TIKTOK_CLIENT_SECRET'), grant_type: 'refresh_token', refresh_token: ch.refresh_token }) });
    if (r.error) throw new Error(`TikTok refresh: ${r.error_description || r.error}`);
    t = { access_token: r.access_token, refresh_token: r.refresh_token, expires_at: now() + (r.expires_in || 86400) };
  } else if (ch.platform === 'instagram' && left < 7 * 86400) {
    const r = await api(`https://graph.instagram.com/refresh_access_token?${form({ grant_type: 'ig_refresh_token', access_token: ch.access_token })}`);
    t = { access_token: r.access_token, expires_at: now() + (r.expires_in || 5184000) };
  } else if (ch.platform === 'threads' && left < 7 * 86400) {
    const r = await api(`https://graph.threads.net/refresh_access_token?${form({ grant_type: 'th_refresh_token', access_token: ch.access_token })}`);
    t = { access_token: r.access_token, expires_at: now() + (r.expires_in || 5184000) };
  }
  if (!t) return ch;
  await saveTokens(env, ch.id, t);
  return { ...ch, access_token: t.access_token, refresh_token: t.refresh_token || ch.refresh_token, expires_at: t.expires_at };
}

// ---------- Publishing ----------
const firstLine = (s: string, n: number) => [...(s.split('\n').find(l => l.trim()) || s).trim()].slice(0, n).join('');

export async function publishTarget(env: Env, ch: Channel, post: Post, media: MediaItem[], base: string): Promise<PublishResult> {
  const opts = parse<any>(post.options, {});
  const url = (m: MediaItem) => mediaUrl(base, m.key);
  switch (ch.platform) {
    case 'instagram': {
      const tok = ch.access_token!;
      if (media.length === 1) {
        const m = media[0];
        const p: any = { caption: post.text, access_token: tok };
        if (m.type === 'video') { p.media_type = 'REELS'; p.video_url = url(m); } else p.image_url = url(m);
        const c = await api(`${IG}/${ch.account_id}/media`, { method: 'POST', body: form(p) });
        return { status: 'processing', state: { container: c.id } };
      }
      const children: string[] = [];
      for (const m of media) {
        const p: any = { is_carousel_item: 'true', access_token: tok };
        if (m.type === 'video') { p.media_type = 'VIDEO'; p.video_url = url(m); } else p.image_url = url(m);
        children.push((await api(`${IG}/${ch.account_id}/media`, { method: 'POST', body: form(p) })).id);
      }
      return { status: 'processing', state: { children } };
    }
    case 'threads': {
      const tok = ch.access_token!;
      if (media.length <= 1) {
        const m = media[0];
        const p: any = { text: post.text, access_token: tok, media_type: 'TEXT' };
        if (m?.type === 'video') { p.media_type = 'VIDEO'; p.video_url = url(m); } else if (m) { p.media_type = 'IMAGE'; p.image_url = url(m); }
        const c = await api(`${TH}/${ch.account_id}/threads`, { method: 'POST', body: form(p) });
        return { status: 'processing', state: { container: c.id } };
      }
      const children: string[] = [];
      for (const m of media) {
        const p: any = { is_carousel_item: 'true', access_token: tok, media_type: m.type === 'video' ? 'VIDEO' : 'IMAGE' };
        if (m.type === 'video') p.video_url = url(m); else p.image_url = url(m);
        children.push((await api(`${TH}/${ch.account_id}/threads`, { method: 'POST', body: form(p) })).id);
      }
      return { status: 'processing', state: { children } };
    }
    case 'x': {
      const ids: string[] = [];
      let pending: string | null = null;
      for (const m of media) {
        const r = await xUpload(env, ch, m);
        ids.push(r.id);
        if (r.processing) pending = r.id;
      }
      if (pending) return { status: 'processing', state: { media_ids: ids, pending } };
      return xTweet(ch, post.text, ids);
    }
    case 'youtube': {
      const m = media[0];
      const obj = await headMedia(env, m.key);
      if (!obj) throw new Error('ملف الفيديو غير موجود');
      const meta = parse<any>(ch.meta, {});
      let title = (opts.youtube_title || firstLine(post.text, 90) || 'Short').slice(0, 100);
      const description = post.text.includes('#Shorts') ? post.text : `${post.text}\n\n#Shorts`.trim();
      const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
        method: 'POST',
        headers: { ...bearer(ch.access_token), 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': m.mime, 'X-Upload-Content-Length': String(obj.size) },
        body: JSON.stringify({ snippet: { title, description: description.slice(0, 5000), categoryId: '28' }, status: { privacyStatus: meta.privacy || 'public', selfDeclaredMadeForKids: false } }),
      });
      if (!init.ok) throw new Error(`YouTube ${init.status}: ${(await init.text()).slice(0, 300)}`);
      const loc = init.headers.get('Location')!;
      const up = await api(loc, { method: 'PUT', headers: { 'Content-Type': m.mime, 'Content-Length': String(obj.size) }, body: await streamMedia(env, m.key) });
      const locked = up.status?.privacyStatus === 'private' && (meta.privacy || 'public') !== 'private';
      return { status: 'published', external_id: up.id, url: `https://youtube.com/shorts/${up.id}`, error: locked ? 'تنبيه: يوتيوب قفل الفيديو على «خاص» لأن مشروع API لم يُراجع بعد' : undefined };
    }
    case 'tiktok': return tiktokPublish(env, ch, post, media[0]);
    case 'reddit': {
      const sub = ch.account_id;
      const title = (opts.reddit_title || firstLine(post.text, 290)).slice(0, 300);
      const body = post.text + (media.length ? '\n\n' + media.map(url).join('\n') : '');
      const link = `https://www.reddit.com/r/${encodeURIComponent(sub)}/submit?${form({ selftext: 'true', title, text: body })}`;
      return { status: 'needs_action', url: link, error: 'ريديت: افتح الرابط واضغط Post' };
    }
  }
  throw new Error('منصة غير مدعومة');
}

export async function checkTarget(env: Env, ch: Channel, post: Post, media: MediaItem[], base: string, st: any): Promise<PublishResult> {
  switch (ch.platform) {
    case 'instagram': case 'threads': {
      const isIG = ch.platform === 'instagram';
      const G = isIG ? IG : TH, field = isIG ? 'status_code' : 'status', tok = ch.access_token!;
      const statusOf = async (id: string) => {
        const r = await api(`${G}/${id}?${form({ fields: isIG ? 'status_code' : 'status,error_message', access_token: tok })}`);
        if (r[field] === 'ERROR' || r[field] === 'EXPIRED') throw new Error(`${isIG ? 'Instagram' : 'Threads'}: فشلت معالجة الملف ${r.error_message || ''}`);
        return r[field] as string;
      };
      if (st.children && !st.container) {
        for (const c of st.children) if ((await statusOf(c)) !== 'FINISHED') return { status: 'processing', state: st };
        const p: any = { media_type: 'CAROUSEL', children: st.children.join(','), access_token: tok };
        if (isIG) p.caption = post.text; else p.text = post.text;
        st.container = (await api(`${G}/${ch.account_id}/${isIG ? 'media' : 'threads'}`, { method: 'POST', body: form(p) })).id;
      }
      if ((await statusOf(st.container)) !== 'FINISHED') return { status: 'processing', state: st };
      const pub = await api(`${G}/${ch.account_id}/${isIG ? 'media_publish' : 'threads_publish'}`, { method: 'POST', body: form({ creation_id: st.container, access_token: tok }) });
      const info = await api(`${G}/${pub.id}?${form({ fields: 'permalink', access_token: tok })}`).catch(() => ({}));
      return { status: 'published', external_id: pub.id, url: (info as any).permalink };
    }
    case 'x': {
      const r = await api(`${XA}/media/upload?${form({ command: 'STATUS', media_id: st.pending })}`, { headers: bearer(ch.access_token) });
      const pi = r.data?.processing_info;
      if (pi?.state === 'failed') throw new Error(`X: فشلت معالجة الفيديو ${pi.error?.message || ''}`);
      if (pi && pi.state !== 'succeeded') return { status: 'processing', state: st };
      return xTweet(ch, post.text, st.media_ids);
    }
    case 'tiktok': {
      const r = await api(`${TT}/post/publish/status/fetch/`, { method: 'POST', headers: { ...bearer(ch.access_token), 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ publish_id: st.publish_id }) });
      const s = r.data?.status;
      if (s === 'FAILED') throw new Error(`TikTok: ${r.data?.fail_reason || 'فشل النشر'}`);
      if (s === 'PUBLISH_COMPLETE') {
        const id = r.data?.publicaly_available_post_id?.[0] || r.data?.publicly_available_post_id?.[0];
        return { status: 'published', external_id: id ? String(id) : st.publish_id, url: id ? `https://www.tiktok.com/${ch.username?.startsWith('@') ? ch.username : '@' + ch.username}/video/${id}` : undefined };
      }
      if (s === 'SEND_TO_USER_INBOX') return { status: 'needs_action', url: 'https://www.tiktok.com/', error: 'تيك توك: الفيديو وصل كمسودة. افتح التطبيق من الإشعار وكمّل النشر', state: st };
      return { status: 'processing', state: st };
    }
  }
  return { status: 'failed', error: 'حالة غير متوقعة' };
}

// ---------- X helpers ----------
async function xUpload(env: Env, ch: Channel, m: MediaItem): Promise<{ id: string; processing: boolean }> {
  const obj = await headMedia(env, m.key);
  if (!obj) throw new Error('الملف غير موجود');
  if (m.type === 'image') {
    const fd = new FormData();
    fd.append('media', new Blob([(await bytesMedia(env, m.key))!], { type: m.mime }), m.key);
    fd.append('media_category', 'tweet_image');
    const r = await api(`${XA}/media/upload`, { method: 'POST', headers: bearer(ch.access_token), body: fd });
    return { id: r.data?.id || r.media_id_string, processing: false };
  }
  const init = await api(`${XA}/media/upload/initialize`, { method: 'POST', headers: { ...bearer(ch.access_token), 'Content-Type': 'application/json' }, body: JSON.stringify({ media_type: m.mime === 'video/quicktime' ? 'video/mp4' : m.mime, total_bytes: obj.size, media_category: 'tweet_video' }) });
  const id = init.data?.id || init.media_id_string;
  const CHUNK = 4 * 1024 * 1024;
  for (let i = 0, off = 0; off < obj.size; i++, off += CHUNK) {
    const part = await bytesMedia(env, m.key, { offset: off, length: Math.min(CHUNK, obj.size - off) });
    const fd = new FormData();
    fd.append('media', new Blob([part!]), 'chunk');
    fd.append('segment_index', String(i));
    await api(`${XA}/media/upload/${id}/append`, { method: 'POST', headers: bearer(ch.access_token), body: fd });
  }
  const fin = await api(`${XA}/media/upload/${id}/finalize`, { method: 'POST', headers: bearer(ch.access_token) });
  const state = fin.data?.processing_info?.state;
  return { id, processing: !!state && state !== 'succeeded' };
}
async function xTweet(ch: Channel, text: string, ids: string[]): Promise<PublishResult> {
  const body: any = { text };
  if (ids.length) body.media = { media_ids: ids };
  const r = await api(`${XA}/tweets`, { method: 'POST', headers: { ...bearer(ch.access_token), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const id = r.data.id;
  return { status: 'published', external_id: id, url: `https://x.com/${(ch.username || 'i').replace('@', '')}/status/${id}` };
}

// ---------- TikTok helpers ----------
async function tiktokPublish(env: Env, ch: Channel, post: Post, m: MediaItem): Promise<PublishResult> {
  const obj = await headMedia(env, m.key);
  if (!obj) throw new Error('ملف الفيديو غير موجود');
  const size = obj.size, MB = 1024 * 1024;
  let chunk = size, count = 1;
  if (size > 64 * MB) { chunk = 10 * MB; count = Math.floor(size / chunk); }
  const source_info = { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunk, total_chunk_count: count };
  const meta = parse<any>(ch.meta, {});
  const H = { ...bearer(ch.access_token), 'Content-Type': 'application/json; charset=UTF-8' };
  let init: any;
  if (meta.mode === 'direct') {
    const ci = await api(`${TT}/post/publish/creator_info/query/`, { method: 'POST', headers: H });
    const opts: string[] = ci.data?.privacy_level_options || [];
    const privacy_level = opts.includes('PUBLIC_TO_EVERYONE') ? 'PUBLIC_TO_EVERYONE' : opts[0] || 'SELF_ONLY';
    init = await api(`${TT}/post/publish/video/init/`, { method: 'POST', headers: H, body: JSON.stringify({ post_info: { title: post.text.slice(0, 2200), privacy_level, disable_comment: false, disable_duet: false, disable_stitch: false }, source_info }) });
  } else {
    init = await api(`${TT}/post/publish/inbox/video/init/`, { method: 'POST', headers: H, body: JSON.stringify({ source_info }) });
  }
  if (init.error && init.error.code !== 'ok') throw new Error(`TikTok: ${init.error.message || init.error.code}`);
  const { upload_url, publish_id } = init.data;
  for (let i = 0; i < count; i++) {
    const start = i * chunk;
    const end = i === count - 1 ? size - 1 : start + chunk - 1;
    const part = await streamMedia(env, m.key, { offset: start, length: end - start + 1 });
    const r = await fetch(upload_url, { method: 'PUT', headers: { 'Content-Type': m.mime === 'video/quicktime' ? 'video/quicktime' : 'video/mp4', 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` }, body: part! });
    if (!r.ok && r.status !== 206) throw new Error(`TikTok upload ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
  return { status: 'processing', state: { publish_id } };
}

// ---------- Stats ----------
export async function fetchStats(env: Env, ch: Channel): Promise<{ followers?: number; data?: Record<string, unknown> }> {
  switch (ch.platform) {
    case 'instagram': {
      const r = await api(`${IG}/me?${form({ fields: 'followers_count,follows_count,media_count', access_token: ch.access_token })}`);
      return { followers: r.followers_count, data: { posts: r.media_count } };
    }
    case 'threads': {
      const r = await api(`${TH}/${ch.account_id}/threads_insights?${form({ metric: 'followers_count,views,likes', access_token: ch.access_token })}`);
      const get = (n: string) => { const d = r.data?.find((x: any) => x.name === n); return d?.total_value?.value ?? (d?.values || []).reduce((a: number, v: any) => a + (v.value || 0), 0); };
      return { followers: get('followers_count'), data: { views: get('views'), likes: get('likes') } };
    }
    case 'x': {
      const r = await api(`${XA}/users/me?user.fields=public_metrics`, { headers: bearer(ch.access_token) });
      const pm = r.data?.public_metrics || {};
      return { followers: pm.followers_count, data: { posts: pm.tweet_count, likes: pm.like_count } };
    }
    case 'youtube': {
      const r = await api('https://www.googleapis.com/youtube/v3/channels?part=statistics&mine=true', { headers: bearer(ch.access_token) });
      const s = r.items?.[0]?.statistics || {};
      return { followers: Number(s.subscriberCount || 0), data: { views: Number(s.viewCount || 0), posts: Number(s.videoCount || 0) } };
    }
    case 'tiktok': {
      const r = await api(`${TT}/user/info/?fields=follower_count,likes_count,video_count`, { headers: bearer(ch.access_token) });
      const u = r.data?.user || {};
      return { followers: u.follower_count, data: { likes: u.likes_count, posts: u.video_count } };
    }
  }
  return {};
}


