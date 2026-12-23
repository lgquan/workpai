import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { runTransportProbe } from './marina-transport.mjs';

const model = 'offline-transport-fixture';
const pick = '{"pick":"0000"}';

function sseResponse() {
  const chunk = value => `data: ${JSON.stringify(value)}\n\n`;
  return chunk({ model, choices: [{ index: 0, delta: { content: pick } }] }) +
    chunk({ model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 3 } }) + 'data: [DONE]\n\n';
}

function jsonResponse() {
  return JSON.stringify({
    id: 'fixture-completion', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: pick }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  });
}

test('real Undici transport reuses, reconnects, and observes an aborted SSE response', { timeout: 15_000 }, async () => {
  const socketIds = new WeakMap();
  const requests = [];
  const connections = [];
  let resolveAbortObserved;
  const abortObserved = new Promise(resolve => { resolveAbortObserved = resolve; });
  let nextSocketId = 0;
  let nextRequestId = 0;

  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsedBody = JSON.parse(body);
    let socketId = socketIds.get(request.socket);
    if (!socketId) {
      socketId = ++nextSocketId;
      socketIds.set(request.socket, socketId);
      connections.push(socketId);
    }
    const row = {
      id: ++nextRequestId,
      socketId,
      method: request.method,
      path: request.url,
      stream: parsedBody.stream,
      responseClosedEarly: false,
    };
    requests.push(row);
    response.on('close', () => {
      if (!response.writableEnded) {
        row.responseClosedEarly = true;
        if (row.id === 4) resolveAbortObserved(row);
      }
    });

    if (parsedBody.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (row.id === 4) {
        // The client aborts as soon as the first content delta arrives.
        response.write(`data: ${JSON.stringify({
          model, choices: [{ index: 0, delta: { content: pick } }],
        })}\n\n`);
        return;
      }
      response.end(sseResponse());
      return;
    }

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(jsonResponse());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const route = {
    model,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'offline-local-fixture-key',
    protocol: 'openai-completions',
    acceptsImages: true,
    routeId: 'b'.repeat(64),
  };

  let result;
  try {
    result = await runTransportProbe(route);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The server did not observe the cancelled response closing.')), 1500);
      abortObserved.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  assert.equal(requests.length, 6);
  assert.ok(requests.every(row => row.method === 'POST' && row.path === '/v1/chat/completions'));
  assert.deepEqual(requests.map(row => row.stream), [true, true, false, true, true, true]);

  const [cold, warm, buffered, cancelled, replacement, reconnect] = requests;
  assert.equal(cold.socketId, warm.socketId, 'cold and warm requests should share one TCP connection');
  assert.equal(cold.socketId, buffered.socketId, 'buffered mode should reuse the same live connection');
  assert.equal(cancelled.responseClosedEarly, true, 'the server should observe the client abort the SSE body');
  assert.notEqual(reconnect.socketId, replacement.socketId,
    'runTransportProbe closes the old Agent before its explicit reconnect mode');
  assert.ok(connections.length >= 3, 'cancellation and explicit reconnect should require fresh sockets');

  assert.deepEqual(result.rows.map(row => row.mode), [
    'cold', 'warm', 'buffered', 'cancel', 'replacement', 'reconnect',
  ]);
  assert.equal(result.rows[0].connections.length, 1);
  assert.equal(result.rows[1].connections.length, 0);
  assert.equal(result.rows[2].connections.length, 0);
  assert.equal(result.rows[3].outcome, 'locally-cancelled');
  assert.equal(result.rows[5].connections.length, 1);
  assert.equal(result.serverCancellation, 'unverified');
  assert.equal(result.midTurnInput, 'not-exposed-by-http-adapter');
});
