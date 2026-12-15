import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSpeechTags, SPEECH_TAG_GUIDANCE, SpeechTagParser, TripleBacktickFilter } from '../lib/call-text.js';

function stripCode(fragments) {
  const filter = new TripleBacktickFilter();
  return fragments.map(fragment => filter.push(fragment)).join('') + filter.finish();
}

test('fenced code is excluded when fences arrive across stream fragments', () => {
  const marker = '`'.repeat(3);
  const source = '前文。\n' + marker + 'js\n不要朗读。;!?\n' + marker + '\n后文。';
  const partitions = [[...source]];
  for (let cut = 0; cut <= source.length; cut += 1) partitions.push([source.slice(0, cut), source.slice(cut)]);
  for (const fragments of partitions) {
    assert.equal(stripCode(fragments), '前文。\n\n后文。', JSON.stringify(fragments));
  }
});

test('an unclosed fence is excluded and finish allows the next reply', () => {
  const filter = new TripleBacktickFilter();
  const backtick = '`';
  assert.equal(filter.push('先说明。' + backtick), '先说明。');
  assert.equal(filter.push(backtick.repeat(2) + 'python\n未闭合的代码。'), '');
  assert.equal(filter.finish(), '');
  assert.equal(filter.push('下一轮正常回答。'), '下一轮正常回答。');
});

test('inline backticks, longer fences, and tilde fences are preserved', () => {
  const tick = '`';
  const fence = tick.repeat(4);
  const source = '保留 ' + tick + 'inline' + tick + '、' + tick.repeat(2) + 'double' + tick.repeat(2)
    + " 和 'single'。\n~~~js\nkeep_tilde();\n~~~\n" + fence + 'js\nkeep_four();\n' + fence;
  assert.equal(stripCode([...source]), source);
  for (const tail of [tick, tick.repeat(2)]) assert.equal(stripCode(['正文。\n', ...tail]), '正文。\n' + tail);
});

test('all official speech markers survive streaming and preserve their insertion position', () => {
  assert.doesNotMatch(SPEECH_TAG_GUIDANCE, /\[voice:/);
  const markers = [...SPEECH_TAG_GUIDANCE.matchAll(/\[([a-z ]+)\]/g)];
  assert.equal(new Set(markers.map(([, name]) => name)).size, 30);
  for (const [marker, name] of markers) {
    for (const spelling of [marker, '[voice:' + name + ']']) {
      const parser = new SpeechTagParser();
      const input = '前文。' + spelling + '后文。';
      const parts = [...input].map(char => parser.push(char)).concat(parser.finish());
      assert.equal(parts.map(part => part.text).join(''), '前文。后文。');
      assert.equal(parts.map(part => part.speech).join(''), '前文。' + marker + '后文。');
    }
  }
});

test('voice tags preserve unknown text and code examples across streamed fragments', () => {
  const tick = String.fromCharCode(96);
  const code = tick + '[sad]' + tick + '\n' + tick.repeat(3)
    + 'js\n"[laughing]"\n' + tick.repeat(3) + '\n';
  const literal = '[sad](https://example.com) [普通链接](https://example.com) [unknown] [voice:unknown] [seri';
  const input = '普通[serious]提醒。[voice:gasp]' + code + literal;
  const expected = { text: '普通提醒。' + code + literal, speech: '普通[serious]提醒。[gasp]' + code + literal };
  for (let cut = 0; cut <= input.length; cut++) {
    const parser = new SpeechTagParser();
    const parts = [parser.push(input.slice(0, cut)), parser.push(input.slice(cut)), parser.finish()];
    assert.equal(parts.map(part => part.text).join(''), expected.text);
    assert.equal(parts.map(part => part.speech).join(''), expected.speech);
  }
  assert.deepEqual(parseSpeechTags(input), expected);
  assert.deepEqual(parseSpeechTags('真好笑。[giggles]'), { text: '真好笑。', speech: '真好笑。[giggles]' });
});

test('laughs maps to laughing but quoted tags and links stay literal even across fragments', () => {
  const literal = '“[sad]” 「[laughs]」 `[laughing]` [laughs](url) [voice:gasp](url) \\[laughs]';
  const parser = new SpeechTagParser();
  const parts = [...('[laughs]' + literal + '[voice:laughs]')].map(char => parser.push(char)).concat(parser.finish());
  assert.equal(parts.map(part => part.text).join(''), literal);
  assert.equal(parts.map(part => part.speech).join(''), '[laughing]' + literal + '[laughing]');
});

test('the observed giggling typo stays literal across stream boundaries', () => {
  const input = '[h giggling]这下满意了吧。[h giggling]';
  const parser = new SpeechTagParser();
  const parts = [...input].map(char => parser.push(char)).concat(parser.finish());
  assert.equal(parts.map(part => part.text).join(''), input);
  assert.equal(parts.map(part => part.speech).join(''), input);
  const literal = '`[h giggling]` [h giggling](https://example.com) [unknown effect]';
  assert.deepEqual(parseSpeechTags(literal), { text: literal, speech: literal });
});
