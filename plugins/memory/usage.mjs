const isCount = value => Number.isSafeInteger(value) && value >= 0;

function sumField(samples, field) {
  if (!samples.length || !samples.every(sample => isCount(sample[field]))) return undefined;
  const total = samples.reduce((sum, sample) => sum + sample[field], 0);
  return isCount(total) ? total : undefined;
}

function currencyOf(value) {
  return typeof value === 'string' && /^[A-Z]{3}$/u.test(value) ? value : undefined;
}

export function normalizeMemoryUsage(sample) {
  const inputTokens = isCount(sample?.inputTokens) ? sample.inputTokens : undefined;
  const outputTokens = isCount(sample?.outputTokens) ? sample.outputTokens : undefined;
  const cacheReadTokens = isCount(sample?.cacheReadTokens) ? sample.cacheReadTokens : undefined;
  const cacheWriteTokens = isCount(sample?.cacheWriteTokens) ? sample.cacheWriteTokens : undefined;
  const reportedPrice = sample?.reportedPrice;
  const amount = reportedPrice ? Number(reportedPrice.amount) : NaN;
  return {
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    complete: sample?.complete === true && inputTokens !== undefined && outputTokens !== undefined,
    ...(typeof sample?.modelProvider === 'string' && { modelProvider: sample.modelProvider }),
    ...(typeof sample?.model === 'string' && { model: sample.model }),
    ...(Number.isFinite(amount) && amount >= 0 && {
      reportedPrice: { amount, ...(currencyOf(reportedPrice.currency) && { currency: currencyOf(reportedPrice.currency) }) },
    }),
  };
}

export function summarizeMemoryUsage(samples) {
  if (!samples.length) return undefined;
  const requestSamples = samples.filter(sample => sample.inputTokens !== undefined || sample.outputTokens !== undefined);
  const inputTokens = sumField(requestSamples, 'inputTokens');
  const outputTokens = sumField(requestSamples, 'outputTokens');
  const cacheReadTokens = sumField(requestSamples, 'cacheReadTokens');
  const cacheWriteTokens = sumField(requestSamples, 'cacheWriteTokens');
  const inputComplete = inputTokens !== undefined && outputTokens !== undefined;
  const prices = new Map();
  for (const sample of samples) {
    if (!sample.reportedPrice) continue;
    const currency = currencyOf(sample.reportedPrice.currency) ?? '';
    const group = prices.get(currency) ?? { amount: 0, requests: 0 };
    group.amount += sample.reportedPrice.amount;
    group.requests += 1;
    prices.set(currency, group);
  }
  const reportedPrices = [...prices.entries()].map(([currency, value]) => ({
    ...(currency && { currency }), amount: Number(value.amount.toPrecision(12)), requests: value.requests,
  }));
  return {
    requests: requestSamples.length,
    complete: requestSamples.length > 0 && requestSamples.every(sample => sample.complete),
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(inputComplete && { totalTokens: inputTokens + outputTokens }),
    ...(inputComplete && cacheReadTokens !== undefined && cacheWriteTokens !== undefined && {
      uncachedInputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
    }),
    ...(inputTokens !== undefined && cacheReadTokens !== undefined && inputTokens > 0 && {
      cacheHitPercent: Number((cacheReadTokens / inputTokens * 100).toFixed(1)),
    }),
    reportedPriceStatus: reportedPrices.length ? 'reported' : 'unavailable',
    ...(reportedPrices.length && { reportedPrices }),
    models: [...new Set(samples.map(sample => [sample.modelProvider, sample.model].filter(Boolean).join('/')).filter(Boolean))],
  };
}
