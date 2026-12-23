const { ipcRenderer } = require('electron');

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let ripple;

function drawAnnotation(mark, { shape, x, y, width, height, label }) {
  mark.dataset.shape = shape;
  if (shape === 'point') {
    mark.style.left = x + 'px';
    mark.style.top = y + 'px';
    mark.style.transform = `scale(${x + 42 > innerWidth ? -1 : 1}, ${y + 42 > innerHeight ? -1 : 1})`;
    return;
  }
  // Clip against this monitor. Clamp each edge independently so a target
  // at the screen boundary remains enclosed even at mixed DPI.
  const halfWidth = shape === 'label' ? 7 : Math.max(13, width / 2 + 6);
  const halfHeight = shape === 'label' ? 7 : Math.max(13, height / 2 + 6);
  const left = Math.max(2, x - halfWidth), top = Math.max(2, y - halfHeight);
  mark.style.transform = '';
  mark.style.left = left + 'px';
  mark.style.top = top + 'px';
  mark.style.width = Math.min(innerWidth - 2, x + halfWidth) - left + 'px';
  mark.style.height = Math.min(innerHeight - 2, y + halfHeight) - top + 'px';
  if (shape !== 'label') return;
  const caption = document.getElementById('label');
  caption.textContent = label;
  const above = y - height / 2 - caption.offsetHeight - 12;
  const below = y + height / 2 + 12;
  caption.style.left = Math.max(6, Math.min(innerWidth - caption.offsetWidth - 6, x - caption.offsetWidth / 2)) + 'px';
  caption.style.top = Math.max(6, above >= 6 ? above : Math.min(innerHeight - caption.offsetHeight - 6, below)) + 'px';
}

ipcRenderer.on('marina:glow', (_event, message) => {
  const { kind, x, y, state, arrow } = message;
  if (state) document.body.dataset.state = state;
  if (!kind) return;
  ripple?.cancel();
  delete document.body.dataset.pointing;
  const mark = document.getElementById('annotation');
  delete mark.dataset.shape;
  document.getElementById('label').textContent = '';
  if (kind === 'clear') return;
  if (kind === 'annotation') return drawAnnotation(mark, message);
  const pointer = document.getElementById('pointer');
  document.body.dataset.pointing = arrow ? 'arrow' : 'halo';
  pointer.style.left = x + 'px';
  pointer.style.top = y + 'px';
  // Keep the tip on the actual hotspot, even against the bottom or right edge.
  const flipX = x + 24 > innerWidth ? -1 : 1;
  const flipY = y + 24 > innerHeight ? -1 : 1;
  pointer.style.transform = `scale(${flipX}, ${flipY})`;
  if ((kind === 'click' || kind === 'target') && !reduced.matches) {
    ripple = document.getElementById('pulse').animate([
      { opacity: 1, transform: 'scale(.65)' },
      { opacity: 0, transform: 'scale(2.6)' },
    ], { duration: 390, easing: 'ease-out' });
  }
});
