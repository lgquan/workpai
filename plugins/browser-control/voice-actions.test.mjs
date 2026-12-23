import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createBrowserControl } from './desktop.mjs';
import { createVoiceBrowser } from './voice-actions.mjs';

test('only explicit short commands enter the page path, never partial clicks or ordinary messages', async t => {
  const inputs = [];
  const voice = createVoiceBrowser({ sessionId: 'marina', controlBrowser: async ({ input }) => {
    inputs.push(input);
    if (input.kind === 'bind') return { status: 'ready', binding: { lease: 'tab' } };
    return { status: 'marked' };
  } });
  await voice.start(t.signal);
  for (const phrase of ['再一点', '往下翻一点。', '上滑', '帮我指一下下载在哪？', '选第二个', '换另一个', '只看', '停', '别下载',
    '别点', '等一下', 'Scroll down a little.', 'Please highlight the blue button', 'Choose the second one']) {
    assert.ok(voice.matches(phrase), phrase);
  }
  for (const phrase of ['发给这个会话：点击下载', '点击按钮之后给我回复', '我说的是点击删除这几个字', '继续', '帮我找一下桌面上的文件',
    '帮我看看这个按钮旁边写了什么', '点击蓝色，改成绿色', '别下载，看看它旁边写了什么', 'click it and then send']) {
    assert.equal(voice.matches(phrase), false, phrase);
    assert.equal(await voice.execute(phrase, t.signal), undefined);
  }
  await voice.preview('点击下载', t.signal);
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[1], { kind: 'find', name: '下载', color: undefined, preview: true, revision: 1, click: false });
  await voice.clearPreview(t.signal);
  assert.equal(inputs.at(-1).kind, 'clearPreview');
  await voice.stop();
  assert.equal(inputs.at(-1).kind, 'clear');
});

test('voice browser honors caller aborts, cancels in-flight actions on close and tolerates missing tabs', async t => {
  let open = false;
  const pending = Promise.withResolvers();
  const voice = createVoiceBrowser({ sessionId: 'marina', language: 'en', controlBrowser: async ({ input }, signal) => {
    if (!open || input.kind === 'clear') return;
    if (input.kind === 'bind') return { status: 'ready', binding: { lease: 'tab' } };
    pending.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  assert.equal(await voice.start(t.signal), undefined);
  assert.equal((await voice.execute('Scroll down', t.signal)).status, 'unavailable');
  await assert.rejects(voice.execute('Scroll up', AbortSignal.abort()), { name: 'AbortError' });
  open = true;
  assert.equal((await voice.execute('Click menu', t.signal)).status, 'unavailable');
  await voice.start(t.signal);
  const result = voice.execute('Scroll down', t.signal);
  await pending.promise;
  await voice.close();
  assert.equal((await result).status, 'stopped');
  assert.equal(await voice.screenshot(t.signal), undefined);
});

test('a final click must match the latest preview even if its IPC response was lost', async t => {
  const inputs = [];
  const voice = createVoiceBrowser({ sessionId: 'marina', controlBrowser: async ({ input }) => {
    inputs.push(input);
    if (input.kind === 'bind') return { status: 'ready', binding: { lease: 'tab' } };
    if (input.preview && input.revision === 2) throw new Error('dropped reply');
    return { status: 'marked' };
  } });
  await voice.start(t.signal);
  await voice.preview('点击菜单', t.signal);
  await voice.preview('点击菜单', t.signal);
  await voice.execute('点击菜单', t.signal);
  assert.equal(inputs.at(-1).requirePreview, 2);
});

async function edgeFixture(t) {
  const browser = await chromium.launch({ channel: 'msedge' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 720, height: 540 } });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: [
    '<title>WorkPai test</title><style>body{height:400vh} nav{display:flex;gap:12px} button{flex:none;width:128px;height:34px}</style>',
    '<nav><button>下载</button><button>下载</button><button aria-expanded="false">发送</button>',
    '<button style="background:blue">菜单</button><input value="private-value"></nav>',
    '<script>window.clicks=0; document.addEventListener("click",()=>window.clicks++)</script>',
  ].join('') }));
  await page.goto('https://voice-test.invalid/one');
  const active = { lease: 'initial' };
  const guest = {
    isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => page.url(),
    executeJavaScriptInIsolatedWorld: (_world, [{ code }]) => page.evaluate(code),
    capturePage: async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from('image') }),
  };
  const { handle, rendererResult } = createBrowserControl({
    send: (_, request) => {
      assert.equal(request.kind, 'voice');
      rendererResult(request.id, { lease: active.lease });
    },
  }, () => guest);
  const voice = createVoiceBrowser({ sessionId: 'marina', controlBrowser: handle, access: 'full-access' });
  const run = text => voice.execute(text, t.signal);
  return { page, voice, run, active, handle };
}

test('Marina voice uses the visible bound page and rejects stale numbered targets and unsafe actions',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 30_000 }, async t => {
    const { page, voice, run, active, handle } = await edgeFixture(t);
    const clicks = () => page.evaluate(() => window.clicks);
    assert.equal((await voice.start(t.signal)).target, 'WorkPai test');
    assert.equal((await voice.preview('点击蓝色按钮', t.signal)).status, 'marked');
    assert.equal(await clicks(), 0);
    await page.getByText('菜单').evaluate(node => { node.style.background = 'green'; });
    assert.equal((await run('蓝色……改成绿色，只指出来')).target, '菜单');
    await page.evaluate(() => {
      document.querySelectorAll('button')[3].style.background = 'blue';
      document.querySelectorAll('button')[1].style.background = 'green';
    });
    await page.waitForFunction(() => globalThis.workPaiBrowserPage.voice?.moved);
    assert.equal(JSON.parse(await voice.readContext(t.signal)).selected, '下载');
    assert.equal((await run('点一下')).status, 'stale');
    assert.equal((await run('帮我指一下下载在哪？')).status, 'ambiguous');
    assert.equal((await voice.preview('点击菜单', t.signal)).status, 'marked');
    assert.equal(await page.evaluate(() => getComputedStyle(globalThis.workPaiBrowserPage.voice.layer).display), 'none');
    await voice.clearPreview(t.signal);
    assert.equal(await page.evaluate(() => Boolean(globalThis.workPaiBrowserPage.voicePreview)), false);
    assert.notEqual(await page.evaluate(() => getComputedStyle(globalThis.workPaiBrowserPage.voice.layer).display), 'none');
    assert.equal((await run('选第一个')).status, 'marked');
    assert.equal((await run('换另一个')).status, 'marked');
    assert.equal(await page.evaluate(() => globalThis.workPaiBrowserPage.voice.index), 1);
    const context = await voice.readContext(t.signal);
    assert.equal(JSON.parse(context).selected, '下载');
    assert.doesNotMatch(context, /private-value/u);
    await page.evaluate(() => {
      document.querySelector('nav').insertAdjacentHTML('afterend', [
        '<span style="margin-left:156px">适用于桌面端</span>',
        '<span>验证码 123456</span><span>密钥</span><span>private-key-value</span>',
        '<span hidden>hidden-value</span><textarea>textarea-value</textarea>',
        '<span contenteditable>editable-value</span><p style="margin-top:130px">distant-value</p>',
      ].join(''));
    });
    assert.equal(JSON.parse(await voice.readContext(t.signal)).nearby, undefined);
    const expanded = await voice.readContext(t.signal, { nearby: true });
    assert.equal(JSON.parse(expanded).nearby, '适用于桌面端');
    assert.equal(JSON.parse(expanded).excerpt, undefined);
    assert.doesNotMatch(expanded, /-value|123456|验证码|密钥/u);
    const excerpt = await voice.readContext(t.signal, { excerpt: true });
    assert.match(JSON.parse(excerpt).excerpt, /适用于桌面端/u);
    assert.doesNotMatch(excerpt, /private-|hidden-|editable-|textarea-|123456|验证码|密钥/u);
    await page.locator('nav').evaluate(nav => nav.prepend(nav.children[1]));
    assert.equal((await run('点一下')).status, 'stale');
    assert.equal((await run('点击发送')).status, 'needs_user');
    assert.equal((await voice.preview('点击菜单', t.signal)).status, 'marked');
    await page.mouse.move(8, 80);
    assert.equal((await run('点击菜单')).status, 'stale');
    assert.equal(await clicks(), 0);
    assert.equal((await run('点击菜单')).status, 'clicked');
    assert.equal(await clicks(), 1);
    const worker = createVoiceBrowser({ sessionId: 'worker', controlBrowser: handle, access: 'read-only' });
    await worker.start(t.signal);
    assert.equal((await worker.execute('点击菜单', t.signal)).status, 'needs_user');
    assert.equal(await clicks(), 1);
    const scroll = await run('下翻一点');
    assert.equal(voice.matches('继续'), true);
    assert.equal(scroll.status, 'scrolled');
    assert.equal(scroll.before, 0);
    assert.equal(scroll.after, await page.evaluate(() => scrollY));
    assert.equal((await run('再一点')).before, scroll.after);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    assert.equal((await run('再一点')).status, 'stale');
    assert.equal((await run('下翻一点')).status, 'boundary');
    assert.equal((await voice.screenshot(t.signal)).mimeType, 'image/jpeg');
    await page.locator('input').evaluate(node => { node.type = 'password'; });
    assert.equal((await run('上翻一点')).status, 'needs_user');
    assert.equal(await voice.screenshot(t.signal), undefined);
    await page.locator('input').evaluate(node => { node.type = 'text'; });
    active.lease = 'other';
    assert.equal(await voice.start(t.signal), undefined);
    assert.equal((await run('向上滚动')).status, 'stale');
    assert.equal(await voice.screenshot(t.signal), undefined);
    active.lease = 'initial';
    await page.reload();
    assert.equal(await voice.start(t.signal), undefined);
    assert.equal((await run('往下滑')).status, 'stale');
    assert.equal(await voice.readContext(t.signal), undefined);
    assert.equal(await voice.screenshot(t.signal), undefined);
    await voice.close();
  });

// Local handler / Edge timings, excluding microphone, provider, Electron IPC, and display scanout.
test('Edge voice commands and silent target changes', {
  skip: process.env.WORKPAI_TEST_VOICE_BENCH !== '1', timeout: 60_000,
}, async t => {
  const { page, voice, run } = await edgeFixture(t);
  const measure = (label, samples) => {
    samples.sort((a, b) => a - b);
    const percentile = part => samples[Math.ceil(samples.length * part) - 1].toFixed(2);
    t.diagnostic(label + ' n=' + samples.length + ' median=' + percentile(0.5) + ' ms p95=' + percentile(0.95) + ' ms');
  };
  const moveGreen = index => page.evaluate(position => {
    document.querySelectorAll('button').forEach((node, slot) => {
      node.style.background = slot === position ? 'green' : 'blue';
    });
    return performance.now();
  }, index);
  await moveGreen(1);
  await voice.start(t.signal);
  const commands = [
    ['下翻一点', 'scrolled'], ['再一点', 'scrolled'], ['往上翻一点', 'scrolled'], ['向上滚动', 'scrolled'],
    ['指一下绿色按钮', 'marked'], ['指一下下载', 'ambiguous'], ['选第二个', 'marked'], ['停', 'stopped'],
  ];
  const timings = new Map(commands.map(([text]) => [text, []]));
  for (let cycle = -5; cycle < 100; cycle++) {
    for (const [command, expected] of commands) {
      const start = performance.now();
      const result = await run(command);
      const elapsed = performance.now() - start;
      assert.equal(result.status, expected, command);
      if (expected === 'scrolled') assert.equal(result.after, await page.evaluate(() => scrollY));
      if (cycle >= 0) timings.get(command).push(elapsed);
    }
  }
  for (const [command, samples] of timings) measure(command, samples);
  assert.equal((await run('指一下绿色按钮')).status, 'marked');
  const dynamic = [];
  for (let step = 0; step < 30; step++) {
    const index = (3 * step + 2) % 4;
    const start = await moveGreen(index);
    const ready = await page.waitForFunction(slot => {
      const target = globalThis.workPaiBrowserPage.voice?.items[0].node;
      return target === document.querySelectorAll('button')[slot] && performance.now();
    }, index, { timeout: 1500 });
    dynamic.push((await ready.jsonValue()) - start);
    await ready.dispose();
  }
  measure('Color marker after silent mutation', dynamic);
  await voice.close();
  const frames = [];
  for (let step = 0; step < 30; step++) {
    const index = (3 * step + 2) % 4;
    const start = performance.now();
    await moveGreen(index);
    const image = await page.screenshot();
    const detected = await page.evaluate(async data => {
      const picture = new Image();
      picture.src = 'data:image/png;base64,' + data;
      await picture.decode();
      const canvas = new OffscreenCanvas(picture.width, picture.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(picture, 0, 0);
      return [0, 1, 2, 3].filter(slot => context.getImageData(15 + slot * 140, 15, 1, 1).data[1] === 128);
    }, image.toString('base64'));
    assert.deepEqual(detected, [index]);
    frames.push(performance.now() - start);
  }
  measure('Single PNG screenshot and known pixel lookup', frames);
  assert.equal(await page.evaluate(() => window.clicks), 0);
});
