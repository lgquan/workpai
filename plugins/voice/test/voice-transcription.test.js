import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { transcribeBailianPcm } from '../lib/voice-transcription.js';

test('one-shot transcription waits for Bailian setup and commits the complete clip without generating a response', async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(resolve);
  }));
  await once(server, 'listening');
  const frames = [];
  server.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer fixture');
    const send = body => socket.send(JSON.stringify(body));
    socket.on('message', raw => {
      const event = JSON.parse(String(raw));
      frames.push(event);
      if (event.type === 'session.update') send({ type: 'session.updated' });
      if (event.type === 'input_audio_buffer.commit') {
        send({ type: 'conversation.item.input_audio_transcription.delta', text: '暂存' });
        send({ type: 'conversation.item.input_audio_transcription.completed', transcript: ' 最终转写。 ' });
      }
    });
    send({ type: 'session.created' });
  });
  const url = 'ws://127.0.0.1:' + server.address().port;
  const pcm = Buffer.alloc(20_000, 63);
  const result = await transcribeBailianPcm(url, 'fixture', ['玛瑞娜', '娜娜'], pcm, AbortSignal.timeout(2000));
  assert.equal(result, '最终转写。');
  assert.deepEqual(frames.map(event => event.type), [
    'session.update', 'input_audio_buffer.append', 'input_audio_buffer.append', 'input_audio_buffer.commit',
  ]);
  assert.deepEqual(frames[0].session.input_audio_transcription, { model: 'fun-asr', corpus: { vocabulary: { 玛瑞娜: 5, 娜娜: 5 } } });
  assert.deepEqual(Buffer.concat(frames.slice(1, 3).map(event => Buffer.from(event.audio, 'base64'))), pcm);
});
