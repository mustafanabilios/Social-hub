// MCP server (Streamable HTTP, stateless JSON responses) so Claude can manage Social Hub.
import {
  Env, json, listProjects, createProject, listChannels, listPosts, createPost, updatePost,
  deletePost, retryPost, projectStats, captureStats, mediaFromUrl, listMedia, runScheduler, addReddit,
} from './core';
import { PLATFORMS, isConfigured } from './platforms';

const iso = (s?: string) => {
  if (!s) return undefined;
  const t = Date.parse(s);
  if (isNaN(t)) throw new Error(`تاريخ غير صالح: ${s}`);
  return Math.floor(t / 1000);
};
const fmt = (sec: number | null) => (sec ? new Date(sec * 1000).toISOString() : null);

const TOOLS = [
  {
    name: 'list_projects',
    description: 'List all projects (one per app/brand) with their connected platforms, next scheduled post time and counts. Call this first to get project IDs.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_project',
    description: 'Create a new project (e.g. a new app). Channels are connected to it afterwards from the Social Hub website.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, color: { type: 'string', description: 'Hex color like #0A84FF' }, app_store_url: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'list_channels',
    description: 'List connected social channels (instagram, threads, x, youtube, tiktok, reddit), optionally for one project. Returns channel IDs used by schedule_post.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_reddit_subreddit',
    description: 'Add a subreddit as a Reddit channel for a project. Reddit posts are prepared as a ready-to-post link that the user opens.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, subreddit: { type: 'string' } }, required: ['project_id', 'subreddit'] },
  },
  {
    name: 'upload_media_from_url',
    description: 'Download an image (jpg/png/webp) or video (mp4/mov) from a public URL into the media library. Returns a media key to pass to schedule_post.media_keys.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'list_media',
    description: 'List recent files in the media library (uploaded from the website or by URL) with their keys.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'schedule_post',
    description: 'Create a post for a project. Targets all channels of the project unless channel_ids is given. scheduled_at is ISO 8601 with timezone offset (e.g. 2026-12-20T18:00:00+02:00); omit it to publish immediately; set draft=true to save without scheduling. Rules: Instagram needs media; YouTube and TikTok need exactly one video; X max 280 chars; Threads max 500 chars. To tailor text per platform, create one post per platform using channel_ids.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        text: { type: 'string' },
        channel_ids: { type: 'array', items: { type: 'string' } },
        media_keys: { type: 'array', items: { type: 'string' } },
        scheduled_at: { type: 'string' },
        draft: { type: 'boolean' },
        youtube_title: { type: 'string' },
        reddit_title: { type: 'string' },
      },
      required: ['project_id', 'text'],
    },
  },
  {
    name: 'list_posts',
    description: 'List posts with per-channel status (scheduled, publishing, published, failed, needs_action) and links. Filter by project, status, and ISO date range.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, status: { type: 'string', enum: ['draft', 'scheduled', 'publishing', 'published', 'partial', 'failed', 'needs_action'] }, from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'number' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'update_post',
    description: 'Edit a draft or scheduled post: text, media, time (ISO 8601), or turn it into a draft.',
    inputSchema: { type: 'object', properties: { post_id: { type: 'string' }, text: { type: 'string' }, media_keys: { type: 'array', items: { type: 'string' } }, scheduled_at: { type: 'string' }, draft: { type: 'boolean' } }, required: ['post_id'] },
  },
  {
    name: 'delete_post',
    description: 'Delete a post (does not remove it from platforms where it was already published).',
    inputSchema: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'] },
    annotations: { destructiveHint: true },
  },
  {
    name: 'retry_post',
    description: 'Retry the failed channels of a post now.',
    inputSchema: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'] },
  },
  {
    name: 'get_stats',
    description: 'Project dashboard: followers per channel, follower change, posts published, scheduled and failed over the last N days. Set refresh=true to pull fresh numbers from the platforms first.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, days: { type: 'number' }, refresh: { type: 'boolean' } }, required: ['project_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'platform_status',
    description: 'Which platforms have API keys configured on the server.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

async function callTool(env: Env, ctx: ExecutionContext, name: string, a: any): Promise<unknown> {
  switch (name) {
    case 'list_projects': return (await listProjects(env)).map((p: any) => ({ ...p, next_post_at: fmt(p.next_post_at), created_at: fmt(p.created_at) }));
    case 'create_project': return createProject(env, a);
    case 'list_channels': return (await listChannels(env, a.project_id)).map(c => ({ id: c.id, project_id: c.project_id, platform: c.platform, username: c.username, meta: c.meta }));
    case 'add_reddit_subreddit': return { channel_id: await addReddit(env, a) };
    case 'upload_media_from_url': return mediaFromUrl(env, a.url);
    case 'list_media': return listMedia(env, a.limit || 30);
    case 'schedule_post': {
      const r = await createPost(env, { project_id: a.project_id, text: a.text, channel_ids: a.channel_ids, media: a.media_keys, scheduled_at: iso(a.scheduled_at), draft: a.draft, options: { youtube_title: a.youtube_title, reddit_title: a.reddit_title } });
      if (r.status === 'scheduled' && r.scheduled_at! <= Math.floor(Date.now() / 1000) + 5) ctx.waitUntil(runScheduler(env));
      return { ...r, scheduled_at: fmt(r.scheduled_at) };
    }
    case 'list_posts': return (await listPosts(env, { project_id: a.project_id, status: a.status, from: iso(a.from), to: iso(a.to), limit: a.limit || 50 }))
      .map(p => ({ id: p.id, project: p.project_name, status: p.status, scheduled_at: fmt(p.scheduled_at), text: p.text, media: p.media.map(m => m.type), targets: p.targets.map((t: any) => ({ platform: t.platform, account: t.username, status: t.status, url: t.url, error: t.error })) }));
    case 'update_post': { const r = await updatePost(env, a.post_id, { text: a.text, media: a.media_keys, scheduled_at: a.scheduled_at ? iso(a.scheduled_at) : undefined, draft: a.draft }); return { ...r, scheduled_at: fmt(r.scheduled_at) }; }
    case 'delete_post': await deletePost(env, a.post_id); return { deleted: a.post_id };
    case 'retry_post': await retryPost(env, a.post_id); ctx.waitUntil(runScheduler(env)); return { retrying: a.post_id };
    case 'get_stats': if (a.refresh) await captureStats(env, a.project_id); return projectStats(env, a.project_id, a.days || 30);
    case 'platform_status': return Object.fromEntries(Object.entries(PLATFORMS).map(([k, v]) => [k, { name: v.name, ready: v.oauth ? isConfigured(env, k) : true }]));
  }
  throw new Error(`Unknown tool: ${name}`);
}

export async function handleMcp(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method === 'GET') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  if (req.method === 'DELETE') return new Response(null, { status: 204 });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  let body: any;
  try { body = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const handle = async (m: any) => {
    if (m.id === undefined || m.id === null) return null; // notification
    try {
      switch (m.method) {
        case 'initialize':
          return { jsonrpc: '2.0', id: m.id, result: {
            protocolVersion: m.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'social-hub', title: 'Social Hub', version: '1.0.0' },
            instructions: 'Social Hub manages social media scheduling for each of the user\'s apps (projects). Start with list_projects, then list_channels. Times are ISO 8601; the user is usually in Asia/Gaza (UTC+02:00). Confirm text and time with the user before scheduling.',
          } };
        case 'ping': return { jsonrpc: '2.0', id: m.id, result: {} };
        case 'tools/list': return { jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } };
        case 'tools/call': {
          try {
            const out = await callTool(env, ctx, m.params?.name, m.params?.arguments || {});
            return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: Array.isArray(out) ? { items: out } : out } };
          } catch (e: any) {
            return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true } };
          }
        }
        default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
      }
    } catch (e: any) {
      return { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e?.message || e) } };
    }
  };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handle))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handle(body);
  return out ? json(out) : new Response(null, { status: 202 });
}
