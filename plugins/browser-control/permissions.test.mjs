import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createBrowserControl } from './desktop.mjs';
import { createNativeSidebarBrowser } from './native-tools.mjs';

const click = name => ({ action: 'click', target: { name } });
const enter = name => ({ action: 'press', key: 'Enter', target: { name } });
const fill = name => ({ action: 'fill', text: 'WorkPai', target: { name } });

test('Marina supplies full access only through the browser adapter and retains approval requests', async t => {
  const listeners = new Map();
  const tools = new Map();
  const agent = { id: 'marina', ctx: { tools: { register: tool => tools.set(tool.name, tool) } } };
  const approvals = [];
  const ctx = {
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name); },
    approval: { async request({ reason }) { approvals.push(reason); return 'denied'; } },
  };
  const browser = createNativeSidebarBrowser(ctx, async (request, signal, confirm) => {
    if (request.operation !== 'act') return;
    assert.equal(request.access, 'full-access');
    assert.equal(await confirm({ action: 'click', origin: 'https://example.test', label: '发布' }, signal), false);
    return { status: 'stopped' };
  }, id => id === agent.id);
  t.after(() => browser.close());
  browser.register(agent);
  await listeners.get('agent/pre-step')({ agent, turn: 1, signal: t.signal }, () => {});
  const tool = tools.get('browser_act_on_page');
  const result = await tool.execute({ steps: [click('发布')] }, { signal: t.signal, name: tool.name, callId: 'act' });
  assert.equal(result.status, 'stopped');
  assert.match(approvals[0], /发布/u);
});

test('sidebar actions follow host access and recheck the current DOM before acting',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 30_000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <button aria-expanded="false">目录</button><input type="search" placeholder="搜索">
      <form role="search" action="/find"><input placeholder="关键词"><button id="search-submit">查找</button></form>
      <button>确定</button><button><svg></svg></button><a href="/view">Release notes</a>
      <input placeholder="备注"><button>预览</button><button>发布</button>
      <button aria-expanded="false">Delete</button><a href="/checkout">付款</a>
      <form method="post"><input placeholder="地址"><button>继续</button></form>
      <script>document.addEventListener('submit', event => event.preventDefault());
      document.addEventListener('click', event => { event.preventDefault(); document.title = event.target.innerText; });</script>` }));
    await page.goto('https://example.test/');
    let changeAction = false;
    const guest = {
      isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => page.url(), getTitle: () => 'Fixture',
      async executeJavaScriptInIsolatedWorld(_world, [{ code }]) {
        const result = await page.evaluate(code);
        if (changeAction && result.ref && result.label === '预览') {
          changeAction = false;
          await page.getByText('预览').evaluate(node => { node.dataset.action = 'delete'; });
        }
        return result;
      },
      capturePage: async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from('image') }),
    };
    const lease = 'fixture';
    const { handle, rendererResult } = createBrowserControl({ send: (_, request) => rendererResult(request.id, { lease }) }, () => guest);
    const asks = [];
    let allow = false;
    const control = (access, operation, steps) => handle({ access, operation, runId: access, sessionId: 'session',
      target: { lease }, input: { steps } }, t.signal, details => { asks.push(details.label); return allow; });
    for (const access of ['read-only', 'workspace-write', 'full-access']) {
      const act = (...steps) => control(access, 'act', steps);
      asks.length = 0;
      await assert.rejects(act(click('预览')), /请先查看/u);
      assert.ok((await control(access, 'read')).page);
      assert.ok((await control(access, 'screenshot')).image);
      assert.equal((await act(click('目录'), fill('搜索'), enter('搜索'))).status, 'completed');
      assert.equal((await act(fill('关键词'), enter('关键词'), click('查找'))).status, 'completed');
      assert.deepEqual(asks, []);
      for (const step of [fill('备注'), click('预览'), enter('备注')]) {
        const ordinary = await act(step);
        assert.equal(ordinary.status, access === 'full-access' ? 'completed' : 'stopped');
      }
      assert.deepEqual(asks, access === 'full-access' ? [] : ['备注', '预览', '备注']);
      for (const step of [click('发布'), click('Delete'), click('付款'), click('继续'), enter('地址'), click('确定')]) {
        assert.equal((await act(step)).status, 'stopped');
        assert.equal(asks.at(-1), step.target.name);
      }
    }
    const act = (...steps) => control('full-access', 'act', steps);
    const unnamed = (await control('full-access', 'read')).page.controls.find(item => !item.name);
    assert.equal((await act({ action: 'click', target: { ref: unnamed.ref } })).status, 'stopped');
    const batch = await act(click('目录'), fill('备注'), click('发布'), click('预览'));
    assert.equal(batch.failedStep, 2);
    assert.equal(batch.completed.length, 2);
    assert.equal(await page.title(), '目录');
    changeAction = true;
    const changed = await act(click('预览'));
    assert.equal(changed.status, 'stopped');
    assert.match(changed.reason, /操作已变化/u);
    assert.equal(await page.title(), '目录');
    allow = true;
    assert.equal((await control('full-access', 'act', [click('发布')])).status, 'completed');
    assert.equal(await page.title(), '发布');
    allow = false;
    assert.equal((await act(click('Release notes'))).status, 'completed');
    await page.waitForURL('https://example.test/view');
    await page.goto('https://other.test/');
    await assert.rejects(act(click('预览')), /请先查看/u);
    assert.ok((await control('full-access', 'read')).page);
    const field = page.getByPlaceholder('备注');
    await field.evaluate(node => { node.type = 'password'; });
    assert.equal((await control('full-access', 'screenshot')).status, 'needs_user');
    await field.evaluate(node => { node.type = 'text'; node.placeholder = '请输入短信验证码'; });
    assert.equal((await control('full-access', 'read')).status, 'needs_user');
  });
