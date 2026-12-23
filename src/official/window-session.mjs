import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitiveWindowTarget } from '../../plugins/playwright-check/window-input.mjs';
import { checkWindow, desktopActivity, desktopUnlocked, resolveWindow, watchApprovalInput, windowAppId } from './windows-target.mjs';
import { createWindowPixels, screenshotTarget } from './window-pixels.mjs';

export { resolveWindow, windowAppId };
let activeInput;
let controlledSession;

// A fixed set of UI Automation operations. No program, coordinate or keyboard
// supplied by a model is evaluated. User strings enter the program as JSON.
const operations = {
  invoke: 'Invoke',
  select: 'SelectionItem',
  setValue: 'Value',
  scroll: 'Scroll',
};

const observe = String.raw`
  const capabilities = await cua.getCapabilities();
  if (capabilities.sessionLocked !== false || (controlled && capabilities.systemInput !== false)) throw Error('UNAVAILABLE');
  const tree = await win.getAccessibilityTree({maxElements: 600, maxDepth: 30});
  const limit = 100000;
  const result = tree.length <= limit ? tree
    : tree.slice(0, Math.max(0, tree.lastIndexOf("\n", limit))) + "\n[truncated: text]";
  if (!verifyOnly) observed.tree = result;
  inspect(JSON.stringify(result));
`;

const dispatch = String.raw`
  const capabilities = await cua.getCapabilities();
  const available = capabilities.sessionLocked === false && (!input.controlled || capabilities.systemInput === false);
  if (!available && !input.controlled) throw Error('SESSION_LOCKED');
  const tree = available ? await win.getAccessibilityTree({maxElements: 600, maxDepth: 30}) : '';
  const truncated = tree.length > 100000 || /^\s*\[truncated:/mu.test(tree);
  const stable = row => row.replace(/^(\s*- \[[\d/-]+\] \w+) focused\b/u, '$1');
  // Compare all controls supporting this action. A new matching button may
  // have appeared while the user was reviewing the original one.
  const candidates = text => text.split("\n").filter(row => {
    const index = row.lastIndexOf('patterns=[');
    return index >= 0 && row.slice(index).includes(JSON.stringify(input.pattern));
  }).map(stable);
  const rows = candidates(tree);
  const before = candidates(observed.tree);
  const canonical = text => text.split("\n").map(stable).join("\n");
  if (input.controlled && (!available || truncated || canonical(tree) !== canonical(observed.tree))) {
    inspect('WORKPAI_NOT_DISPATCHED');
  } else {
    if (truncated || !rows.includes(stable(input.row)) || rows.length !== before.length ||
        rows.some((row, i) => row !== before[i])) throw Error('STALE_SNAPSHOT');
    let result;
    switch (input.action) {
      case 'invoke': result = await win.invoke(input.id); break;
      case 'select': result = await win.performAction(input.id, 'SelectionItem.Select'); break;
      case 'setValue': result = await win.performAction(input.id, 'Value.SetValue', input.value); break;
      case 'scroll': result = await win.performAction(input.id, 'Scroll.Scroll', {
        horizontalAmount: 'NoAmount', verticalAmount: input.direction === 'up' ? 'LargeDecrement' : 'LargeIncrement'
      }); break;
    }
    if (input.controlled && result?.dispatched === false) inspect('WORKPAI_NOT_DISPATCHED');
    else if (!result?.dispatched) throw Error('NOT_DISPATCHED');
    else if (input.controlled) inspect('WORKPAI_DISPATCHED');
  }
`;

function handoff() {
  const error = new Error('窗口含登录、凭据或验证控件，请由用户接管。');
  error.code = 'WINDOW_HANDOFF_REQUIRED';
  return error;
}

function parseControl(line, controlled) {
  const match = /^\s*- \[(-?\d+(?:\/-?\d+)*)\] (\w+)\b(.*)$/u.exec(line);
  if (!match) return;
  const [, id, role, attributes] = match;
  const quotes = [];
  const metadata = attributes.replace(/"(?:[^"\\]|\\.)*"/gu, literal => {
    quotes.push(JSON.parse(literal));
    return '#' + (quotes.length - 1);
  });
  const name = quotes[/\s#(\d+)/u.exec(metadata.split(/ = |patterns=/u)[0])?.[1]] ?? '';
  const automationId = quotes[/\bautomationId=#(\d+)/u.exec(metadata)?.[1]] ?? '';
  const sensitive = /(?:^|\s)(?:password|isPassword|sensitive)(?:=true)?(?:\s|$)/iu.test(metadata);
  // DSH reports a WinForms password field as a writable Edit with a literal
  // "= unavailable", even when neither its name nor its ID identifies it.
  const unavailable = role === 'Edit' && /\s= unavailable(?:\s|$)/u.test(metadata);
  if (controlled && (sensitive || unavailable || isSensitiveWindowTarget(name) || isSensitiveWindowTarget(automationId))) {
    throw handoff();
  }
  if (sensitive || /(?:^|\s)disabled(?:=true)?(?:\s|$)|\benabled=false/iu.test(metadata)) return;
  const value = quotes[/ = #(\d+)/u.exec(metadata)?.[1]];
  const patterns = /\bpatterns=\[([^\]]*)\]/u.exec(metadata)?.[1] ?? '';
  const supported = [...patterns.matchAll(/#(\d+)/gu)].map(token => quotes[token[1]]);
  const actions = Object.keys(operations).filter(key => supported.includes(operations[key])
    && (key !== 'setValue' || (/\bvalueWritable=true/u.test(metadata) && ['Edit', 'Document'].includes(role))));
  const selection = /\bselection=\[(\d+),\s*(\d+)\]/u.exec(metadata);
  // DSH Windows reports a UTF-16 offset and length. The explicit text can
  // still be complete when the surrounding document has been shortened.
  let selectedText;
  if (selection) {
    const start = Number(selection[1]), length = Number(selection[2]);
    const reported = quotes[/\bselectedText=#(\d+)/u.exec(metadata)?.[1]];
    const text = reported ?? value?.slice(start, start + length);
    if (text?.length === length && text.isWellFormed()) selectedText = text;
  }
  return { id, role, name, automationId, actions, value, selectedText, selected: /\bselected=true/u.test(metadata) };
}

export function readWindowSnapshot(blocks, controlled = false) {
  const firstLine = blocks.find(item => item.type === 'text' && item.text.startsWith('"'))?.text.split('\n', 1)[0];
  if (!firstLine) throw new Error('未能读取窗口控件，请重新选择。');
  const tree = JSON.parse(firstLine);
  const rows = new Map();
  const ids = new Set();
  for (const line of tree.split('\n')) {
    const control = parseControl(line, controlled);
    if (!control) continue;
    if (ids.has(control.id)) throw new Error('窗口返回了重复的控件编号，请刷新后再试。');
    ids.add(control.id);
    rows.set(control, line);
  }
  const truncated = /^\s*\[truncated:/mu.test(tree);
  if (controlled && (truncated || !rows.size)) throw new Error('无法完整核对窗口控件，请用户确认窗口后重试。');
  // Keep the full state (including disabled controls) for screenshot checks.
  return { rows, truncated, ...(controlled && { tree: tree.replace(/^(\s*- \[[\d/-]+\] \w+) focused\b/gmu, '$1') }) };
}

export function matchingControls(controls, { action, target }) {
  const name = target?.toLowerCase();
  let matches = controls.filter(row => row.actions.includes(action) &&
    (name ? row.automationId.toLowerCase() === name || row.name.toLowerCase() === name : action === 'setValue' || action === 'scroll'));
  if (!name && action === 'scroll' && matches.length > 1) {
    const documents = matches.filter(row => row.role === 'Document');
    matches = documents.length ? documents : matches.filter(row => row.role !== 'Edit');
  }
  return matches;
}

export function matchControl(controls, step) {
  const matches = matchingControls(controls, step);
  if (matches.length !== 1) throw new Error('请指定唯一且支持该操作的控件。');
  return matches[0];
}

async function connect(target, signal, onDisconnect) {
  const [{ Client }, { StdioClientTransport }, { ElicitRequestSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const client = new Client({ name: 'workpai-window', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  const dir = await mkdtemp(join(tmpdir(), 'workpai-window-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/lib/bin.js')), '--profile', 'cua-mcp', '--patch', join(dir, 'window.yml')],
    cwd: dir, stderr: 'ignore',
    env: {
      DSH_HOME: join(dir, 'dsh'), DSH_AGENTS_HOME: join(dir, 'agents'), DSH_CUA_WORKSPACE: join(dir, 'scratch'),
      DSH_CUA_CONSENT: 'elicit', TEMP: dir, TMP: dir,
    },
  });
  const dispose = async () => {
    client.onclose = undefined;
    await client.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  };
  // Only the already approved app can be selected in this private, one-window
  // connection. Decline all other prompts, including requests for system input.
  let authorizing = false;
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (!authorizing || signal.aborted || !params.message.startsWith('Allow computer use to launch if needed, read, capture, and control ')
        || !params.requestedSchema?.properties?.decision?.enum?.includes('Allow for this session')) return { action: 'decline' };
    checkWindow(target);
    authorizing = false;
    return { action: 'accept', content: { decision: 'Allow for this session' } };
  });
  async function program(code, live) {
    live.throwIfAborted();
    checkWindow(target);
    if (Object.hasOwn(target, 'windowAppId') && windowAppId(target) !== target.windowAppId) {
      throw new Error('目标窗口的应用标识已变化。');
    }
    const result = await client.callTool({ name: 'cua_run_code', arguments: {
      code, description: 'Work with the selected window', timeoutMs: 12000,
    } }, undefined, { signal: live, timeout: 15000 });
    live.throwIfAborted();
    if (result.isError) throw new Error('窗口状态或授权已变化，请重新选择窗口。');
    return result.content;
  }
  async function pixelProgram(code, live) {
    try {
      return await program(code, live);
    } finally {
      // DSH stores both the native image and its model-sized derivative. The
      // in-memory fingerprint is sufficient after each private MCP operation.
      const options = { recursive: true, force: true, maxRetries: 3 };
      await Promise.all([
        rm(join(dir, 'dsh', 'attachments'), options),
        rm(join(dir, 'dsh', 'cache', 'attachments'), options),
      ]);
    }
  }
  try {
    signal.throwIfAborted();
    // Keep the native helper and its logs inside this connection's directory.
    // Launching it in-place also failed to create a lifetime Job on a tested host.
    const root = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-cua-windows/package.json')));
    const bin = join(dir, 'native');
    await cp(join(root, 'native', 'bin', 'win-x64'), bin, {
      recursive: true, filter: path => !path.endsWith('.log'),
    });
    const helperPath = join(bin, 'dsh-cua-windows.exe');
    await writeFile(join(dir, 'window.yml'), JSON.stringify([{ id: 'cua-mcp-provider-windows', config: {
      helperPath, agentPreset: 'ptc', blockSystemInput: true, screenshotTarget,
    } }]));
    signal.throwIfAborted();
    await client.connect(transport, { timeout: 18000, signal });
    client.onclose = onDisconnect;
    const targetSpec = JSON.stringify({ hwnd: target.hwnd, title: target.title,
      appId: Object.hasOwn(target, 'windowAppId') ? target.windowAppId : windowAppId(target), path: target.path });
    authorizing = true;
    await program(`
      const subject = ${targetSpec};
      if ((await cua.getCapabilities()).sessionLocked !== false) throw Error('SESSION_LOCKED');
      const apps = await cua.listApps();
      const running = apps.find(item => item.id === subject.appId)
        ?? apps.find(item => item.id.toLowerCase() === subject.path.toLowerCase());
      if (!running) throw Error('APP_NOT_FOUND');
      const app = await cua.getApp(running.id);
      if (!(await app.getWindows()).some(row => row.windowId === subject.hwnd && row.title === subject.title))
        throw Error('STALE_WINDOW');
      const win = await app.getWindow(subject.hwnd);
      const observed = { tree: '' };
    `, signal);
    authorizing = false;
    return { program, pixelProgram, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function createWindowSession({ title, window = resolveWindow(title), signal, onRevoke, controlled = false }, {
  validate = checkWindow, activity = desktopActivity, unlocked = desktopUnlocked, open = connect, reviewInput = watchApprovalInput,
} = {}) {
  signal?.throwIfAborted();
  if (title !== undefined && title !== window.title) throw new Error('窗口标题已变化。');
  validate(window);
  if (controlled && isSensitiveWindowTarget(window.title)) throw handoff();
  if (controlledSession || (controlled && activeInput)) throw new Error('已有窗口操作正在进行，请稍后重试。');
  const lifetime = new AbortController();
  const live = lifetime.signal;
  const pixels = createWindowPixels();
  let connection, closing, snapshot, reviewSource, mayFocus = false, busy = false, approving = false;
  const initial = activity({ includeOwner: controlled });
  if (controlled) controlledSession = lifetime;
  let last = initial;
  let checkedAt = 0;
  function monitor() {
    if (live.aborted) return;
    try {
      const now = Date.now();
      if (checkedAt && now - checkedAt > 5000) return revoke();
      if (now - checkedAt >= 1000) {
        if (!unlocked()) return revoke();
        checkedAt = now;
      }
      validate(window);
      const current = activity({ includeOwner: controlled });
      const input = reviewSource?.poll();
      if (current.escape || input?.unknown) return revoke();
      // Only the desktop host that owns the approval card can receive review
      // clicks. Keep checking user input in the target and all other windows.
      if (approving && !current.switching && current.foregroundPid === process.ppid && current.foreground !== window.hwnd) {
        last = current;
        return;
      }
      if (input?.keyboard || input?.buttons) return revoke();
      // The target may be in front while the user moves to the approval card.
      // Never infer a pure move from a changed GetLastInputInfo tick alone.
      if (approving && input?.moved && !current.clicking && !current.switching && current.foreground === last.foreground) {
        last = current;
        return;
      }
      // UIA can advance the input tick while moving focus to the target.
      const focusing = mayFocus && !current.clicking && !current.switching && current.foreground === window.hwnd &&
        current.foreground !== last.foreground && (controlled || current.tick !== last.tick);
      if (focusing) mayFocus = false;
      const changed = current.foreground !== last.foreground;
      const intervened = current.tick !== last.tick && (controlled || current.foreground === window.hwnd ||
        current.foreground !== initial.foreground);
      if ((intervened || (controlled && changed)) && !focusing) revoke();
      last = current;
    } catch { revoke(); }
  }
  const watch = setInterval(monitor, 50);
  watch.unref();
  function endReview() {
    approving = false;
    reviewSource?.close();
    reviewSource = undefined;
  }
  function close() {
    if (closing) return closing;
    clearInterval(watch);
    endReview();
    signal?.removeEventListener('abort', close);
    snapshot = undefined;
    pixels.clear();
    lifetime.abort();
    closing = (async () => {
      const session = await connection?.catch(() => undefined);
      await session?.dispose();
    })().finally(() => {
      if (controlledSession === lifetime) controlledSession = undefined;
    });
    return closing;
  }
  function revoke() {
    if (live.aborted) return;
    void close();
    onRevoke?.();
  }
  signal?.addEventListener('abort', close, { once: true });
  async function perform(write, turn, operation) {
    monitor();
    const current = turn ? AbortSignal.any([live, turn]) : live;
    current.throwIfAborted();
    if (busy || (write && activeInput) || (controlledSession && controlledSession !== lifetime)) {
      throw new Error('窗口正在处理上一条指令。');
    }
    if (write) activeInput = lifetime;
    busy = true;
    if (controlled) turn?.addEventListener('abort', revoke, { once: true });
    try {
      mayFocus = !connection;
      connection ??= open(window, live, controlled ? revoke : undefined);
      const session = await connection;
      current.throwIfAborted();
      const result = await operation(session, current);
      monitor();
      current.throwIfAborted();
      validate(window);
      return result;
    } catch (error) {
      revoke();
      throw error;
    } finally {
      if (controlled) turn?.removeEventListener('abort', revoke);
      busy = false;
      mayFocus = false;
      if (activeInput === lifetime) activeInput = undefined;
    }
  }
  async function review(callback, current) {
    reviewSource = reviewInput();
    approving = true;
    try {
      const answer = await callback(current);
      monitor();
      current.throwIfAborted();
      if (!unlocked()) throw new Error('桌面已锁定或断开。');
      return answer;
    } finally {
      endReview();
    }
  }

  async function read(program, current, verifyOnly = false) {
    const blocks = await program(`{const controlled = ${controlled}, verifyOnly = ${verifyOnly}; ${observe}}`, current);
    current.throwIfAborted();
    return readWindowSnapshot(blocks, controlled);
  }

  async function withApproval(callback, turn) {
    return perform(false, turn, async ({ program }, current) => {
      if (!snapshot) throw new Error('请先读取窗口控件。');
      let verified = false, verificationError;
      async function verify() {
        monitor();
        current.throwIfAborted();
        if (!unlocked()) throw new Error('桌面已锁定或断开。');
        const fresh = await read(program, current, true);
        if (fresh.tree !== snapshot.tree) throw new Error('窗口控件已变化，请重新确认。');
      }
      const result = await review(consent => callback(consent, async () => {
        if (!approving) throw new Error('审批已结束。');
        monitor();
        endReview();
        try {
          await verify();
          verified = true;
        } catch (error) {
          // Approval IPC carries only a boolean. Keep the local handoff reason
          // even if the desktop receives a denial and sends no frame.
          verificationError = error;
          throw error;
        }
      }), current);
      if (verificationError) throw verificationError;
      if (result?.png) {
        if (!verified) throw new Error('未确认截图前的窗口状态。');
        await verify();
      }
      return result;
    });
  }

  async function run({ action, target, value, direction }, turn, requestApproval) {
    const write = action !== 'inspect';
    let control, attempted = false;
    try {
      if (write) {
        if (!Object.hasOwn(operations, action) || !snapshot || snapshot.truncated ||
            (action === 'setValue' && (typeof value !== 'string' || value.length > 4096)) ||
            (action === 'scroll' && !['up', 'down'].includes(direction))) throw new Error('请重新查看窗口后再操作。');
        if (controlled && (!target || !requestApproval)) throw new Error('请指定目标并确认本次控件操作。');
        control = matchControl([...snapshot.rows.keys()], { action, target });
      }
      const result = await perform(write, turn, async ({ program }, current) => {
        pixels.clear();
        if (write) {
          const input = JSON.stringify({ id: control.id, row: snapshot.rows.get(control), action,
            pattern: operations[action], value, direction, controlled });
          snapshot = undefined;
          if (controlled) {
            const { selectedText, ...before } = control;
            const answer = await review(consent => requestApproval(before, consent), current);
            if (answer !== true) return { status: 'skipped' };
          }
          mayFocus = true;
          attempted = true;
          const receipt = await program(`{const input = ${input}; ${dispatch}}`, current);
          if (controlled) {
            const received = value => receipt.some(block => block.type === 'text' && block.text.split('\n', 1)[0].trim() === value);
            if (received('WORKPAI_NOT_DISPATCHED')) {
              attempted = false;
              throw new Error('窗口控件已变化，本次操作未派发。');
            }
            if (!received('WORKPAI_DISPATCHED')) throw new Error('无法核对控件操作结果。');
          }
        }
        snapshot = await read(program, current);
        const controls = [...snapshot.rows.keys()];
        return { title: window.title, hwnd: window.hwnd, controls: controlled ? structuredClone(controls) : controls,
          truncated: snapshot.truncated, dispatched: write };
      });
      if (result.status === 'skipped') await close();
      return result;
    } catch (error) {
      if (!controlled) throw error;
      const failure = new Error(attempted ? '窗口操作结果不明，请人工核对，勿重复执行。' : '未派发操作，请核对窗口和审批状态。');
      if (!attempted) failure.dispatched = false;
      if (error?.code === 'WINDOW_HANDOFF_REQUIRED') failure.code = error.code;
      if (error?.name === 'TimeoutError' || turn?.reason?.name === 'TimeoutError') failure.name = 'TimeoutError';
      throw failure;
    }
  }

  if (controlled) return { run, withApproval, close };
  // Only the Marina voice host calls these methods. Worker run() remains UIA-only.
  function capture(turn) {
    return perform(false, turn, ({ pixelProgram }, current) => pixels.capture(pixelProgram, current));
  }
  function clickPoint({ x, y }, turn) {
    return perform(true, turn, ({ pixelProgram }, current) => {
      snapshot = undefined;
      return pixels.clickPoint(pixelProgram, { x, y }, current);
    });
  }
  return { run, capture, clickPoint, close };
}
