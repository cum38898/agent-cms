import { siteService } from './content.mjs';
import { handleMcp } from './mcp.mjs';

const fresh = { 'Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const privatePreview = { 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'none'; base-uri 'self'; frame-ancestors 'self'" };

export async function serveMobile(request, context, { config, render, sdk }) {
  const url = new URL(request.url);
  const renderAt = async (content, path, preview) => {
    const html = await render(content, { path, preview, assets: config.assets });
    if (typeof html !== 'string' || !html.trim()) throw new Error('テーマがページを返しませんでした。');
    return html;
  };
  const service = () => siteService(config, context, sdk, url.origin, async content => {
    for (const path of config.pages) await renderAt(content, path, false);
  });
  if (url.pathname === '/mcp') {
    // An old deployment permalink must not keep accepting a retired owner key.
    if (!context.deploy?.published && context.deploy?.context !== 'dev' && process.env.NETLIFY_DEV !== 'true') {
      return new Response(null, { status: 404, headers: fresh });
    }
    return handleMcp(request, { origin: url.origin, keyHash: config.keyHash, callTool: async (name, args) => {
      const data = await service().callTool(name, args);
      return name === 'get_site' ? { ...data, siteId: config.siteId, pages: config.pages, assets: config.assets } : data;
    } });
  }
  if (!['GET','HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { ...fresh, Allow: 'GET, HEAD' } });
  const preview = url.pathname.startsWith('/cms-preview/');
  const path = preview ? url.searchParams.get('page') ?? config.pages[0] : url.pathname;
  const headers = { ...fresh, ...(preview && privatePreview), 'Content-Type': 'text/html; charset=utf-8' };
  if (!config.pages.includes(path)) return new Response(null, { status: 404, headers });
  try {
    const state = service();
    const version = preview ? await state.getPreview(url.pathname.slice('/cms-preview/'.length)) : await state.getLive();
    if (!version) return new Response('プレビューが見つからないか、有効期限が過ぎています。', { status: 404, headers });
    const html = await renderAt(version.content, path, preview);
    return new Response(request.method === 'HEAD' ? null : html, { headers });
  } catch {
    return new Response('ページを表示できませんでした。しばらくしてからお試しください。', { status: 503, headers });
  }
}
