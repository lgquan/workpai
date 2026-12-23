import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// Return text, a single { id, name, input } call, or undefined to control the transport directly.
export async function startWindowModel(answer) {
  let failure;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return response.writeHead(404).end();
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
      const reply = await answer(body, response);
      if (reply === undefined) return;
      const text = typeof reply === 'string';
      const content = text ? { content: reply } : {
        tool_calls: [{ ...(body.stream && { index: 0 }), id: reply.id, type: 'function',
          function: { name: reply.name, arguments: JSON.stringify(reply.input) } }],
      };
      const choice = { index: 0, finish_reason: text ? 'stop' : 'tool_calls',
        [body.stream ? 'delta' : 'message']: { role: 'assistant', ...content } };
      const data = JSON.stringify({ id: 'chatcmpl-' + randomUUID(), model: body.model,
        object: body.stream ? 'chat.completion.chunk' : 'chat.completion', choices: [choice],
        usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } });
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + data + '\n\ndata: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' }).end(data);
      }
    } catch (error) {
      failure ??= error;
      if (!response.headersSent) response.writeHead(400).end();
      else response.destroy();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
      if (failure) throw failure;
    },
  };
}
