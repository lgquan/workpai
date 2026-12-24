const words = new Intl.Segmenter('zh', { granularity: 'word' });
const stopWords = new Set(['的', '了', '是', '和', '有', '什么', '如何', '怎么', '哪些', '请', '帮', '一下', 'the', 'a', 'an', 'is', 'and', 'or', 'what', 'how', 'to', 'of', 'for', 'in']);

export function searchTokens(text: string) {
  const result = [];
  for (const { segment, isWordLike } of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (!isWordLike || stopWords.has(segment) || !/^[\p{L}\p{N}\p{M}]+$/u.test(segment)) continue;
    result.push(segment);
  }
  // Bigrams keep Chinese searches useful when the query and document segment differently.
  for (const run of text.match(/[\p{Script=Han}]+/gu) ?? []) {
    const characters = [...run];
    for (let index = 1; index < characters.length; index++) result.push(characters[index - 1] + characters[index]);
  }
  return result.join(' ');
}
