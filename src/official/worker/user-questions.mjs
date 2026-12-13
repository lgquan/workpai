const field = (value, max) => typeof value === 'string' && value.length <= max && Boolean(value.trim());

export function normalizeWorkerQuestions(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 4) return undefined;
  const seen = new Set();
  const questions = [];
  for (const row of rows) {
    if (!field(row?.question, 2000) || seen.has(row.question) || !field(row.header, 80)
        || !Array.isArray(row.options) || row.options.length < 2 || row.options.length > 4
        || (row.multiSelect !== undefined && typeof row.multiSelect !== 'boolean')) return undefined;
    const labels = new Set();
    const options = [];
    for (const option of row.options) {
      if (!field(option?.label, 160) || labels.has(option.label) || typeof option.description !== 'string'
          || option.description.length > 1200) return undefined;
      labels.add(option.label);
      options.push({ label: option.label, description: option.description });
    }
    seen.add(row.question);
    questions.push({ question: row.question, header: row.header, options, multiSelect: row.multiSelect === true });
  }
  return questions;
}

export function normalizeWorkerAnswers(rows, questions) {
  if (!Array.isArray(rows) || rows.length !== questions.length) return undefined;
  const answers = [];
  for (const [index, row] of rows.entries()) {
    const question = questions[index];
    if (!row || typeof row !== 'object' || Object.keys(row).some(key => key !== 'selected' && key !== 'custom')
        || !Array.isArray(row.selected) || row.selected.length > (question.multiSelect ? question.options.length : 1)
        || new Set(row.selected).size !== row.selected.length
        || row.selected.some(label => !question.options.some(option => option.label === label))) return undefined;
    if (row.custom !== undefined && (typeof row.custom !== 'string' || row.custom.length > 4000)) return undefined;
    const custom = row.custom?.trim();
    if (!question.multiSelect && custom && row.selected.length) return undefined;
    answers.push({ selected: [...row.selected], ...(custom && { custom }) });
  }
  return answers;
}
