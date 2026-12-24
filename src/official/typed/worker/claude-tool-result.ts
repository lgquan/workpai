export function toolSignal(context: unknown): AbortSignal | undefined {
  return context && typeof context === 'object' && 'signal' in context && context.signal instanceof AbortSignal
    ? context.signal : undefined;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

export function toolError(error: unknown) {
  const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message : '工具调用失败。';
  return { isError: true as const, ...textResult(message) };
}

export function jsonToolResult<T = void>(execute: (input: T) => unknown, signal?: AbortSignal) {
  return async (input: T) => {
    signal?.throwIfAborted();
    try {
      return textResult(JSON.stringify(await execute(input)));
    } catch (error) {
      signal?.throwIfAborted();
      return toolError(error);
    }
  };
}
