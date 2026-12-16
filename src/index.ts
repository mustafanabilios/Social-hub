// Social Hub — Cloudflare Worker entry: routing, auth, REST API, media, OAuth, MCP, cron.
import {
  Env, json, HttpError, getSetting, setSetting, secretSetting, now,
  listProjects, createProject, updateProject, deleteProject,
  listChannels, updateChannel, deleteChannel, addReddit,
  storeMedia, mediaFromUrl, listMedia,
  createPost, updatePost, deletePost, retryPost, markTargetDone, listPosts,
  runScheduler, captureStats, projectStats,
} from './core';
import { PLATFORMS, isConfigured, oauthStart, oauthCallback } from './platforms';
import { handleMcp } from './mcp';
import { headMedia, streamMedia, deleteMedia } from './storage';

const COOKIE = 'sh_session';
const enc = new TextEncoder();

async function hmac(env: Env, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(await secretSetting(env, 'session_key')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c]!));
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function isAuthed(req: Request, env: Env) {
  const m = (req.headers.get('Cookie') || '').match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || Number(exp) < now()) return false;
  return safeEqual(sig, await hmac(env, exp));
}
async function sessionCookie(env: Env) {
  const exp = String(now() + 60 * 86400);
  return `${COOKIE}=${exp}.${await hmac(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 86400}`;
}

async function serveMedia(req: Request, env: Env, key: string) {
  const head = await headMedia(env, key);
  if (!head) return new Response('Not found', { status: 404 });
  const size = head.size;
  const headers = new Headers({ 'Content-Type': head.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' });
  const m = req.headers.get('Range')?.match(/bytes=(\d*)-(\d*)/);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    headers.set('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return new Response(null, { status: 206, headers });
    return new Response(await streamMedia(env, key, { offset: start, length: end - start + 1 }), { status: 206, headers });
  }
  headers.set('Content-Length', String(size));
  if (req.method === 'HEAD') return new Response(null, { headers });
  return new Response(await streamMedia(env, key), { headers });
}

function htmlPage(title: string, msg: string, back = '/') {
  return new Response(`<!doctype html><html dir="rtl" lang="ar"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f2f2f7;color:#1c1c1e">
<div style="background:#fff;padding:28px;border-radius:22px;max-width:420px;text-align:center;box-shadow:0 10px 40px #0001"><h2>${title}</h2><p style="color:#636366;line-height:1.6">${msg}</p>
<a href="${back}" style="display:inline-block;margin-top:8px;background:#0A84FF;color:#fff;padding:12px 22px;border-radius:14px;text-decoration:none">رجوع</a></div></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } });
}
const esc = (s: string) => s.replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]!));

async function api(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const p = url.pathname.replace(/^\/api/, '');
  const M = req.method;
  const body = async () => (M === 'GET' ? {} : await req.json().catch(() => ({}))) as any;
  const seg = p.split('/').filter(Boolean);

  if (p === '/login' && M === 'POST') {
    const { password } = await body();
    if (!env.ADMIN_PASSWORD) throw new HttpError(500, 'كلمة السر ADMIN_PASSWORD غير مضافة في GitHub Secrets');
    if (!password || !safeEqual(String(password), String(env.ADMIN_PASSWORD))) {
      await new Promise(r => setTimeout(r, 800));
      throw new HttpError(401, 'كلمة السر غير صحيحة');
    }
    return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookie(env) });
  }
  if (p === '/logout') return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  if (p === '/session') return json({ authed: await isAuthed(req, env) });
  if (!(await isAuthed(req, env))) throw new HttpError(401, 'سجّل الدخول');

  if (url.origin !== (await getSetting(env, 'base_url'))) await setSetting(env, 'base_url', url.origin);

  // Projects
  if (p === '/projects' && M === 'GET') return json(await listProjects(env));
  if (p === '/projects' && M === 'POST') return json(await createProject(env, await body()));
  if (seg[0] === 'projects' && seg[1] && !seg[2]) {
    if (M === 'GET') {
      const proj = await env.DB.prepare('SELECT * FROM projects WHERE id=?').bind(seg[1]).first();
      if (!proj) throw new HttpError(404, 'المشروع غير موجود');
      return json({ project: proj, channels: await listChannels(env, seg[1]) });
    }
    if (M === 'PATCH') { await updateProject(env, seg[1], await body()); return json({ ok: true }); }
    if (M === 'DELETE') { await deleteProject(env, seg[1]); return json({ ok: true }); }
  }
  if (seg[0] === 'projects' && seg[2] === 'stats') {
    if (url.searchParams.get('refresh')) await captureStats(env, seg[1]);
    return json(await projectStats(env, seg[1], Number(url.searchParams.get('days') || 30)));
  }

  // Channels
  if (p === '/channels/reddit' && M === 'POST') return json({ id: await addReddit(env, await body()) });
  if (seg[0] === 'channels' && seg[1]) {
    if (M === 'PATCH') { await updateChannel(env, seg[1], await body()); return json({ ok: true }); }
    if (M === 'DELETE') { await deleteChannel(env, seg[1]); return json({ ok: true }); }
  }

  // Media
  if (p === '/media' && M === 'GET') return json(await listMedia(env));
  if (p === '/media' && M === 'POST') {
    const ct = req.headers.get('content-type') || '';
    if (ct.includes('application/json')) return json(await mediaFromUrl(env, (await body()).url));
    const mime = (req.headers.get('x-file-type') || ct).split(';')[0];
    const size = Number(req.headers.get('content-length') || 0);
    if (!req.body) throw new HttpError(400, 'لا يوجد ملف');
    return json(await storeMedia(env, req.body, mime, size, decodeURIComponent(req.headers.get('x-file-name') || '')));
  }
  if (seg[0] === 'media' && seg[1] && M === 'DELETE') {
    await deleteMedia(env, seg[1]);
    await env.DB.prepare('DELETE FROM media WHERE key=?').bind(seg[1]).run();
    return json({ ok: true });
  }

  // Posts
  if (p === '/posts' && M === 'GET') {
    const q = url.searchParams;
    return json(await listPosts(env, { project_id: q.get('project') || undefined, status: q.get('status') || undefined, from: Number(q.get('from')) || undefined, to: Number(q.get('to')) || undefined, limit: Number(q.get('limit')) || 100 }));
  }
  if (p === '/posts' && M === 'POST') {
    const r = await createPost(env, await body());
    if (r.status === 'scheduled' && r.scheduled_at! <= now() + 5) ctx.waitUntil(runScheduler(env));
    return json(r);
  }
  if (seg[0] === 'posts' && seg[1]) {
    if (seg[2] === 'retry' && M === 'POST') { await retryPost(env, seg[1]); ctx.waitUntil(runScheduler(env)); return json({ ok: true }); }
    if (M === 'PATCH') {
      const r = await updatePost(env, seg[1], await body());
      if (r.status === 'scheduled' && r.scheduled_at! <= now() + 5) ctx.waitUntil(runScheduler(env));
      return json(r);
    }
    if (M === 'DELETE') { await deletePost(env, seg[1]); return json({ ok: true }); }
  }
  if (seg[0] === 'targets' && seg[1] && seg[2] === 'done' && M === 'POST') { await markTargetDone(env, seg[1]); return json({ ok: true }); }

  // Settings
  if (p === '/settings' && M === 'GET') {
    const token = await secretSetting(env, 'mcp_token');
    return json({
      base_url: url.origin,
      mcp_url: `${url.origin}/mcp/${token}`,
      platforms: Object.entries(PLATFORMS).map(([id, v]) => ({ id, name: v.name, oauth: v.oauth, ready: v.oauth ? isConfigured(env, id) : true, secrets: v.secrets, redirect_uri: v.oauth ? `${url.origin}/oauth/${id}/callback` : null })),
    });
  }
  if (p === '/settings/mcp-rotate' && M === 'POST') {
    await env.DB.prepare("DELETE FROM settings WHERE key='mcp_token'").run();
    return json({ mcp_url: `${url.origin}/mcp/${await secretSetting(env, 'mcp_token')}` });
  }
  if (p === '/run' && M === 'POST') { await runScheduler(env); return json({ ok: true }); }

  throw new HttpError(404, 'Not found');
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/m/')) return serveMedia(req, env, url.pathname.slice(3));

      if (url.pathname.startsWith('/mcp/')) {
        const token = url.pathname.split('/')[2] || '';
        const expected = await getSetting(env, 'mcp_token');
        if (!expected || !safeEqual(token, expected)) return json({ error: 'unauthorized' }, 401);
        if (url.origin !== (await getSetting(env, 'base_url'))) await setSetting(env, 'base_url', url.origin);
        return handleMcp(req, env, ctx);
      }

      const oauth = url.pathname.match(/^\/oauth\/([a-z]+)\/(start|callback)$/);
      if (oauth) {
        const [, platform, action] = oauth;
        if (!(await isAuthed(req, env))) return htmlPage('سجّل الدخول أولاً', 'افتح الموقع وسجّل الدخول، ثم أعد محاولة الربط.');
        if (url.origin !== (await getSetting(env, 'base_url'))) await setSetting(env, 'base_url', url.origin);
        try {
          if (action === 'start') return Response.redirect(await oauthStart(env, platform, url.searchParams.get('project') || '', url.origin), 302);
          const projectId = await oauthCallback(env, platform, url, url.origin);
          return Response.redirect(`${url.origin}/#/project/${projectId}?connected=${platform}`, 302);
        } catch (e: any) {
          return htmlPage('تعذر الربط', esc(String(e?.message || e)));
        }
      }

      if (url.pathname.startsWith('/api/')) return await api(req, env, ctx, url);
      return env.ASSETS.fetch(req);
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json({ error: String(e?.message || e) }, status);
    }
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const d = new Date(event.scheduledTime);
    // Daily stats snapshot at 03:00 UTC (05:00 Gaza).
    ctx.waitUntil(runScheduler(env, { stats: d.getUTCHours() === 3 && d.getUTCMinutes() === 0 }));
  },
} satisfies ExportedHandler<Env>;
