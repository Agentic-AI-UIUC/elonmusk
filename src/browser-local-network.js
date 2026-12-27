import http from 'node:http';
import net from 'node:net';
import { lookup } from 'node:dns/promises';

// Keep Discord-controlled web pages out of this host, its LAN, and cloud metadata.
// Decide on the DNS results once and connect to the approved IP, never to the hostname again.
const v4 = new net.BlockList();
for (const [address, length] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) v4.addSubnet(address, length, 'ipv4');
const unicast = new net.BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
const v6 = new net.BlockList();
for (const [address, length] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) v6.addSubnet(address, length, 'ipv6');

export function publicAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? !v4.check(address, 'ipv4') : family === 6 && !address.includes('%') && unicast.check(address, 'ipv6') && !v6.check(address, 'ipv6');
}
const denied = () => new Error('Only public HTTP and HTTPS websites on their standard ports are reachable from this browser.');
const hostname = (s) => s.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
export function publicTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { throw denied(); }
  const host = hostname(u.hostname);
  if (!['http:', 'https:'].includes(u.protocol) || u.port || u.username || u.password || !host) throw denied();
  if (net.isIP(host) ? !publicAddress(host) : !host.includes('.') || /(?:^|\.)(?:localhost|local|lan|internal|home\.arpa|test|onion)$/.test(host)) throw denied();
  return { u, host };
}

export async function publicDestination(host, resolve = lookup) {
  if (net.isIP(host)) {
    if (!publicAddress(host)) throw denied();
    return { address: host, family: net.isIP(host) };
  }
  const rows = await resolve(host, { all: true });
  if (!rows.length || rows.some(({ address }) => !publicAddress(address))) throw denied();
  return rows.find(({ family }) => family === 4) || rows[0];
}

// Safari sends 127.0.0.1 and localhost around any proxy. A plain-HTTP page could frame or call them, so those pages get
// a policy limited to standard ports. HTTPS pages already can't (mixed content), and the driver refuses to read them.
export const HTTP_PAGE_POLICY = "frame-src https: http://*:80 data: blob: about:; connect-src https: wss: http://*:80 ws://*:80 data: blob:; object-src 'none'";
// Only this proxy answers for this name, so loading it proves a browser is really going through the filter.
export const CHECK_HOST = 'elon-preview-check.invalid';

export async function openPublicProxy({ port = 0 } = {}) {
  const sockets = new Set();
  const track = (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); return s; };
  let closing = false;
  const server = http.createServer({ insecureHTTPParser: false }, async (req, res) => {
    try {
      if (String(req.url).startsWith(`http://${CHECK_HOST}/`)) {
        const nonce = String(req.url).slice(CHECK_HOST.length + 8).replace(/[^a-z\d-]/gi, '').slice(0, 64);
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        res.end(`<!doctype html><title>filtered-${nonce}</title>`);
        return;
      }
      const { u, host } = publicTarget(req.url);
      if (u.protocol !== 'http:') throw denied();
      const { address, family } = await publicDestination(host);
      if (closing || res.destroyed) return;
      const skip = new Set(['proxy-authorization', 'proxy-connection', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', ...String(req.headers.connection || '').toLowerCase().split(',').map((s) => s.trim())]);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !skip.has(k)));
      headers.host = u.host;
      const upstream = http.request({ hostname: address, family, port: 80, path: u.pathname + u.search, method: req.method, headers, agent: false, timeout: 25_000 }, (r) => {
        const h = { ...r.headers };
        const own = h['content-security-policy'];
        h['content-security-policy'] = own ? `${own}, ${HTTP_PAGE_POLICY}` : HTTP_PAGE_POLICY;
        res.writeHead(r.statusCode || 502, h);
        r.pipe(res);
      });
      upstream.on('socket', track);
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
      req.pipe(upstream);
    } catch { if (!res.headersSent) res.writeHead(403); res.end('Destination unavailable.'); }
  });
  server.on('connection', track);
  server.on('connect', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      if (!/^(?:\[[0-9a-f:.]+\]|[a-z\d.-]+):443$/i.test(req.url || '')) throw denied();
      const { host } = publicTarget(`https://${req.url}`);
      const { address, family } = await publicDestination(host);
      if (closing || socket.destroyed) return;
      const upstream = track(net.connect({ host: address, port: 443, family }));
      socket.on('close', () => upstream.destroy());
      let connected = false;
      upstream.setTimeout(25_000, () => upstream.destroy());
      upstream.once('connect', () => {
        connected = true;
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => { if (!connected) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); else socket.destroy(); });
      upstream.on('close', () => socket.destroy());
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
  });
  server.on('upgrade', (_, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() { if (!closing) { closing = true; for (const socket of sockets) socket.destroy(); server.close(); } },
  };
}
