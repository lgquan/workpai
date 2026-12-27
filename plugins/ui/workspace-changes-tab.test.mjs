import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createChangesReview, registerChangesTab } from './generated/workspace-changes-tab.js';

const summary = { available: true, range: 'all', upstream: 'origin/test', repository: 'demo', branch: 'test',
  revision: 'v1', fileCount: 2, additions: 2, deletions: 1 };
const files = [
  { id: 'one', path: 'a/示例.ts', status: 'modified', additions: 2, deletions: 1 },
  { id: 'two', path: 'b.txt', status: 'renamed', oldPath: 'c.txt', additions: 0, deletions: 0 },
];

function fixture() {
  let snapshot = { summary, range: summary.range, loading: false };
  const subscribers = new Set();
  const refreshes = [];
  const requests = [];
  const store = {
    observe(id) {
      assert.equal(id, 'session-a');
      return {
        getSnapshot: () => snapshot,
        setRange: range => update({ range, loading: true }),
        subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
      };
    },
    refresh(id) { refreshes.push(id); },
  };
  function update(next) {
    snapshot = { range: next.summary?.range ?? snapshot.range, ...next };
    for (const listener of subscribers) listener();
  }
  function request(url, options) {
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    assert.equal(options.cache, 'no-store');
    return new Promise(resolve => requests.push({
      signal: options.signal, pathname, query: Object.fromEntries(searchParams),
      respond(value, status = 200) { resolve(Response.json(value, { status })); },
    }));
  }
  return { store, update, refreshes, subscribers, requests, request };
}

test('the review reads only the selected patch, ignores late replies and retains selection by path across revisions', async () => {
  const { store, update, requests, subscribers, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, '/api/workspace/changes/files');
  assert.deepEqual(requests[0].query, { sessionId: 'session-a', revision: 'v1', range: 'all' });
  requests[0].respond({ revision: 'v1', files });
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.deepEqual(review.getSnapshot().files, files);

  review.select(files[0].path);
  assert.equal(requests[1].pathname, '/api/workspace/changes/diff');
  assert.deepEqual(requests[1].query, { sessionId: 'session-a', revision: 'v1', range: 'all', fileId: 'one' });
  review.select(files[1].path);
  assert.ok(requests[1].signal.aborted);
  requests[2].respond({ revision: 'v1', fileId: 'two', patch: 'current' });
  requests[1].respond({ revision: 'v1', fileId: 'one', patch: 'outdated' });
  await setImmediate();
  assert.equal(review.getSnapshot().diff.patch, 'current');
  update({ loading: true, summary });
  update({ loading: false, summary });
  assert.equal(requests.length, 3);

  update({ loading: false, summary: { ...summary, revision: 'v2' } });
  assert.equal(review.getSnapshot().diff, undefined);
  requests[3].respond({ revision: 'v2', files: [{ ...files[1], id: 'new-id' }] });
  await setImmediate();
  assert.deepEqual(requests[4].query, { sessionId: 'session-a', revision: 'v2', range: 'all', fileId: 'new-id' });
  update({ loading: false, summary: { ...summary, revision: 'v3' } });
  assert.ok(requests[4].signal.aborted);
  requests[5].respond({ revision: 'v3', files: [files[0]] });
  await setImmediate();
  assert.equal(review.getSnapshot().missing, true);
  assert.equal(review.getSnapshot().selected, undefined);
  review.select(files[0].path);
  stop();
  assert.ok(requests[6].signal.aborted);
  assert.equal(subscribers.size, 0);
});

test('changing range cancels old patches and reviews the same path against the newly selected baseline', async () => {
  const { store, update, requests, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  requests[0].respond({ revision: 'v1', files });
  await setImmediate();
  review.select(files[0].path);
  review.setRange('uncommitted');
  assert.ok(requests[1].signal.aborted);
  assert.equal(review.getSnapshot().summary, undefined);
  assert.equal(review.getSnapshot().files, undefined);
  assert.equal(review.getSnapshot().range, 'uncommitted');
  update({ loading: false, summary: { ...summary, range: 'uncommitted', upstream: undefined, revision: 'local' } });
  assert.equal(requests[2].query.range, 'uncommitted');
  requests[2].respond({ revision: 'local', files: [{ ...files[0], id: 'local-id' }] });
  await setImmediate();
  assert.deepEqual(requests[3].query, {
    sessionId: 'session-a', range: 'uncommitted', revision: 'local', fileId: 'local-id',
  });
  requests[3].respond({ revision: 'local', fileId: 'local-id', patch: 'current' });
  requests[1].respond({ revision: 'v1', fileId: 'one', patch: 'outdated' });
  await setImmediate();
  assert.equal(review.getSnapshot().diff.patch, 'current');
  review.setRange('all');
  assert.equal(review.getSnapshot().diff, undefined);
  update({ loading: false, summary });
  assert.equal(requests[4].query.range, 'all');
  stop();
});

test('expired revisions refresh once, aborted requests never refresh, and clean projects clear old patches', async () => {
  const { store, update, requests, refreshes, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  requests[0].respond({ revision: 'v1', files });
  await setImmediate();
  review.select(files[0].path);
  requests[1].respond({}, 409);
  await setImmediate();
  assert.deepEqual(refreshes, ['session-a']);
  update({ loading: false, summary });
  assert.equal(requests.length, 2);
  update({ loading: false, summary: { ...summary, revision: 'v2', fileCount: 0 } });
  assert.deepEqual(review.getSnapshot().files, []);
  assert.equal(review.getSnapshot().diff, undefined);
  update({ loading: false, summary: { ...summary, revision: 'v3' } });
  stop();
  requests.at(-1).respond({}, 409);
  await setImmediate();
  assert.equal(refreshes.length, 1);
});

test('continuously changing files cannot trigger an endless scan loop, even when each list succeeds', async () => {
  const { store, update, requests, refreshes, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  const next = revision => update({ loading: false, summary: { ...summary, revision } });
  const conflict = async () => {
    requests.at(-1).respond({}, 409);
    await setImmediate();
  };
  await conflict();
  assert.equal(refreshes.length, 1);
  next('v2');
  await conflict();
  assert.equal(refreshes.length, 1);
  assert.equal(review.getSnapshot().error, 'changing');
  review.refresh();
  assert.equal(refreshes.length, 2);
  next('v3');
  await conflict();
  assert.equal(refreshes.length, 3);
  next('v4');
  requests.at(-1).respond({ revision: 'v4', files });
  await setImmediate();
  review.select(files[0].path);
  await conflict();
  assert.equal(refreshes.length, 4);
  for (const revision of ['v5', 'v6']) {
    next(revision);
    requests.at(-1).respond({ revision, files });
    await setImmediate();
    assert.equal(requests.at(-1).query.fileId, 'one');
    await conflict();
    assert.equal(refreshes.length, 4);
  }
  next('v7');
  requests.at(-1).respond({ revision: 'v7', files });
  await setImmediate();
  requests.at(-1).respond({ revision: 'v7', fileId: 'one', patch: 'current' });
  await setImmediate();
  assert.equal(review.getSnapshot().diff.patch, 'current');
  next('v8');
  await conflict();
  assert.equal(refreshes.length, 5);
  stop();
});

test('backgrounding cancels file reads and resumes them only after a fresh foreground summary', async () => {
  const { store, update, requests, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  update({ loading: false, summary, paused: true });
  assert.ok(requests[0].signal.aborted);
  update({ loading: true, summary });
  assert.equal(requests.length, 1);
  update({ loading: false, summary });
  assert.equal(requests.length, 2);
  requests[1].respond({ revision: 'v1', files });
  await setImmediate();
  review.select(files[0].path);
  update({ loading: false, summary, paused: true });
  assert.ok(requests[2].signal.aborted);
  update({ loading: false, summary });
  assert.equal(requests[3].query.fileId, 'one');
  stop();
});

test('a refused file needs no patch request and a mismatched reply never replaces the selected content', async () => {
  const { store, update, requests, refreshes, request } = fixture();
  const review = createChangesReview('session-a', store, request);
  const stop = review.subscribe(() => {});
  const binary = { ...files[1], reason: 'binary' };
  requests[0].respond({ revision: 'v1', files: [files[0], binary] });
  await setImmediate();
  review.select(binary.path);
  assert.equal(requests.length, 1);
  assert.equal(review.getSnapshot().selected.reason, 'binary');
  review.select(files[0].path);
  requests[1].respond({ revision: 'v1', fileId: 'two', patch: 'wrong' });
  await setImmediate();
  assert.equal(review.getSnapshot().diff, undefined);
  assert.equal(review.getSnapshot().error, 'diff');
  review.refresh();
  update({ loading: true, summary });
  assert.deepEqual(refreshes, ['session-a']);
  assert.equal(requests.length, 2);
  update({ loading: false, summary });
  requests[2].respond({ revision: 'v1', files });
  await setImmediate();
  assert.equal(requests[3].query.fileId, 'one');
  update({ loading: false, error: 'unavailable' });
  assert.ok(requests[3].signal.aborted);
  assert.equal(review.getSnapshot().summary, undefined);
  assert.equal(review.getSnapshot().files, undefined);
  stop();
});

test('the tab uses a stable address, rejects foreign sessions, and renders the live review with localized controls', () => {
  let active = 'session-a';
  let locale = 'zh';
  let definition;
  const opened = [];
  const seats = {};
  const ctx = {
    sidebarRightTabs: { register(value) { definition = value; return () => {}; } },
    sidebarRight: { mounted: { getSnapshot: () => active }, openResource: address => opened.push(address) },
    effect: create => create(),
    slots: {
      inject: (_name, register) => register(),
      register({ name, key }, body) { assert.equal(key, definition.id); seats[name] = body; return () => {}; },
    },
  };
  const runtime = {
    uiText: (zh, en, ...values) => (locale === 'zh' ? zh : en).replace(/\{(\d+)\}/gu, (_, i) => values[i]),
    useUiLocale: () => locale,
  };
  const snapshot = { summary, range: 'all', files, selected: files[0], diff: {
    patch: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -4,2 +4,3 @@\n same\n-<script>\n+++added\n+second\n',
  } };
  const require = name => name === 'react'
    ? { ...React, useSyncExternalStore: () => snapshot }
    : new Proxy({}, { get: () => () => null });
  const open = registerChangesTab(ctx, runtime, require, fixture().store);
  open('session-a');
  open('session-a');
  assert.equal(opened[0], opened[1]);
  assert.match(opened[0], /^dsh-resource:\/\/workpai-changes\/session\/session-a$/u);
  assert.equal(definition.canOpen(opened[0]), true);
  assert.equal(definition.canOpen(opened[0] + '/other'), false);
  assert.equal(definition.canOpen('dsh-resource://changes-review/session/session-a/2/5'), false);
  assert.equal(definition.title(), 'Git 更改');
  const renderTitle = () => renderToStaticMarkup(React.createElement(seats['sidebar.right.pane.tab.title']));
  assert.match(renderTitle(), /title="Git 更改".*>更改<\/span>/u);
  const signal = new AbortController().signal;
  const render = (sessionId, visible = true) => renderToStaticMarkup(React.createElement(seats['sidebar.right.pane.tab'], {
    sessionId, useTabInfo: () => ({ tab: { contentId: opened[0], visible, signal } }),
  }));
  assert.equal(render('session-b'), '');
  assert.equal(render('session-a', false), '');
  const markup = render('session-a');
  assert.match(markup, /aria-label="更改范围"/u);
  assert.match(markup, /aria-pressed="true"[^>]*>全部更改<\/button>/u);
  assert.match(markup, /aria-pressed="false"[^>]*>未提交更改<\/button>/u);
  assert.match(markup, /origin\/test/u);
  assert.match(markup, /示例\.ts/u);
  assert.match(markup, /&lt;script&gt;/u);
  assert.match(markup, /\+\+added/u);
  assert.doesNotMatch(markup, /<script>|diff --git/u);
  assert.equal(markup.match(/data-change="\+">/gu)?.length, 2);
  assert.equal(markup.match(/data-change="-">/gu)?.length, 1);
  assert.match(markup, /<span>6<\/span><span>\+<\/span><code>second<\/code>/u);
  locale = 'en';
  assert.equal(definition.title(), 'Git changes');
  assert.match(renderTitle(), /title="Git changes".*>Changes<\/span>/u);
  assert.match(render('session-a'), /Refresh/u);
  snapshot.summary = { ...summary, upstream: undefined };
  assert.match(render('session-a'), /Showing only uncommitted changes/u);
  snapshot.range = 'uncommitted';
  snapshot.summary = { ...snapshot.summary, range: snapshot.range };
  const local = render('session-a');
  assert.match(local, /aria-pressed="false"[^>]*>All changes<\/button>/u);
  assert.match(local, /aria-pressed="true"[^>]*>Uncommitted changes<\/button>/u);
  assert.doesNotMatch(local, /Showing only uncommitted changes|origin\/test/u);
  snapshot.diff = { patch: '@@ -0,0 +1,600 @@\n' + '+new\n'.repeat(600) };
  const long = render('session-a');
  assert.match(long, /Show more lines/u);
  assert.ok(long.match(/<code>new<\/code>/gu).length <= 500);
  snapshot.files = Array.from({ length: 205 }, (_, i) => ({ ...files[0], id: String(i), path: 'file-' + i }));
  snapshot.selected = snapshot.files[202];
  assert.match(render('session-a'), /aria-pressed="true"/u);
  active = 'session-b';
  open('session-a');
  assert.equal(opened.length, 2);
});
