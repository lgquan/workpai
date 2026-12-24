export function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

// Protocol envelopes and their nested fields are JSON objects.
export function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Activity probes may also inspect an error code on an Error or callable object.
export function propertyRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? value as Record<string, unknown> : undefined;
}

export function safelyNotify<T>(observer: ((event: T) => unknown) | undefined, event: T): void {
  try {
    void Promise.resolve(observer?.(event)).catch(() => {});
  } catch {
    // Observers cannot interrupt model requests.
  }
}
