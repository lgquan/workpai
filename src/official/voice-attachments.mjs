import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import { screenshotTarget } from './window-pixels.mjs';

const frames = Symbol('windowFrames');

// Keep the entire frame in view: normalized points must still map to the
// original screenshot. No padding, cropping, filesystem cache or upload index.
async function projectFrame(ref, source, target, signal) {
  const { default: sharp } = await import('sharp');
  const picture = sharp(source, { limitInputPixels: screenshotTarget.longEdge ** 2 });
  const { format, width: actualWidth, height: actualHeight, depth, space, hasAlpha } = await picture.metadata();
  if ('image/' + format !== ref.mediaType || actualWidth !== ref.width || actualHeight !== ref.height) {
    throw new Error('Window image metadata mismatch.');
  }
  let { width, height } = target;
  if (depth === 'uchar' && space === 'srgb' && ref.width <= width && ref.height <= height && source.length <= target.maxImageBytes) {
    return { data: source, width: ref.width, height: ref.height, mediaType: ref.mediaType, depth, space, hasAlpha };
  }
  for (let attempt = 0; attempt < 3 && Math.min(width, height) >= 32; attempt++) {
    signal?.throwIfAborted();
    const { data, info } = await picture.clone()
      .resize(width, height, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' }).toColourspace('srgb').jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true });
    if (data.length <= target.maxImageBytes) {
      return {
        data, width: info.width, height: info.height, mediaType: 'image/jpeg',
        depth: 'uchar', space: 'srgb', hasAlpha: false,
      };
    }
    const scale = 0.9 * Math.sqrt(target.maxImageBytes / data.length);
    width = Math.floor(info.width * scale);
    height = Math.floor(info.height * scale);
  }
  throw new Error('Window image exceeds the model budget.');
}

// DSH reads an ImageBlock through the configured attachment service. A user's
// one-time window grant is valid only for the exact frozen ref in that call.
// The ID alone (a copy, replay, or another request) cannot retrieve the frame.
export default class VoiceAttachmentStore extends LocalAttachmentStore {
  [frames] = new WeakMap();

  holdWindowImage(ref, data, signal) {
    signal.throwIfAborted();
    this[frames].set(ref, data);
    const release = () => {
      this[frames].delete(ref);
      signal.removeEventListener('abort', release);
    };
    signal.addEventListener('abort', release, { once: true });
    return release;
  }

  imageHostPath(ref) {
    if (String(ref.attachmentId).startsWith('window:')) return;
    return super.imageHostPath(ref);
  }

  async readImageRequest(ref, target, signal) {
    if (!String(ref.attachmentId).startsWith('window:')) return super.readImageRequest(ref, target, signal);
    signal?.throwIfAborted();
    const source = this[frames].get(ref);
    if (!source) throw new Error('Window image unavailable.');
    const frame = await projectFrame(ref, source, target, signal);
    signal?.throwIfAborted();
    if (!this[frames].has(ref)) throw new Error('Window image expired.');
    return { variantId: ref.attachmentId, attachment: ref, ...frame, bytes: frame.data.length };
  }
}
