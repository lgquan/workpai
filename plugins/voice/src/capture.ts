/**
 * capture.js — 用 ffmpeg 抓一帧当前屏幕，返回 PNG 字节。
 *
 * ffmpeg 直接写临时文件（不经过管道 stdout）：避免管道背压，也避免受限
 * 环境下 spawn 管道被拒。抓完即读回并清理。
 *
 * 悬浮窗通过 SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) 让自己从
 * 屏幕采集里消失，所以这里抓到的画面天然不含悬浮窗。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function buildCaptureArgs(out: string, { maxWidth = 1280 }: { maxWidth?: number | null } = {}) {
  let scaleArgs: string[] = [];
  if (maxWidth !== null) {
    const width = Number(maxWidth);
    if (!Number.isInteger(width) || width < 320 || width > 3840) {
      throw new RangeError('maxWidth must be null or an integer between 320 and 3840');
    }
    scaleArgs = ['-vf', `scale=${width}:-2`];
  }
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop',
    '-frames:v', '1',
    ...scaleArgs,
    '-f', 'image2', '-vcodec', 'png', out,
  ];
}

export function captureScreen(ffmpegPath: string, { timeoutMs = 8000, maxWidth = 1280 }: { timeoutMs?: number; maxWidth?: number | null } = {}) {
  return new Promise<Buffer>((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'screen-voice-'));
    const out = join(dir, 'frame.png');
    const args = buildCaptureArgs(out, { maxWidth });
    const child = spawn(ffmpegPath, args, { stdio: 'ignore', windowsHide: true });
    let settled = false;
    const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败无所谓 */ } };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* 已退出 */ }
      cleanup();
      reject(new Error('capture timeout'));
    }, timeoutMs);

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let data = null;
      try { data = readFileSync(out); } catch { /* 文件没生成 */ }
      cleanup();
      if (code !== 0 || !data || data.length === 0) {
        reject(new Error(`ffmpeg exit ${code}, no frame written`));
        return;
      }
      resolve(data);
    });
  });
}
