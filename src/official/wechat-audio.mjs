const sampleRate = 16_000;
const maxSamples = sampleRate * 65;
const opusHeader = Buffer.from('#!OPUS_RAW_V1');
const silkHeader = Buffer.from('#!SILK_V3');

function startsWith(bytes, header, offset = 0) {
  return bytes.subarray(offset, offset + header.length).equals(header);
}

function pcmFromChannels({ channelData, sampleRate: inputRate, samplesDecoded }) {
  if (!channelData?.length || !samplesDecoded || !inputRate) throw new Error('wechat-audio-empty');
  const length = Math.floor(samplesDecoded * sampleRate / inputRate);
  if (length > maxSamples) throw new Error('wechat-audio-too-long');
  const pcm = Buffer.alloc(length * 2);
  for (let i = 0; i < length; i++) {
    const source = i * inputRate / sampleRate;
    const whole = Math.floor(source);
    const next = Math.min(whole + 1, samplesDecoded - 1);
    let value = 0;
    for (const channel of channelData) value += channel[whole] + (channel[next] - channel[whole]) * (source - whole);
    value = Math.max(-1, Math.min(1, value / channelData.length));
    pcm.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), i * 2);
  }
  return pcm;
}

function opusPackets(bytes) {
  // iLink OPUS_RAW_V1 uses three metadata bytes followed by LE16-length packets.
  const packets = [];
  let offset = opusHeader.length + 3;
  while (offset + 2 <= bytes.length) {
    const size = bytes.readUInt16LE(offset);
    offset += 2;
    if (size === 0 && offset === bytes.length) break;
    if (size < 1 || size > 1275 || offset + size > bytes.length || packets.length >= 3300) {
      throw new Error('invalid-wechat-opus-frame');
    }
    packets.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== bytes.length || !packets.length) throw new Error('invalid-wechat-opus-frame');
  return packets;
}

export async function decodeWechatAudio(bytes) {
  let format;
  let pcm;
  if (startsWith(bytes, silkHeader) || (bytes[0] === 2 && startsWith(bytes, silkHeader, 1))) {
    format = 'silk';
    const { decode } = await import('silk-wasm');
    const { data } = await decode(bytes, sampleRate);
    pcm = Buffer.from(data);
  } else if (startsWith(bytes, opusHeader)) {
    format = 'opus-raw-v1';
    const { OpusDecoder } = await import('opus-decoder');
    const packets = opusPackets(bytes);
    const decoder = new OpusDecoder({ channels: 1, sampleRate });
    await decoder.ready;
    try {
      const decoded = decoder.decodeFrames(packets);
      if (decoded.errors.length) throw new Error('wechat-opus-decode-failed');
      pcm = pcmFromChannels(decoded);
    } finally { decoder.free(); }
  } else if (startsWith(bytes, Buffer.from('ID3')) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    format = 'mp3';
    const { MPEGDecoder } = await import('mpg123-decoder');
    const decoder = new MPEGDecoder();
    await decoder.ready;
    try {
      pcm = pcmFromChannels(decoder.decode(bytes));
    } finally { decoder.free(); }
  } else {
    throw new Error('unsupported-wechat-audio');
  }
  if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > maxSamples * 2) throw new Error('invalid-wechat-audio');
  return { pcm, format };
}
