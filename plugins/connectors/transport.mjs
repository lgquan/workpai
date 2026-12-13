import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';

export function connectorUrl(value) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hash
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('请输入 HTTPS 服务地址，回环测试地址也支持 HTTP。认证信息请放入请求头。');
  }
  return url.href;
}

export function withConnector(url, headers, signal, execute) {
  return withTransport({ transportType: 'http', url, headers: new Headers(headers) }, signal, execute);
}

export async function withTransport(config, signal, execute, oauth, authorizationCode) {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const client = new Client({ name: 'WorkPai', version: '1' });
  const fetchOptions = (input, options) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password
      || (target.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) {
      throw new Error('MCP 请求地址无效。');
    }
    const headers = new Headers(options?.headers);
    if (target.origin !== new URL(config.url).origin) {
      for (const name of config.headers.keys()) headers.delete(name);
    }
    return fetch(input, { ...options, headers, redirect: 'error',
      signal: AbortSignal.any([lifetime, options?.signal].filter(Boolean)) });
  };
  const RemoteTransport = config.transportType === 'sse' ? SSEClientTransport : StreamableHTTPClientTransport;
  const transport = config.transportType === 'stdio' ? new StdioClientTransport({ command: config.command,
    args: config.args, env: config.env, stderr: 'ignore', maxBufferSize: 8_000_000 })
    : new RemoteTransport(new URL(config.url), { requestInit: { headers: config.headers, redirect: 'error' },
      authProvider: oauth, fetch: fetchOptions });
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(lifetime.reason);
    lifetime.addEventListener('abort', onAbort, { once: true });
  });
  try {
    lifetime.throwIfAborted();
    if (authorizationCode) await transport.finishAuth(authorizationCode);
    await Promise.race([client.connect(transport, { signal: lifetime }), aborted]);
    return await execute(client, lifetime);
  } catch (error) {
    signal.throwIfAborted();
    const unauthorized = error instanceof UnauthorizedError || error.name === 'UnauthorizedError';
    if (error.status === 401 || error.code === 401 || error.code === 403 || unauthorized) {
      throw Object.assign(new Error('认证失败，请检查凭据或重新授权。'), {
        authRejected: error.status === 401 || error.code === 401 || unauthorized,
      });
    }
    if (lifetime.aborted) throw new Error('连接器请求超时。');
    throw new Error(config.transportType === 'stdio' ? 'MCP 进程连接失败，请检查启动命令、参数和环境变量。'
      : 'MCP 请求失败，请检查服务地址、凭据和网络连接。', { cause: error });
  } finally {
    lifetime.removeEventListener('abort', onAbort);
    // Some servers maintain a logical session separate from the HTTP connection.
    if (transport.sessionId && !lifetime.aborted) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

export async function discoverTools(client, signal) {
  const found = new Map();
  const cursors = new Set();
  let cursor;
  do {
    const page = await client.listTools({ cursor }, { signal });
    for (const item of page.tools) {
      if (item.name.length > 128) continue;
      if (JSON.stringify(item.inputSchema).length > 32_768 || found.size >= 500) {
        throw new Error('连接器工具清单超过支持的大小。');
      }
      found.set(item.name, { name: item.name, description: item.description?.slice(0, 1800) ?? '', schema: item.inputSchema });
    }
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 30)) throw new Error('工具清单分页未完成。');
    cursors.add(cursor);
  } while (cursor);
  return [...found.values()];
}
