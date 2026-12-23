// Windows x64 INPUT has a DWORD type, four padding bytes, and a 32-byte
// union. Keep a chord or click in a single SendInput batch.
export const inputSize = 40;

const modifiers = new Map([['shift', 0x10], ['ctrl', 0x11], ['alt', 0x12], ['win', 0x5b]]);
const keys = new Map([
  ['backspace', 8], ['tab', 9], ['enter', 13], ['space', 32],
  ['pageup', 33], ['pagedown', 34], ['end', 35], ['home', 36],
  ['left', 37], ['up', 38], ['right', 39], ['down', 40], ['insert', 45], ['delete', 46],
  [';', 0xba], ['=', 0xbb], [',', 0xbc], ['-', 0xbd], ['.', 0xbe],
  ['/', 0xbf], ['`', 0xc0], ['[', 0xdb], ['\\', 0xdc], [']', 0xdd], ["'", 0xde],
]);

function keyCode(key) {
  if (typeof key !== 'string') return;
  const name = key.toLowerCase();
  if (/^[a-z0-9]$/u.test(name)) return name.toUpperCase().charCodeAt(0);
  if (/^f(?:[1-9]|1[0-9]|2[0-4])$/u.test(name)) return 111 + Number(name.slice(1));
  if (/^arrow(left|right|up|down)$/u.test(name)) return keys.get(name.slice(5));
  return modifiers.get(name) ?? keys.get(name);
}

function chord(action) {
  const names = action.kind === 'key' ? [action.key] : action.keys;
  if (!Array.isArray(names) || !names.length || names.length > 5 ||
      (action.kind === 'hotkey' && names.length < 2)) throw new Error('组合键无效。');
  const codes = Array.from(names, keyCode);
  if (!codes.every(Boolean) || new Set(codes).size !== codes.length ||
      !names.slice(0, -1).every(name => modifiers.has(name.toLowerCase())) ||
      (modifiers.has(names.at(-1).toLowerCase()) && !(codes.length === 1 && codes[0] === 0x5b))) {
    throw new Error('按键无效。');
  }
  if (codes.includes(0x11) && codes.includes(0x12) && codes.at(-1) === 32) {
    throw new Error('暂停快捷键保留给用户。');
  }
  return codes;
}

// UIA providers may expose CR, LF or CRLF. Use one UTF-16 unit per line
// break for both the input progress counter and editor prefix checks.
export function normalizeLineBreaks(text) {
  return text.replace(/\r\n?/gu, '\n');
}

export function inputText(text) {
  if (typeof text !== 'string' || !text.length || text.length > 4000 ||
      !text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new Error('输入内容无效。');
  }
  return normalizeLineBreaks(text);
}

export function keyboardBatch(action, time, tag, paragraphEnter = false) {
  const unicode = action.kind === 'type';
  const codes = unicode ? inputText(action.text) : chord(action);
  const count = codes.length * 2;
  const bytes = Buffer.alloc(count * inputSize);
  for (let i = 0; i < count; i++) {
    const offset = i * inputSize;
    bytes.writeUInt32LE(1, offset); // INPUT_KEYBOARD
    if (unicode) {
      const code = codes.charCodeAt(i >> 1);
      if (code === 10 && paragraphEnter) {
        bytes.writeUInt16LE(13, offset + 8); // VK_RETURN
        bytes.writeUInt32LE(i % 2 ? 2 : 0, offset + 12);
      } else {
        bytes.writeUInt16LE(code === 10 ? 13 : code, offset + 10);
        bytes.writeUInt32LE(i % 2 ? 6 : 4, offset + 12); // KEYEVENTF_UNICODE, KEYEVENTF_KEYUP
      }
    } else {
      const up = i >= codes.length;
      const code = codes[up ? count - i - 1 : i];
      const extended = code === 0x5b || (code >= 33 && code <= 46);
      bytes.writeUInt16LE(code, offset + 8);
      bytes.writeUInt32LE((extended ? 1 : 0) | (up ? 2 : 0), offset + 12);
    }
    bytes.writeUInt32LE(time, offset + 16);
    bytes.writeUInt32LE(tag, offset + 24);
  }
  return bytes;
}

function mouseInputs(flags, time, tag) {
  const bytes = Buffer.alloc(flags.length * inputSize);
  for (let i = 0; i < flags.length; i++) {
    bytes.writeUInt32LE(flags[i], i * inputSize + 20);
    bytes.writeUInt32LE(time, i * inputSize + 24);
    bytes.writeUInt32LE(tag, i * inputSize + 32);
  }
  return bytes;
}

export function releaseButton(time, tag) {
  return mouseInputs([4], time, tag); // LEFTUP without moving the cursor
}

export function pointerBatch({ kind, x, y, delta, dx = 0, dy = 0 }, bounds, time, tag) {
  // A verified landing must not be changed by the button or wheel batch.
  const flags = [];
  if (kind === 'move') flags.push(0xc001); // MOVE | ABSOLUTE | VIRTUALDESK
  else if (kind === 'click') flags.push(2, 4);
  else if (kind === 'double_click') flags.push(2, 4, 2, 4);
  else if (kind === 'right_click') flags.push(8, 16);
  else if (kind === 'mouse_down') flags.push(2);
  else if (kind === 'mouse_up') flags.push(4);
  else if (kind === 'scroll') {
    // Legacy actions use native wheel units. The generic protocol uses detents.
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > 10 || Math.abs(dy) > 10 ||
        (delta !== undefined && (dx || dy || !Number.isInteger(delta) || Math.abs(delta) > 1200))) {
      throw new Error('滚动幅度无效。');
    }
    delta ??= dy * 120;
    if (!delta && !dx) throw new Error('滚动幅度无效。');
    if (delta) flags.push(0x0800); // WHEEL
    if (dx) flags.push(0x1000); // HWHEEL
  } else throw new Error('未知鼠标操作。');
  const bytes = mouseInputs(flags, time, tag);
  if (kind === 'move') {
    bytes.writeInt32LE(Math.floor((x - bounds.x + 0.5) * 65536 / bounds.width), 8);
    bytes.writeInt32LE(Math.floor((y - bounds.y + 0.5) * 65536 / bounds.height), 12);
  }
  if (kind === 'scroll') {
    if (delta) bytes.writeInt32LE(delta, 16);
    if (dx) bytes.writeInt32LE(dx * 120, (flags.length - 1) * inputSize + 16);
  }
  return bytes;
}

// If Windows accepts only part of a batch, release just the buttons or keys
// whose downs were accepted. Never retry a click, chord, or text insertion.
export function partialReleases(bytes, accepted) {
  const pending = [];
  for (let i = 0; i < accepted; i++) {
    const record = bytes.subarray(i * inputSize, (i + 1) * inputSize);
    if (record.readUInt32LE() === 1) {
      const flags = record.readUInt32LE(12);
      if (flags & 2) pending.pop();
      else {
        const up = Buffer.from(record);
        up.writeUInt32LE(flags | 2, 12);
        pending.push(up);
      }
    } else {
      const flags = record.readUInt32LE(20);
      if (flags === 4 || flags === 16) pending.pop();
      if (flags === 2 || flags === 8) {
        const up = Buffer.from(record);
        up.writeUInt32LE(flags * 2, 20);
        pending.push(up);
      }
    }
  }
  return Buffer.concat(pending.reverse());
}
