import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopBlackboard } from './marina-blackboard.mjs';

const source = { id: 'G1', kind: 'act', status: 'ready', version: 1, requires: [], confirmed: true };
const destination = { ...source, id: 'G2', requires: ['G1'] };
const completed = { ...source, status: 'done' };

function page(id, values, document = 'private document') {
  const controls = Object.entries(values).map(([name, value], i) => ({
    id: 'c' + i, context: 'third group', role: 'Edit', name, value, x: 8375, y: 1,
  }));
  return {
    frame: { id, foreground: 'native handle', at: 100 + id, data: Buffer.from('screenshots') },
    document, controls,
    identities: Object.fromEntries(controls.map(item => [item.id, { key: 'secret-' + item.id, path: 'private path' }])),
  };
}

function observe(board, view, goal = source) {
  const facts = view.controls.map(item => ({
    subject: item.context, field: item.name, value: item.value, control: item.id,
  }));
  board.observe({ goal, view, decision: { facts } });
}

function read(board, goal = source, goals = [goal]) {
  return board.context({ goal, goals }).blackboard;
}

test('multiple source fields survive receipt trimming and a covered window, scoped to dependencies', () => {
  const events = [];
  const board = createDesktopBlackboard({ trace: (name, args) => events.push([name, args]) });
  const view = page(1, { title: 'Private title', number: 'A-475' });
  observe(board, view);
  for (let i = 1; i <= 14; i++) {
    board.observe({ goal: source, view: page(i + 1, {}, 'other window'), receipt: { step: i }, decision: {} });
  }
  const goals = [completed, destination];
  const result = read(board, destination, goals);
  assert.deepEqual(result.facts.map(fact => fact.value), ['A-475', 'Private title']);
  assert.deepEqual(result.facts[0].source, {
    window: 1, document: 1, observation: 1, at: 101, step: 0, channel: 'uia',
  });
  assert.ok(result.facts.every(fact => fact.goal === 'G1' && fact.state === 'observed'));
  assert.doesNotMatch(JSON.stringify(result), /secret-|8375|private path|private document|native handle|screenshots|c0/);
  assert.doesNotMatch(JSON.stringify(events), /Private title|A-475/);
  assert.equal(events.at(-1)[1].samples, JSON.stringify(result).length);
  const other = { ...source, id: 'G3' };
  assert.equal(read(board, other, [...goals, other]), undefined);
  const indirect = { ...other, requires: [destination.id] };
  assert.equal(read(board, indirect, [completed, { ...destination, status: 'done' }, indirect]).facts.length, 2);
});

test('new values supersede one source only and never mutate an in-flight model request', () => {
  const board = createDesktopBlackboard();
  observe(board, page(1, { number: 'A-475' }));
  const before = read(board);
  observe(board, page(2, { number: 'A-476' }));
  observe(board, page(3, { number: 'A-900' }, 'reopened document'));
  const { facts } = read(board);
  assert.equal(before.facts[0].state, 'observed');
  assert.deepEqual(facts.map(f => [f.value, f.state]), [
    ['A-900', 'observed'], ['A-476', 'observed'], ['A-475', 'superseded'],
  ]);
  assert.notEqual(facts[0].source.document, facts[1].source.document);
  assert.equal(facts[1].replaces, before.facts[0].id);
  const recycled = page(4, { number: 'A-999' });
  recycled.identities.c0.key = 'different instance';
  observe(board, recycled);
  assert.equal(read(board).facts.filter(fact => fact.state === 'conflict').length, 2);
  observe(board, recycled);
  assert.equal(read(board).facts[0].state, 'conflict');
  recycled.frame.id++;
  observe(board, recycled);
  const resolved = read(board).facts;
  assert.equal(resolved[0].state, 'observed');
  assert.equal(resolved.find(fact => fact.value === 'A-476').state, 'superseded');
});

test('new goal versions, cancellation, pause and exit isolate old observations', () => {
  const board = createDesktopBlackboard();
  observe(board, page(1, { number: 'A-475' }));
  board.pause();
  assert.equal(read(board).facts[0].value, 'A-475');
  const revised = { ...source, version: 2 };
  assert.equal(read(board, revised), undefined);
  observe(board, page(2, { number: 'A-476' }), revised);
  assert.deepEqual(read(board, destination, [{ ...revised, status: 'cancelled' }, destination]),
    { facts: [], missing: true });
  observe(board, page(3, { number: 'A-477' }));
  board.close();
  observe(board, page(4, { number: 'A-478' }));
  assert.deepEqual(board.context({ goal: source, goals: [source] }), {});
  assert.equal(read(createDesktopBlackboard()), undefined);
});

test('a correction keeps the receipt on the queue but replaces stale direct and indirect sources', () => {
  const board = createDesktopBlackboard();
  const previousWrite = { ...destination, status: 'done', factSources: ['G1'] };
  const corrected = { ...completed, id: 'G4', corrects: 'G1', requires: ['G1'] };
  const followup = { ...source, id: 'G3', requires: ['G2', 'G4'], recheckSources: ['G2'],
    factSources: ['G4'], requiredVersions: { G2: 1, G4: 1 } };
  const goals = [completed, previousWrite, followup, corrected];
  observe(board, page(1, { number: 'old source' }), completed);
  observe(board, page(2, { written: 'old result' }), previousWrite);
  assert.equal(read(board, corrected, goals), undefined);
  assert.deepEqual(read(board, followup, goals), { facts: [], missing: true });
  observe(board, page(3, { number: 'replacement' }), corrected);
  assert.deepEqual(read(board, followup, goals).facts.map(fact => fact.value), ['replacement']);
  const orderOnly = { ...followup, recheckSources: undefined };
  assert.deepEqual(read(board, orderOnly, goals).facts.map(fact => fact.value), ['replacement']);
  const stale = { ...followup, requiredVersions: { G2: 1, G4: 2 } };
  assert.deepEqual(read(board, stale, goals), { facts: [], missing: true });
});

test('a visual reading needs two distinct observations, unsupported claims stay unverified', () => {
  const board = createDesktopBlackboard();
  const fact = { subject: 'group', field: 'label', value: 'sample', control: '' };
  function report(id, fields = fact) {
    board.observe({ goal: source, view: page(id, {}), image: true, decision: { facts: [fields] } });
    return read(board).facts[0];
  }
  assert.equal(report(1).state, 'unverified');
  assert.equal(report(1).state, 'unverified');
  assert.equal(report(2).state, 'observed');
  const claim = { ...fact, field: 'invalid id', control: 'c8' };
  assert.equal(report(3, claim).source.channel, 'model');
  assert.equal(report(4, claim).state, 'unverified');
  for (const id of [5, 6]) {
    board.observe({ goal: source, view: page(id, {}), image: true, decision: { retain: 'maybe blue' } });
  }
  assert.equal(read(board).facts[0].state, 'unverified');
});

test('a real editor value cannot validate the wrong group, label or a conflicting visual claim', () => {
  for (const change of [{ subject: '第二组' }, { field: '标题' }, { value: '编号' }, { control: '', value: '456' }]) {
    const board = createDesktopBlackboard();
    const reading = { subject: '第一组', field: '编号', value: '123', control: 'c0', ...change };
    for (const id of [1, 2]) {
      const view = page(id, { 编号: '123' });
      view.controls[0].context = '资料 / 第一组';
      board.observe({ goal: source, view, image: true, decision: { facts: [reading] } });
    }
    const next = { ...destination, factSources: ['G1'] };
    const data = read(board, next, [completed, next]);
    assert.equal(data.missing, true);
    assert.equal(data.facts[0].state, 'unverified');
    assert.equal(data.facts[0].source.channel, 'model');
  }
});

test('a Text name can be a value, with its field and subject checked separately across windows', () => {
  const board = createDesktopBlackboard();
  const view = page(1, {});
  view.controls = [
    { id: 'c1', role: 'Text', name: 'A-475', context: '资料 / 第三组 / 编号：' },
    { id: 'c2', role: 'Text', name: '草稿', context: '第三组' },
    { id: 'c3', role: 'Text', name: '18' },
    { id: 'c4', role: 'Text', name: 'B-667', context: '第二组 / 编号' },
  ];
  const facts = [
    { subject: '第三组', field: '编号', value: 'A-475', control: 'c1' },
    { subject: '第三组', field: '标题', value: '草稿', control: 'c2' },
    { subject: '', field: '总数', value: '18', control: 'c3' },
    { subject: '第四组', field: '编号', value: 'B-667', control: 'c4' },
  ];
  board.observe({ goal: source, view, image: true, decision: { facts } });
  const next = { ...destination, factSources: ['G1'] };
  const other = page(2, {}, 'destination');
  other.frame.foreground = 'other window';
  const data = board.context({ goal: next, goals: [completed, next], view: other }).blackboard;
  assert.deepEqual(data.facts.map(f => [f.value, f.source.channel, f.state]), [
    ['B-667', 'model', 'unverified'], ['18', 'uia', 'unverified'], ['草稿', 'uia', 'unverified'],
    ['A-475', 'uia', 'observed'],
  ]);
});

test('minor label formatting differences preserve source and replacement history', () => {
  const board = createDesktopBlackboard();
  for (const id of [1, 2]) {
    const view = page(id, { Number: 'A-' + id });
    const reading = { subject: 'Third Group', field: id === 1 ? 'number' : 'Number：',
      value: view.controls[0].value, control: 'c0' };
    board.observe({ goal: source, view, decision: { facts: [reading] } });
  }
  const data = read(board);
  assert.deepEqual(data.facts.map(f => f.state), ['observed', 'superseded']);
  assert.equal(data.facts[0].replaces, data.facts[1].id);
});

test('legacy retained notes are scoped and de-duplicated against the planner memory', () => {
  const board = createDesktopBlackboard();
  const view = page(1, { number: 'A-475', extra: 'unrelated' });
  const retain = 'Before switching, read A-475.';
  board.observe({ goal: source, view, decision: { retain } });
  const memory = { retained: { version: 1, text: retain } };
  assert.equal(board.context({ goal: source, goals: [source], memory }).blackboard, undefined);
  const { facts } = read(board, destination, [completed, destination]);
  assert.deepEqual(facts.map(fact => fact.value), ['A-475']);
});

test('clipped values, oversized payloads and skipped facts are never silently truncated', () => {
  const board = createDesktopBlackboard();
  const clipped = page(0, { partial: 'short from multiple visible runs' });
  clipped.controls[0].valueTruncated = true;
  observe(board, clipped);
  assert.equal(read(board).facts[0].state, 'unverified');
  observe(board, page(1, { full: 'x'.repeat(512) }));
  assert.equal(read(board).facts[0].state, 'unverified');
  observe(board, page(2, { long: 'x'.repeat(513) }));
  assert.equal(read(board).missing, true);
  for (let i = 0; i < 10; i++) observe(board, page(i + 3, { ['quoted-' + i]: '"'.repeat(450) }));
  const result = read(board);
  assert.ok(JSON.stringify(result).length <= 2000);
  assert.equal(result.missing, true);
  assert.equal(result.facts[0].value.length, 450);
});

test('eviction prefers unreferenced goals and never mutates the queue or unresolved receipts', () => {
  const board = createDesktopBlackboard();
  const unrelated = { ...completed, id: 'G3' };
  const goals = [completed, destination, unrelated];
  const receipt = Object.freeze({ step: 13, status: 'unknown' });
  observe(board, page(1, { number: 'A-475' }));
  for (let i = 0; i < 67; i++) {
    board.context({ goal: destination, goals });
    observe(board, page(i + 2, { ['field-' + i]: 'data-' + i }), unrelated);
  }
  assert.equal(read(board, destination, goals).facts[0].value, 'A-475');
  assert.equal(read(board, unrelated, goals).missing, true);
  for (let i = 0; i < 12; i++) observe(board, page(i + 70, { ['key-' + i]: 'data-' + i }), destination);
  board.observe({ goal: destination, view: page(82, {}), decision: {}, receipt });
  const result = read(board, destination, goals);
  assert.equal(result.missing, true);
  assert.equal(result.facts[0].goal, source.id);
  assert.ok(result.facts.length <= 8);
  assert.deepEqual(receipt, { step: 13, status: 'unknown' });
  assert.deepEqual(destination.requires, [source.id]);
});
