export const screenshotTarget = { longEdge: 1920, maxBytes: 1024 * 1024 };

// Run inside the same private CUA connection for both reads. DSH's attachment
// identifier is a content hash. Include native bounds as two different window
// sizes can produce the same downscaled image.
const readFrame = `
  const capabilities = await cua.getCapabilities();
  if (capabilities.sessionLocked !== false || capabilities.systemInput !== false ||
      capabilities.coordinateSpace !== 'screenshot-pixels') throw Error('UNAVAILABLE');
  const frame = await win.getScreenshot();
  const target = (await app.getWindows()).find(row => row.windowId === subject.hwnd);
  if (!target || target.title !== subject.title || !target.isOnScreen ||
      !frame.attachmentId || !target.bounds) throw Error('STALE_WINDOW');
  const fingerprint = JSON.stringify([frame.attachmentId, frame.width, frame.height, target.bounds]);
`;

async function decodeFrame(blocks) {
  const images = blocks.filter(block => block.type === 'image');
  const line = blocks.find(block => block.type === 'text' && block.text.startsWith('{"width":'))?.text;
  if (!line || images.length !== 1) throw new Error('未能获取唯一的窗口截图。');
  const { width, height } = JSON.parse(line.split('\n', 1)[0]);
  const image = images[0];
  let mediaType = image.mimeType;
  let data = Buffer.from(image.data, 'base64');
  if (!data.length || data.length > screenshotTarget.maxBytes ||
      !['image/png', 'image/jpeg', 'image/webp'].includes(mediaType)) throw new Error('窗口截图格式或大小异常。');
  const { default: sharp } = await import('sharp');
  const source = sharp(data, { limitInputPixels: screenshotTarget.longEdge ** 2 });
  const info = await source.metadata();
  if (mediaType !== 'image/' + info.format || info.width !== width || info.height !== height ||
      Math.min(width, height) < 32 || Math.max(width, height) > screenshotTarget.longEdge || info.pages > 1) {
    throw new Error('窗口截图与预览尺寸不匹配。');
  }
  // A protected or off-screen window can still contain a normal title bar.
  const top = Math.min(96, Math.floor(height / 3));
  const body = await source.clone().extract({ left: 10, top, width: width - 20, height: height - top - 10 })
    .resize(160, 120, { fit: 'fill' }).flatten().raw().toBuffer({ resolveWithObject: true });
  if (body.data.every((byte, i) => Math.abs(byte - body.data[i % body.info.channels]) < 12)) {
    throw new Error('窗口正文为空，请检查窗口后重新选择。');
  }
  if (mediaType === 'image/webp') {
    data = await source.flatten().jpeg({ quality: 90 }).toBuffer();
    if (data.length > screenshotTarget.maxBytes) throw new Error('窗口截图过大，请缩小窗口后重试。');
    mediaType = 'image/jpeg';
  }
  return { data, mediaType, width, height };
}

export function createWindowPixels() {
  let preview;
  function clear() { preview = undefined; }

  async function capture(program, signal) {
    clear();
    const expires = Date.now() + 30_000;
    const blocks = await program(`{
      ${readFrame}
      observed.preview = fingerprint;
      inspect(JSON.stringify({width: frame.width, height: frame.height}));
      inspect(frame);
    }`, signal);
    signal.throwIfAborted();
    const image = await decodeFrame(blocks);
    signal.throwIfAborted();
    preview = { width: image.width, height: image.height, expires };
    return image;
  }

  async function clickPoint(program, { x, y }, signal) {
    const pending = preview;
    clear();
    if (!pending || Date.now() >= pending.expires || !Number.isInteger(x) || !Number.isInteger(y) ||
        x < 0 || x >= pending.width || y < 0 || y >= pending.height) throw new Error('请重新预览并确认点击位置。');
    // Recheck and dispatch in one CUA call. No second model request, foreground
    // activation or system mouse is involved, even when the click fails.
    await program(`{
      ${readFrame}
      if (fingerprint !== observed.preview || Date.now() >= ${pending.expires}) throw Error('STALE_PREVIEW');
      observed.preview = undefined;
      const result = await win.click([${x}, ${y}]);
      if (!result?.dispatched) throw Error('NOT_DISPATCHED');
    }`, signal);
    return { dispatched: true };
  }

  return { capture, clickPoint, clear };
}
