import assert from 'node:assert/strict';
import test from 'node:test';
import { AdaptiveVoiceVad } from '../lib/voice-vad.js';

const BYTES_PER_MS = 32;

function pcm(ms, amplitude = 2_000) {
  const audio = Buffer.alloc(ms * BYTES_PER_MS);
  if (amplitude !== 0) {
    for (let offset = 0; offset < audio.length; offset += 2) {
      audio.writeInt16LE(offset % 4 === 0 ? amplitude : -amplitude, offset);
    }
  }
  return audio;
}

function silence(ms) {
  return pcm(ms, 0);
}

function eventsExceptAudio(events) {
  return events.filter(({ type }) => type !== 'audio').map(({ sample, ...event }) => event);
}

function collectedAudio(events) {
  return Buffer.concat(events.filter(({ type }) => type === 'audio').map(({ audio }) => audio));
}

test('VAD filters short noise bursts and retains a weak onset within the 400 ms pre-roll', () => {
  const vad = new AdaptiveVoiceVad();
  const weakOnset = Buffer.concat([pcm(120, 350), pcm(180, 450)]);
  assert.deepEqual(vad.push(pcm(10, 32_000)), []);
  assert.deepEqual(vad.push(silence(500)), []);
  assert.deepEqual(vad.push(weakOnset), []);
  assert.deepEqual(vad.push(pcm(90)), []);
  assert.equal(vad.isRecording, false);

  const start = vad.push(pcm(30));
  assert.deepEqual(start.map(({ type }) => type), ['started', 'audio']);
  assert.equal(vad.isRecording, true);
  // The first 100 ms of confirmed speech shares the buffer with the weak onset.
  assert.deepEqual(collectedAudio(start), Buffer.concat([weakOnset, pcm(120)]));
  assert.deepEqual(collectedAudio(vad.push(pcm(30))), pcm(30));
});

test('VAD confirmation and PCM remain consistent across split input frames', () => {
  const vad = new AdaptiveVoiceVad();
  const audio = Buffer.concat([silence(60), pcm(100), pcm(20, 1_000), silence(800)]);
  const events = [];
  for (let offset = 0; offset < audio.length; offset += 173) {
    events.push(...vad.push(audio.subarray(offset, offset + 173)));
  }
  assert.deepEqual(eventsExceptAudio(events), [{ type: 'started' }, { type: 'ended', reason: 'silence' }]);
  assert.deepEqual(collectedAudio(events), audio);
  assert.equal(vad.isRecording, false);
});

test('VAD uses exact voiced-span cutoff durations and excludes trailing silence', () => {
  const scenarios = [
    [4_900, 800], [5_000, 800], [5_010, 1_200],
    [9_970, 1_200], [10_000, 1_200], [10_010, 1_500],
    [19_970, 1_500], [20_000, 1_500], [20_010, 3_000],
    [39_970, 3_000], [40_000, 3_000], [40_010, 10_000],
  ];
  for (const [spokenMs, silenceMs] of scenarios) {
    const vad = new AdaptiveVoiceVad();
    const expectedStart = [{ type: 'started' }];
    if (spokenMs > 40_000) expectedStart.push({ type: 'manual-available' });
    assert.deepEqual(eventsExceptAudio(vad.push(pcm(spokenMs))), expectedStart, 'speech ' + spokenMs);
    assert.deepEqual(eventsExceptAudio(vad.push(silence(silenceMs - 10))), [], 'before silence threshold at ' + spokenMs);
    assert.equal(vad.isRecording, true);
    assert.deepEqual(eventsExceptAudio(vad.push(silence(10))), [{ type: 'ended', reason: 'silence' }], 'end at ' + spokenMs);
    assert.equal(vad.isRecording, false);
    assert.equal(vad.canFinishManually, false);
  }
});

test('VAD expands a bucket when speech resumes through an in-turn pause', () => {
  const vad = new AdaptiveVoiceVad();
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(4_900))), [{ type: 'started' }]);
  assert.deepEqual(eventsExceptAudio(vad.push(silence(700))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(100))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(silence(1_190))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(silence(10))), [{ type: 'ended', reason: 'silence' }]);
});

test('VAD timestamps the real onset and automatic boundary across buffered samples', () => {
  const vad = new AdaptiveVoiceVad();
  const samplesPerMs = BYTES_PER_MS / 2;
  const audio = Buffer.concat([silence(200), pcm(250), silence(3_800), pcm(250)]);
  const split = audio.length - 200 * BYTES_PER_MS + 1;
  const events = [...vad.push(audio.subarray(0, split)), ...vad.push(audio.subarray(split))];
  assert.deepEqual(events.filter(({ type }) => type === 'started' || type === 'ended'), [
    { type: 'started', sample: 200 * samplesPerMs },
    { type: 'ended', reason: 'silence', sample: 1_250 * samplesPerMs },
    { type: 'started', sample: 4_250 * samplesPerMs },
  ]);
  assert.equal(vad.processedSamples, 4_500 * samplesPerMs);
});

test('VAD exposes manual submission once and keeps a long utterance open while speech continues', () => {
  const vad = new AdaptiveVoiceVad();
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(40_000))), [{ type: 'started' }]);
  assert.equal(vad.canFinishManually, false);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(10))), [{ type: 'manual-available' }]);
  assert.equal(vad.canFinishManually, true);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(60_000))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(silence(9_990))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(200))), []);
  assert.deepEqual(eventsExceptAudio(vad.push(silence(9_990))), []);
  assert.deepEqual(vad.finish(), [{ type: 'ended', reason: 'manual' }]);
  assert.equal(vad.canFinishManually, false);
  assert.equal(vad.isRecording, false);
  assert.deepEqual(vad.finish(), []);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(100))), [{ type: 'started' }]);
});

test('VAD finish delivers buffered full samples and resets inactive candidates', () => {
  const vad = new AdaptiveVoiceVad();
  assert.deepEqual(vad.push(pcm(90)), []);
  assert.deepEqual(vad.finish(), []);
  assert.deepEqual(vad.push(pcm(10)), []);
  assert.deepEqual(eventsExceptAudio(vad.push(pcm(90))), [{ type: 'started' }]);

  const tail = pcm(5, 600);
  assert.deepEqual(vad.push(Buffer.concat([tail, new Uint8Array(1)])), []);
  const finish = vad.finish();
  assert.deepEqual(finish.map(({ type }) => type), ['audio', 'ended']);
  assert.deepEqual(collectedAudio(finish), tail);
  assert.deepEqual(vad.finish(), []);
  vad.push(pcm(90));
  vad.reset();
  assert.deepEqual(vad.push(pcm(10)), []);
});
