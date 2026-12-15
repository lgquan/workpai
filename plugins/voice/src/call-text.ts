const SPEECH_CONTROL_TAGS = {
  sad: '悲伤', amazed: '惊叹', 'deep and loud shouting': '深沉大声呐喊',
  trembling: '颤抖', angry: '愤怒', excited: '兴奋', sarcastic: '讽刺',
  curious: '好奇', 'like dracula': '吸血鬼语气', bored: '无聊', tired: '疲倦',
  scornful: '轻蔑', shouting: '大喊', asmr: 'ASMR 轻声', panicked: '惊慌',
  mischievously: '调皮', empathetic: '共情', whispers: '低声耳语',
  reluctantly: '不情愿', crying: '哭泣', serious: '严肃',
  'very slowly': '非常缓慢', 'very fast': '非常快速',
};
const SPEECH_PARALANGUAGE_TAGS = {
  gasp: '倒吸气', sighing: '叹息', 'clears throat': '清嗓', giggles: '咯咯笑',
  laughing: '大笑', cough: '咳嗽', snorts: '哼声或嗤笑',
};

const describeTags = (tags: Record<string, string>) => Object.entries(tags)
  .map(([name, effect]) => `[${name}]（${effect}）`).join('、');
const SPEECH_MARKERS = [...Object.keys(SPEECH_CONTROL_TAGS), ...Object.keys(SPEECH_PARALANGUAGE_TAGS), 'laughs']
  .flatMap(name => {
    const tag = name === 'laughs' ? '[laughing]' : `[${name}]`;
    return [{ marker: `[${name}]`, tag }, { marker: `[voice:${name}]`, tag }];
  });

export const SPEECH_TAG_GUIDANCE = [
  '自然语气即可时直接写正文。需要时可以插入下列播报标记，用语境决定语气和拟声。克制使用，笑声只用于确实好笑的场合。',
  '控制类标记放在需要改变语气的文字前，作用于后续文本，直到下一个控制标记，作用范围也受 TTS 自动切分影响。' + describeTags(SPEECH_CONTROL_TAGS),
  '富语言标记放在笑声、叹息等应该发生的位置，前后语气保持原样。' + describeTags(SPEECH_PARALANGUAGE_TAGS),
  '播报标记必须逐字照抄表中的写法，包括方括号内的小写字母和空格。例如，咯咯笑写作 [giggles]。找不到适合的标签时直接写正文。引用标记或展示代码时，用 Markdown 代码格式。',
].join('\n');

interface SpeechText {
  text: string;
  speech: string;
}

/** Project streamed model output to visible text and native TTS text. */
export class SpeechTagParser {
  private pending = '';
  private codeTicks = 0;
  private previous = '';

  push(chunk: string): SpeechText {
    const source = this.pending + chunk;
    this.pending = '';
    const result = { text: '', speech: '' };
    const append = (text: string) => {
      result.text += text;
      result.speech += text;
      if (text) this.previous = text.slice(-1);
    };
    const tokens = /\x60+|\[/g;
    let cursor = 0;
    for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
      append(source.slice(cursor, token.index));
      if (token[0] !== '[') {
        if (tokens.lastIndex === source.length) {
          this.pending = token[0];
          return result;
        }
        const count = token[0].length;
        if (!this.codeTicks) this.codeTicks = count;
        else if (count === this.codeTicks) this.codeTicks = 0;
      } else if (!this.codeTicks && !/[\\"'“‘「『]/u.test(this.previous)) {
        const marker = SPEECH_MARKERS.find(({ marker }) => source.startsWith(marker, token.index));
        if (marker) {
          const end = token.index + marker.marker.length;
          // Wait for a possible Markdown destination before hiding a label.
          if (end === source.length) {
            this.pending = marker.marker;
            return result;
          }
          if (source[end] === '(') append(marker.marker);
          else result.speech += marker.tag;
          cursor = tokens.lastIndex = end;
          continue;
        }
        const remaining = source.slice(token.index);
        if (SPEECH_MARKERS.some(({ marker }) => marker.startsWith(remaining))) {
          this.pending = remaining;
          return result;
        }
      }
      append(token[0]);
      cursor = tokens.lastIndex;
    }
    append(source.slice(cursor));
    return result;
  }

  finish(): SpeechText {
    const text = this.pending;
    this.pending = '';
    const marker = SPEECH_MARKERS.find(entry => entry.marker === text);
    if (marker) return { text: '', speech: marker.tag };
    return { text, speech: text };
  }
}

export function parseSpeechTags(input: string): SpeechText {
  const parser = new SpeechTagParser();
  const body = parser.push(input);
  const tail = parser.finish();
  return { text: body.text + tail.text, speech: body.speech + tail.speech };
}

/** Remove only triple-backtick regions from the speech branch of a reply. */
export class TripleBacktickFilter {
  private inCode = false;
  private backticks = 0;

  push(chunk: string): string {
    let text = '';
    for (const character of chunk) {
      if (character === '`') {
        this.backticks += 1;
        continue;
      }
      text += this.flushBackticks();
      if (!this.inCode) text += character;
    }
    return text;
  }

  finish(): string {
    const text = this.flushBackticks();
    this.inCode = false;
    return text;
  }

  private flushBackticks(): string {
    const count = this.backticks;
    this.backticks = 0;
    // Wait for the entire run so inline code and other fence lengths survive.
    if (count === 3) {
      this.inCode = !this.inCode;
      return '';
    }
    return this.inCode ? '' : '`'.repeat(count);
  }
}

/** Strip Markdown backtick and tilde fences while releasing ordinary prose immediately. */
export class MarkdownFenceFilter {
  private pending = '';
  private plainLine = false;
  private fence?: string;

  push(chunk: string): string {
    let text = '';
    for (const part of chunk.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
      if (this.plainLine) {
        text += part;
        this.plainLine = !part.endsWith('\n');
        continue;
      }
      this.pending += part;
      if (part.endsWith('\n')) text += this.consumeLine();
      else if (!this.fence && !/^ {0,3}(?:(?:`{0,2}|~{0,2})$|`{3}|~{3})/u.test(this.pending)) {
        this.plainLine = true;
        text += this.pending;
        this.pending = '';
      }
    }
    return text;
  }

  finish(): string { return this.consumeLine(); }

  private consumeLine(): string {
    const line = this.pending;
    this.pending = '';
    const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n)?$/u.exec(line);
    if (this.fence) {
      if (match && match[1][0] === this.fence[0] && match[1].length >= this.fence.length && !match[2].trim()) {
        this.fence = undefined;
      }
      return '';
    }
    if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
      this.fence = match[1];
      return '';
    }
    return line;
  }
}
