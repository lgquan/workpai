import { browserCheckApprovalMs } from './browser-check.mjs';
import { operateWindowInput, windowCheckInput } from '../../../plugins/playwright-check/window-input.mjs';

// Each approved worker turn owns one window. The desktop driver revalidates the
// original process and handle before each operation and never needs global input.
export function createWindowCheck({ signal, driver, approve, controlled = false, handoff, record, onClose }) {
  const lifetime = new AbortController();
  let resolveTarget;
  let applicationId;
  let target;
  let session;
  let closing;
  let busy = false;

  function close() {
    if (closing) return closing;
    lifetime.abort();
    onClose?.();
    closing = Promise.resolve(session?.close());
    return closing;
  }

  function verifyTarget() {
    const current = resolveTarget(target.title);
    if (['hwnd', 'pid', 'started', 'thread', 'path', 'appId', 'title'].some(key => current[key] !== target[key])
      || (applicationId && applicationId(current) !== target.windowAppId)) {
      throw new Error('测试窗口已变化。');
    }
    return target.hwnd;
  }

  async function transfer(toolSignal, uncertain = false) {
    // Close the helper *before* asking the user to type in the app. A reply
    // acknowledges the handoff and never restores the old connection.
    await close();
    const waiting = AbortSignal.any([signal, toolSignal, AbortSignal.timeout(browserCheckApprovalMs)].filter(Boolean));
    if (!waiting.aborted) await handoff(target, waiting, uncertain);
    if (uncertain) return { status: 'unknown', reason: '操作可能已执行。请用户核对窗口，本轮禁止重试。' };
    return { status: 'handoff', reason: '窗口控制已交还用户。本轮已停止，请勿索取凭据或重试操作。' };
  }

  async function run(input, toolSignal) {
    const options = controlled ? operateWindowInput(input) : windowCheckInput(input);
    if (!options) throw new Error('请提供准确的测试窗口标题与有效的控件操作。');
    const { title, ...step } = options;
    if (busy) throw new Error('请等上一条窗口操作结束后再试。');
    if (lifetime.signal.aborted) throw new Error('本次窗口验收已结束。');
    if (target && title !== target.title) throw new Error('本次验收只能操作已批准的测试窗口。');
    if (!session && step.action !== 'inspect') throw new Error('请先用 inspect 读取测试窗口。');
    const live = AbortSignal.any([signal, lifetime.signal, toolSignal].filter(Boolean));
    const started = Date.now();
    let before, approved = false, outcome = 'failed', decision = 'confirm';
    busy = true;
    try {
      live.throwIfAborted();
      if (step.action === 'handoff') {
        outcome = 'handoff';
        decision = 'handoff';
        return await transfer(toolSignal);
      }
      if (!session) {
        const { resolveWindow, createWindowSession, windowAppId } = await driver();
        live.throwIfAborted();
        resolveTarget = resolveWindow;
        target = resolveTarget(title);
        // A UWP window may belong to ApplicationFrameHost. Its window-specific
        // application identity is distinct from the host process identity.
        if (controlled && windowAppId) {
          applicationId = windowAppId;
          target = { ...target, windowAppId: applicationId(target) };
        }
        const consent = AbortSignal.any([live, AbortSignal.timeout(browserCheckApprovalMs)]);
        const authorization = await approve(target, consent, step);
        const allowed = authorization === true || authorization?.allowed === true;
        if (authorization && typeof authorization === 'object' && typeof authorization.decision === 'string') decision = authorization.decision;
        if (!allowed || consent.aborted) {
          outcome = consent.aborted ? 'cancelled' : 'denied';
          await close();
          return { status: 'skipped', reason: '窗口未获批准或已取消，本轮已停止。' };
        }
        verifyTarget();
        session = createWindowSession({
          signal: AbortSignal.any([signal, lifetime.signal]), title, window: target, controlled,
          onRevoke: () => lifetime.abort(),
        });
      } else if (controlled) verifyTarget();
      const write = controlled && step.action !== 'inspect';
      const request = AbortSignal.any([live, AbortSignal.timeout(20_000 + (write ? browserCheckApprovalMs : 0))]);
      const result = await session.run(step, request, write ? async (control, current) => {
        const consent = AbortSignal.any([request, current, AbortSignal.timeout(browserCheckApprovalMs)]);
        before = control;
        const authorization = await approve(target, consent, step, control);
        const allowed = authorization === true || authorization?.allowed === true;
        if (authorization && typeof authorization === 'object' && typeof authorization.decision === 'string') decision = authorization.decision;
        if (!allowed || consent.aborted) return false;
        verifyTarget();
        approved = true;
        return true;
      } : undefined);
      if (write && result.status === 'skipped') {
        outcome = request.aborted ? 'cancelled' : 'denied';
        await close();
        return { status: 'skipped', reason: '操作未获批准或已取消，本轮已停止。' };
      }
      request.throwIfAborted();
      if (controlled) verifyTarget();
      if (write && (!approved || result.dispatched !== true)) throw new Error('缺少本次操作回执。');
      const { controls } = result;
      outcome = 'completed';
      return { status: outcome, title, action: step.action, controls, truncated: result.truncated, decision,
        ...(write && { before, dispatched: result.dispatched }),
        preview: `${title} · ${step.action} · ${controls.length} 个控件${result.truncated ? '（部分）' : ''}` };
    } catch (error) {
      const revoked = lifetime.signal.aborted;
      if (target) await close();
      if (controlled) {
        const uncertain = approved && error.dispatched !== false;
        if (error.code === 'WINDOW_HANDOFF_REQUIRED') {
          outcome = uncertain ? 'unknown' : 'handoff';
          return await transfer(toolSignal, uncertain);
        }
        if (uncertain) {
          outcome = 'unknown';
          return { status: outcome, reason: '操作可能已执行，无法确认结果。请用户核对窗口，本轮禁止重试。' };
        }
        if (signal.aborted || toolSignal?.aborted) outcome = 'cancelled';
        else if (error.name === 'TimeoutError') outcome = 'timeout';
        else if (revoked) outcome = 'revoked';
        return { status: 'failed', reason: !target ? '无法唯一识别窗口，请核对完整标题和窗口状态。'
          : '窗口、控件或授权已变化，或窗口服务不可用。本轮已停止，请重新确认窗口。' };
      }
      if (revoked) throw new Error('测试窗口状态或授权已变化，本轮窗口验收已停止。', { cause: error });
      throw error;
    } finally {
      busy = false;
      if (controlled) record?.(target, step.action, outcome, Date.now() - started, decision);
    }
  }

  function screenshotTarget(title) {
    if (!target && !controlled) return;
    if (!session || signal.aborted || lifetime.signal.aborted || target.title !== title || busy) {
      throw new Error('请确认测试窗口授权与当前操作状态。');
    }
    return verifyTarget();
  }

  // Keep the frame in memory until both the desktop driver and the host have
  // revalidated the same window. Approval and capture exclude other actions.
  async function capture(title, signal, readFrame) {
    if (!controlled) throw new Error('此窗口不支持受控截图。');
    const started = Date.now();
    let outcome = 'failed';
    if (busy) throw new Error('请等上一条窗口操作结束后再试。');
    busy = true;
    try {
      if (!session || lifetime.signal.aborted || target.title !== title) throw new Error('请先确认目标窗口。');
      const hwnd = verifyTarget();
      const result = await session.withApproval((current, verifyBeforeCapture) =>
        readFrame(hwnd, current, async () => {
          await verifyBeforeCapture();
          verifyTarget();
        }), signal);
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      verifyTarget();
      outcome = result.png ? 'completed' : 'denied';
      if (!result.png) await close();
      return result;
    } catch (error) {
      await close();
      if (error.code === 'WINDOW_HANDOFF_REQUIRED') {
        outcome = 'handoff';
        return transfer(signal);
      }
      if (signal.aborted) outcome = 'cancelled';
      throw new Error('未能确认已授权窗口或截图状态，本轮已停止。', { cause: error });
    } finally {
      busy = false;
      record?.(target, 'capture', outcome, Date.now() - started);
    }
  }

  return { run, close, screenshotTarget, controlled, capture,
    get revoked() { return lifetime.signal.aborted || signal.aborted; } };
}
