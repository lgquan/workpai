// Manual online comparison. Only generated test images and prompts leave this process.
import { createHash, randomInt } from 'node:crypto';
import sharp from 'sharp';
import { Agent, buildConnector, fetch } from 'undici';
import { createMarinaModels } from '../src/official/marina-models.mjs';

const schema = {
  type: 'object', additionalProperties: false, required: ['pick'],
  properties: { pick: { type: 'string' } },
};

async function sample(upper, lower, position) {
  const width = 512, height = 216;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="white"/>
    <g font-size="56" font-family="Arial" text-anchor="middle" fill="#202020">
      <text x="256" y="75">${upper}</text><text x="256" y="177">${lower}</text>
    </g>
  </svg>`;
  // The greyscale image has identical R and B channels, so raw RGBA is also BGRA.
  const data = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
  return {
    frame: { width, height, data }, expected: position === '上' ? upper : lower,
    context: { task: '读取图中' + position + '面一行的四位编号。' },
    instructions: '只返回一个 JSON 对象，pick 为包含指定编号的字符串。', schema,
  };
}

function measuredAgent(connections) {
  const connect = buildConnector({});
  return new Agent({
    connections: 1,
    connect(options, callback) {
      const start = performance.now();
      return connect(options, (error, socket) => {
        connections.push({ ok: !error, connectMs: Math.round(performance.now() - start) });
        callback(error, socket);
      });
    },
  });
}

// Supply a route already resolved by the host or use the standalone Ark CLI.
// Neither mode reads desktop credentials, captures the screen or executes actions.
export async function runTransportProbe(configuredRoute, { fetchImpl = fetch } = {}) {
  const numbers = new Set();
  while (numbers.size < 4) numbers.add(String(randomInt(1000, 10000)));
  const [a, b, c, d] = numbers;
  const original = await sample(a, b, '上');
  const replacement = await sample(c, d, '下');
  const rows = [];
  const connections = [];
  let agent = measuredAgent(connections);
  try {
    for (const mode of ['cold', 'warm', 'buffered', 'cancel', 'replacement', 'reconnect']) {
      if (mode === 'reconnect') {
        await agent.close();
        agent = measuredAgent(connections);
      }
      const { expected, ...args } = mode === 'replacement' ? replacement : original;
      const controller = new AbortController();
      const row = { mode, attempts: 0 };
      const before = connections.length;
      let stoppedAt;
      const { decide } = createMarinaModels({
        configuredRoute, decisionModel: 'configured:' + configuredRoute.routeId,
        fetchImpl(url, init) {
          let { body, headers } = init;
          if (mode === 'buffered') {
            const request = JSON.parse(body);
            request.stream = false;
            delete request.stream_options;
            body = JSON.stringify(request);
            headers = { ...headers, Accept: 'application/json' };
          }
          row.sentBytes = Buffer.byteLength(body);
          return fetchImpl(url, { ...init, body, headers, dispatcher: agent });
        },
        trace(event, stats) {
          if (event === 'request') row.attempts++;
          if (event === 'first' && mode === 'cancel') {
            stoppedAt = performance.now();
            controller.abort();
          }
          if (event !== 'response' && event !== 'model-error') return;
          const { requestBytes, ...timing } = stats.timing;
          Object.assign(row, timing, {
            httpStatus: stats.status, requested: stats.requested, actual: stats.effort,
            inputTokens: stats.inputTokens, outputTokens: stats.outputTokens,
            cachedInputTokens: stats.cachedInputTokens, reasoningTokens: stats.reasoningTokens,
          });
        },
      });
      const start = performance.now();
      try {
        const result = await decide({ ...args, signal: controller.signal });
        row.outcome = result?.pick === expected && Object.keys(result).length === 1 ? 'match' : 'mismatch';
        if (mode === 'cancel') row.interruption = 'no-stream-delta';
      } catch (error) {
        if (controller.signal.aborted) {
          row.outcome = 'locally-cancelled';
          row.cancelAtMs = stoppedAt - start;
          row.cancelReturnMs = performance.now() - stoppedAt;
        } else {
          row.outcome = 'failed';
          row.reason = error.code ?? 'unknown';
        }
      }
      row.totalMs = performance.now() - start;
      row.connections = connections.slice(before);
      rows.push(row);
      if (row.outcome === 'failed' && [401, 403, 429].includes(row.httpStatus)) break;
    }
  } finally {
    await agent.close();
  }
  return {
    protocol: configuredRoute.protocol, model: configuredRoute.model, rows,
    correction: 'separate-http-request', serverCancellation: 'unverified',
    midTurnInput: 'not-exposed-by-http-adapter', independentActions: 'not-exposed-by-http-adapter',
    webSocket: 'untested', realtimeAudioVideo: 'untested',
  };
}

if (import.meta.main) {
  const model = process.env.WORKPAI_PROBE_MODEL || 'deepseek-v4-1-flash-economy-261214';
  const baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
  const apiKey = process.env.ARK_API_KEY;
  if (!apiKey) {
    console.error('Set ARK_API_KEY in the process environment before the online probe.');
    process.exitCode = 1;
  } else {
    const result = await runTransportProbe({
      model, baseUrl, apiKey, protocol: 'openai-completions', acceptsImages: true,
      routeId: createHash('sha256').update(baseUrl + '/' + model).digest('hex'),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.rows.some(row => row.outcome === 'failed' || row.outcome === 'mismatch')) process.exitCode = 1;
  }
}
