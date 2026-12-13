import type { Rectangle } from 'electron';

const FULL = { width: 280, height: 420, margin: 22 };
const COMPACT = { width: 192, height: 40, margin: 12 };
const RIGHT_MARGIN = 8;
const TOP_MARGIN = 50;

export function initialBounds(workArea: Rectangle): Rectangle {
  const width = FULL.width + 2 * FULL.margin;
  const height = FULL.height + 2 * FULL.margin;
  return {
    x: Math.max(workArea.x - FULL.margin, workArea.x + workArea.width - FULL.width - RIGHT_MARGIN - FULL.margin),
    y: Math.max(workArea.y, Math.min(workArea.y + TOP_MARGIN, workArea.y + workArea.height - height)),
    width,
    height,
  };
}

export function layoutBounds(current: Rectangle, workArea: Rectangle, compact: boolean): Rectangle {
  const layout = compact ? COMPACT : FULL;
  const previous = compact ? FULL : COMPACT;
  const width = layout.width + 2 * layout.margin;
  const height = layout.height + 2 * layout.margin;
  const right = Math.min(current.x + current.width - previous.margin, workArea.x + workArea.width);
  return {
    x: Math.max(workArea.x - layout.margin, right - width + layout.margin),
    y: Math.max(workArea.y, Math.min(current.y, workArea.y + workArea.height - height)),
    width,
    height,
  };
}
