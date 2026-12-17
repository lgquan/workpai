import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createDesktopIdleWatch } from './desktop-idle.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const power = new EventEmitter();
  power.getSystemIdleTime = () => Math.floor((Date.now() - (power.lastInput ?? 0)) / 1000);
  power.getSystemIdleState = threshold => power.state ?? (power.getSystemIdleTime() >= threshold ? 'idle' : 'active');
  const results = [];
  const media = { started: 0, stopped: 0 };
  const watch = createDesktopIdleWatch(power, (id, idle) => results.push([id, idle]), onPlaying => {
    media.play = onPlaying;
    media.started++;
    return () => { media.stopped++; };
  });
  t.after(watch.close);
  return { power, watch, results, media, tick: ms => t.mock.timers.tick(ms) };
}

test('each result needs three full minutes even on an idle PC, sharing a single media probe', t => {
  const { watch, results, tick, media } = fixture(t);
  watch.start('one');
  tick(40_000);
  watch.start('two');
  tick(139_999);
  assert.deepEqual(results, []);
  tick(1);
  assert.deepEqual(results, [['one', true]]);
  assert.equal(media.started, 1);
  assert.equal(media.stopped, 0);
  watch.cancel('one');
  media.play();
  tick(180_000);
  assert.deepEqual(results, [['one', true], ['two', false]]);
  assert.equal(media.stopped, 1);
});

test('user input, unlock and sleep end the watch instead of postponing old reminders', t => {
  const { power, watch, results, tick } = fixture(t);
  watch.start('first');
  tick(10_000);
  power.lastInput = Date.now();
  watch.start('second');
  tick(5000);
  assert.deepEqual(results, [['first', false]]);
  tick(175_000);
  watch.cancel('second');
  power.state = 'locked';
  watch.start('locked');
  power.getSystemIdleTime = () => 0;
  tick(180_000);
  watch.cancel('locked');
  watch.start('unlock');
  power.emit('unlock-screen');
  watch.start('sleep');
  power.emit('suspend');
  tick(600_000);
  power.emit('resume');
  assert.deepEqual(results, [['first', false], ['second', true], ['locked', true], ['unlock', false], ['sleep', false]]);
});

test('monitoring continues through delivery preparation until cancelled, interrupted or expired', t => {
  const { power, watch, results, tick, media } = fixture(t);
  for (const id of ['keyboard', 'unlock', 'video', 'expired', 'sent']) {
    watch.start(id);
    tick(180_000);
    tick(1000);
    assert.deepEqual(results.splice(0), [[id, true]]);
    assert.equal(media.started - media.stopped, 1);
    if (id === 'keyboard') power.lastInput = Date.now();
    if (id === 'unlock') power.emit('unlock-screen');
    if (id === 'video') media.play();
    if (id === 'sent') watch.cancel(id);
    tick(id === 'expired' ? 15_000 : 250);
    assert.deepEqual(results.splice(0), id === 'sent' ? [] : [[id, false]]);
    assert.equal(media.started, media.stopped);
  }
});

test('unavailable state, overdue timers and closing safely discard candidates', t => {
  const { power, watch, results, tick, media } = fixture(t);
  power.state = 'unknown';
  watch.start('unknown');
  tick(180_000);
  power.state = 'idle';
  watch.start('late');
  tick(360_000);
  watch.start('read');
  watch.cancel('read');
  watch.start('closing');
  watch.close();
  tick(180_000);
  assert.deepEqual(results, [['unknown', false], ['late', false]]);
  assert.equal(media.started, media.stopped);
  assert.equal(power.listenerCount('unlock-screen'), 0);
});
