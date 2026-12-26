// Runs in a fork with the production JSON transport and a deterministic runtime.
import { runHostProcess } from '../generated/host-process.js';

runHostProcess(async ({ systemPaths, checkBrowser, notifyProject, notifyCompletion, credentialCrypto }) => {
  let cancelled = 0;
  return {
    boot: () => [{ kind: 'global', name: 'example', value: systemPaths.desktop }],
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/empty') return new Response(null, { status: 204 });
      if (path === '/completed') {
        notifyCompletion({ conversationId: 'session-chat', title: '核对报价', preview: '已核对。\n数据一致。',
          prompt: 'private', answer: 'private' });
        return new Response(null, { status: 204 });
      }
      if (path === '/crypto') {
        return new Response(await credentialCrypto.decrypt(await credentialCrypto.encrypt('test-value')));
      }
      if (path === '/browser') {
        const verdict = await checkBrowser({ sample: true }, request.signal, async details => details.token === 'match');
        return Response.json(verdict);
      }
      if (path === '/cancel') {
        return new Response(new ReadableStream({ cancel() { cancelled++; } }));
      }
      if (path === '/status') return Response.json({ cancelled });
      if (path === '/wait') {
        notifyProject('waiting');
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        cancelled++;
        return new Response(null, { status: 204 });
      }
      const data = new Uint8Array(await request.arrayBuffer());
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(data.subarray(0, 2));
          controller.enqueue(data.subarray(2));
          controller.close();
        },
      }), { status: 202, headers: { 'x-token': request.headers.get('x-token') } });
    },
    async openStream(endpoint, input, uplink, signal) {
      if (endpoint === 'error') throw new Error('invalid endpoint');
      if (endpoint === 'hang') {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        cancelled++;
        return (async function* () {})();
      }
      const values = [];
      if (uplink) for await (const value of uplink) values.push(value);
      return (async function* () {
        yield { input, values };
        if (endpoint === 'fail-after-item') throw new Error('broken stream');
      })();
    },
    streamFailure: error => ({ code: 'test/error', message: error.message, details: { source: 'test' } }),
    async close() {},
  };
});
