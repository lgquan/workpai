import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { captureOpenWindow, createWindowFrameCapture } from './window-capture.mjs';

const signal = new AbortController().signal;
const region = { x: 5, y: 2, width: 170, height: 36, anchor: 'top-right' };
const title = 'Fixture';
const window = { name: title, id: 'window:1:0' };

test('window capture passes the approved source and region to the frame capture', async () => {
  const calls = [];
  const result = await captureOpenWindow(async ({ thumbnailSize }) => {
    calls.push(thumbnailSize.width);
    return [window];
  }, (source, clip, captureSignal) => {
    calls.push('capture');
    assert.equal(source, window);
    assert.deepEqual(clip, region);
    assert.equal(captureSignal, signal);
    return { width: 170, height: 36, png: 'PNG' };
  }, { title, region }, signal, async details => {
    calls.push('approve');
    assert.deepEqual(details, { title, region });
    return true;
  });
  assert.deepEqual(calls, [0, 'approve', 0, 'capture']);
  assert.deepEqual(result, { status: 'completed', title, width: 170, height: 36, png: 'PNG' });
});

test('window capture refuses denied, ambiguous, and replaced windows', async () => {
  const unexpected = () => assert.fail('unexpected capture');
  const denied = await captureOpenWindow(async ({ thumbnailSize }) => {
    assert.equal(thumbnailSize.width, 0);
    return [window];
  }, unexpected, { title }, signal, async () => false);
  assert.equal(denied.status, 'skipped');
  const other = { ...window, id: 'window:2:0' };
  await assert.rejects(captureOpenWindow(async () => [window, other], unexpected, { title }, signal, unexpected), /多个同名/);
  let enumerations = 0;
  await assert.rejects(captureOpenWindow(async () => [enumerations++ ? other : window],
    unexpected, { title }, signal, async () => true), /窗口已变更/);
  await assert.rejects(captureOpenWindow(async () => [other], unexpected, { title, expectedHwnd: '1' }, signal, unexpected), /目标不一致/);
  let approved = false;
  await assert.rejects(captureOpenWindow(async () => approved ? [window, other] : [window],
    unexpected, { title, expectedHwnd: '1' }, signal, async () => { approved = true; return true; }), /窗口已变更/);
});

test('a window moved between 100% and 150% displays is cropped in current frame pixels', async () => {
  const displays = { primary: { width: 640, height: 480 }, secondary: { width: 960, height: 720 } };
  const crops = [];
  let requestMedia, stopped = 0, destroyed = 0;
  const partition = {
    protocol: { handle() {} },
    setDisplayMediaRequestHandler(handler) { requestMedia = handler; },
  };
  // Run the production capture renderer with synthetic video frames. The same
  // HWND moves to a different display while the approval card is open.
  class CaptureWindow {
    async loadURL(url) {
      const frame = { url };
      this.webContents = {
        mainFrame: frame,
        executeJavaScript(code) {
          let video;
          const mediaDevices = { async getDisplayMedia() {
            const { video: source } = await new Promise(resolve =>
              requestMedia({ frame, videoRequested: true, audioRequested: false }, resolve));
            const { width, height } = displays[source.display_id];
            video = { videoWidth: width, videoHeight: height, async play() {}, requestVideoFrameCallback(done) { done(); } };
            return { getTracks: () => [{ stop() { stopped++; } }] };
          } };
          const canvas = {
            getContext: () => ({ drawImage: (_, ...args) => crops.push(args) }),
            toDataURL: () => 'data:image/png;base64,UE5H',
          };
          return runInNewContext(code, {
            navigator: { mediaDevices }, document: { createElement: tag => tag === 'video' ? video : canvas },
          });
        },
      };
    }
    isDestroyed() { return false; }
    destroy() { destroyed++; }
  }
  const capture = createWindowFrameCapture(CaptureWindow, { fromPartition: () => partition });
  let display = 'primary';
  const move = (destination, clip = region) => captureOpenWindow(
    async () => [{ ...window, display_id: display }], capture, { title, expectedHwnd: '1', region: clip }, signal,
    async () => { display = destination; return true; });
  for (const destination of ['secondary', 'primary']) {
    const result = await move(destination);
    assert.deepEqual({ ...result.frame }, displays[destination]);
    assert.equal(result.width, region.width);
    assert.equal(result.height, region.height);
  }
  await assert.rejects(move('primary', { ...region, width: 700 }), /超出画面范围/);
  assert.deepEqual(crops, [[785, 2, 170, 36, 0, 0, 170, 36], [465, 2, 170, 36, 0, 0, 170, 36]]);
  assert.equal(stopped, 3);
  assert.equal(destroyed, 3);
});
