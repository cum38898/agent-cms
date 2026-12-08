import deployment from './deployment.mjs';
import { mobileStore } from './blob-store.mjs';
import { createMobileService } from './state.mjs';

export function siteService(config, context, sdk, origin, validate) {
  const local = context.deploy?.context === 'dev' || process.env.NETLIFY_DEV === 'true';
  if (!local && (!context.site?.id || context.site.id !== config.siteId)) throw new Error('CMSの公開先が一致しません。');
  const name = 'claude-site-cms-content-v1';
  const native = context.deploy.published ? sdk.getStore(name)
    : sdk.getDeployStore({ name, deployID: context.deploy.id || (local ? 'local' : undefined) });
  return createMobileService({ store: mobileStore(native), seed: config.seed, origin, validate });
}

// Theme Functions can use the same published rules as the HTML without reading any draft.
export async function publishedContent(context, fallback, sdk) {
  if (!deployment) return fallback;
  const service = siteService(deployment, context, sdk, context.site?.url || 'https://local.invalid');
  return (await service.getLive()).content;
}
