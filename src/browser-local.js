import { mkdir, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { openPublicProxy } from './browser-local-network.js';

export function localBrowserKey(ctx) {
  // A follow-up can use the same tabs. Another member or channel cannot inherit them.
  return `local:${ctx?.channelId || 'local'}:${ctx?.asker?.id || 'local'}`;
}

export async function openLocalBrowser(key, config) {
  const { chromium } = await import('playwright-core');
  const name = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const root = path.resolve(config.localRoot);
  const profile = path.join(root, name);
  const tmp = path.join(root, 'tmp');
  for (const dir of [root, profile, tmp]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
  const proxy = await openPublicProxy();
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: true, chromiumSandbox: true, timeout: 20_000,
      viewport: { width: config.width, height: config.height },
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      acceptDownloads: false, serviceWorkers: 'block',
      env: { HOME: root, TMPDIR: tmp, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-background-networking', '--disable-component-update'],
    });
    let connected = true;
    context.once('close', () => { connected = false; proxy.close(); });
    const browser = {
      isConnected: () => connected,
      async close() { try { if (connected) await context.close(); } finally { proxy.close(); } },
    };
    context.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));
    return { browser, context, page: context.pages()[0] || await context.newPage() };
  } catch (e) {
    await context?.close().catch(() => {});
    proxy.close();
    throw e;
  }
}
