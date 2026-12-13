import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { runPlaywrightCheck } from './run.mjs';
import { playwrightInput } from './tools.mjs';

test('accepts explicit loopback origins and rejects ambiguous URLs and invalid steps', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.deepEqual(playwrightInput({ url: `http://${host}:5173/` }).viewports, [{ width: 1440, height: 900 }]);
  }
  for (const url of ['file:///page', 'http://localhost/', 'http://127.1:5173', 'http://127.0.0.1:5173@bad.test/',
    'http://192.168.0.1:5173', 'http://localhost:5173\\@bad.test/', 'http://localhost:90000']) {
    assert.equal(playwrightInput({ url }), undefined, url);
  }
  assert.equal(playwrightInput({ url: 'http://localhost:5173', steps: [{ action: 'evaluate', code: '1' }] }), undefined);
});

test('Edge captures semantic elements and exact viewport rectangles',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 30_000 }, async t => {
    const url = await listen(t, (_request, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<!doctype html><button style="width:120px;height:40px">Save</button>'));
    const capture = screenshot => runPlaywrightCheck(playwrightInput({ url, screenshot }), AbortSignal.timeout(15_000),
      ({ name }) => ({ attachmentId: name }));
    for (const [selection, size] of [
      [{ target: { by: 'role', value: 'button', name: 'Save' } }, [120, 40]],
      [{ region: { x: 0, y: 0, width: 170, height: 36, anchor: 'top-right' } }, [170, 36]],
    ]) {
      const result = await capture(selection);
      assert.equal(result.status, 'completed', JSON.stringify(result.viewports));
      assert.deepEqual(jpegSize(result.frames[0].data), size);
    }
    const invalid = await capture({ region: { x: 0, y: 0, width: 1500, height: 20 } });
    assert.equal(invalid.status, 'failed');
    assert.match(invalid.viewports[0].issue, /超出画面范围/);
    assert.equal(invalid.frames.length, 0);
  });

function jpegSize(jpeg) {
  for (let offset = 2; offset + 8 < jpeg.length;) {
    if ([0xc0, 0xc2].includes(jpeg[offset + 1])) return [jpeg.readUInt16BE(offset + 7), jpeg.readUInt16BE(offset + 5)];
    offset += 2 + jpeg.readUInt16BE(offset + 2);
  }
  assert.fail('JPEG frame header missing');
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('Edge renders independent viewports, runs ordered steps and blocks cross-origin requests',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 35_000 }, async t => {
    let outsideRequests = 0;
    const outside = await listen(t, (_, response) => { outsideRequests++; response.end('outside'); });
    const site = await listen(t, (request, response) => {
      if (request.url === '/') return response.writeHead(302, { Location: '/page' }).end();
      if (request.url === '/outside') return response.writeHead(302, { Location: outside }).end();
      return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>验收测试</title>
        <style>@media (max-width: 500px) {main {width: 600px}}</style>
        <main><label>名称 <input></label><button>确认</button><p hidden>已保存</p></main>
        <img src="${outside}/direct"><img src="/outside">
        <script>document.querySelector('button').onclick = () => {
          if (document.querySelector('input').value === '测试' && !localStorage.done) {
            localStorage.done = 'true'; document.querySelector('p').hidden = false;
          }
        };</script>`);
    });
    const viewports = [{ width: 1024, height: 768 }, { width: 390, height: 700 }];
    const pictures = [];
    const result = await runPlaywrightCheck(playwrightInput({ url: `${site}/`, viewports, steps: [
      { action: 'fill', target: { by: 'label', value: '名称' }, text: '测试' },
      { action: 'click', target: { by: 'role', value: 'button', name: '确认' } },
      { action: 'wait_for', target: { by: 'text', value: '已保存' } },
    ] }), AbortSignal.timeout(30_000), image => {
      assert.equal(image.mediaType, 'image/jpeg');
      assert.equal(image.data.subarray(0, 2).toString('hex'), 'ffd8');
      pictures.push(image.name);
      return { attachmentId: image.name };
    });
    assert.equal(result.status, 'completed', JSON.stringify(result.viewports));
    assert.deepEqual(result.viewports.map(({ overflow }) => overflow), [false, true]);
    assert.equal(result.frames.length, 2);
    assert.deepEqual(pictures, ['网页验收-1024x768.jpg', '网页验收-390x700.jpg']);
    assert.equal(outsideRequests, 0);
  });
