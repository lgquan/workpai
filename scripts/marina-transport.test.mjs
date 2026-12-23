import assert from 'node:assert/strict';
import test from 'node:test';
import { runTransportProbe } from './marina-transport.mjs';

const model = 'offline-vision-model';
const route = {
  model,
  baseUrl: 'https://offline.example/v1',
  apiKey: 'offline-test-key',
  protocol: 'openai-completions',
  acceptsImages: true,
  routeId: 'a'.repeat(64),
};

const usage = {
  prompt_tokens: 123,
  completion_tokens: 9,
  prompt_tokens_details: { cached_tokens: 17 },
  completion_tokens_details: { reasoning_tokens: 4 },
};

function jsonCompletion() {
  return {
    id: 'offline-completion',
    object: 'chat.completion',
    model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '{"pick":"0000"}' },
      finish_reason: 'stop',
    }],
    usage,
  };
}

function event(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function streamCompletion(signal, shouldCancel) {
  const first = {
    model,
    choices: [{ index: 0, delta: { content: '{"pick":"0000"}' } }],
  };
  const finish = {
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage,
  };
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      if (shouldCancel) {
        signal.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
        controller.enqueue(encoder.encode(event(first)));
        return;
      }
      controller.enqueue(encoder.encode(event(first) + event(finish) + 'data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('offline transport probe exercises the six modes and their request changes', async () => {
  const requests = [];
  const result = await runTransportProbe(route, {
    async fetchImpl(url, init) {
      const request = { url: String(url), ...init, parsedBody: JSON.parse(init.body) };
      requests.push(request);
      if (!request.parsedBody.stream) {
        return new Response(JSON.stringify(jsonCompletion()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return streamCompletion(init.signal, requests.length === 4);
    },
  });

  assert.deepEqual(result.rows.map(row => row.mode), [
    'cold', 'warm', 'buffered', 'cancel', 'replacement', 'reconnect',
  ]);
  assert.deepEqual(result.rows.map(row => row.attempts), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(result.rows.map(row => row.outcome), [
    'mismatch', 'mismatch', 'mismatch', 'locally-cancelled', 'mismatch', 'mismatch',
  ]);
  assert.ok(result.rows[3].cancelReturnMs >= 0);
  assert.equal(result.correction, 'separate-http-request');
  assert.equal(result.serverCancellation, 'unverified');
  assert.equal(result.rows.length, requests.length);

  assert.equal(requests.length, 6);
  assert.ok(requests.every(request => request.method === 'POST'));
  assert.ok(requests.every(request => request.url === 'https://offline.example/v1/chat/completions'));
  assert.equal(requests[0].parsedBody.stream, true);
  assert.equal(requests[1].parsedBody.stream, true);
  assert.equal(requests[2].parsedBody.stream, false);
  assert.equal(requests[2].parsedBody.stream_options, undefined);
  assert.equal(requests[2].headers.Accept, 'application/json');
  assert.equal(requests[3].signal.aborted, true);
  assert.equal(requests[4].parsedBody.stream, true);

  const userContent = request => request.parsedBody.messages[1].content;
  const textOf = request => userContent(request).find(part => part.type === 'text').text;
  const imageOf = request => userContent(request).find(part => part.type === 'image_url').image_url.url;
  assert.equal(imageOf(requests[0]), imageOf(requests[1]));
  assert.equal(imageOf(requests[0]), imageOf(requests[3]));
  assert.notEqual(imageOf(requests[0]), imageOf(requests[4]));
  assert.notEqual(textOf(requests[0]), textOf(requests[4]));
  assert.match(textOf(requests[0]), /上面一行/u);
  assert.match(textOf(requests[4]), /下面一行/u);
  assert.equal(imageOf(requests[0]), imageOf(requests[5]));

  for (const row of [result.rows[0], result.rows[1], result.rows[2], result.rows[4], result.rows[5]]) {
    assert.equal(row.httpStatus, 200);
    assert.equal(row.inputTokens, usage.prompt_tokens);
    assert.equal(row.outputTokens, usage.completion_tokens);
    assert.equal(row.cachedInputTokens, usage.prompt_tokens_details.cached_tokens);
    assert.equal(row.reasoningTokens, usage.completion_tokens_details.reasoning_tokens);
  }
});

test('offline transport probe records an HTTP authorization failure and stops', async () => {
  const requests = [];
  const result = await runTransportProbe(route, {
    async fetchImpl(_url, init) {
      requests.push(init);
      return new Response(JSON.stringify({ error: { code: 'Unauthorized' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].mode, 'cold');
  assert.equal(result.rows[0].attempts, 1);
  assert.equal(result.rows[0].outcome, 'failed');
  assert.equal(result.rows[0].httpStatus, 401);
});
