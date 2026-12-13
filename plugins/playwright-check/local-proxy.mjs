import { createServer, request } from 'node:http';
import { connect } from 'node:net';

export function localSiteUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/iu.test(value)
      || /[\\\p{Cc}\p{Cf}]/u.test(value)) return undefined;
  try { return new URL(value); } catch { return undefined; }
}

// Chromium routing alone misses requests following redirects. Force browser traffic
// through a proxy that permits only the exact approved origin, including CONNECT.
export async function openLocalProxy(site, signal) {
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    return socket;
  };
  const hostname = site.hostname.replace(/^\[|\]$/g, '');
  const lookup = hostname === 'localhost' ? (_host, options, callback) => {
    const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  } : undefined;
  const proxy = createServer((incoming, outgoing) => {
    const url = localSiteUrl(incoming.url) ?? defaultPortUrl(incoming.url);
    if (site.protocol !== 'http:' || url?.origin !== site.origin) {
      outgoing.writeHead(403).end();
      return;
    }
    const headers = { ...incoming.headers, host: site.host, connection: 'close' };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = request({ hostname, lookup, port: site.port || 80, method: incoming.method,
      path: url.pathname + url.search, headers, agent: false, signal }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.on('error', () => outgoing.destroy());
      response.pipe(outgoing);
    });
    upstream.on('socket', track);
    upstream.on('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502, { 'x-workpai-proxy-error': 'unreachable' }).end();
    });
    outgoing.once('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  proxy.on('connection', track);
  proxy.on('connect', (incoming, client, head) => {
    if (site.protocol !== 'https:' || incoming.url?.toLowerCase() !== `${site.hostname}:${site.port || 443}`) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = track(connect({ host: hostname, lookup, port: Number(site.port || 443) }));
    client.on('error', () => upstream.destroy());
    client.once('close', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.once('close', () => client.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  return { server: `http://127.0.0.1:${proxy.address().port}`, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => proxy.close(resolve));
  } };
}

function defaultPortUrl(value) {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[/?#]|$)/iu.test(value ?? '')) return undefined;
  return localSiteUrl(value.replace(/^(http:\/\/[^/?#]+)/iu, '$1:80'));
}
