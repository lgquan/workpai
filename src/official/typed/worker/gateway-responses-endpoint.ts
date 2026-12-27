/** Both callers validate transport and credentials before selecting the Responses path. */
export function responsesEndpoint(baseUrl: string): URL {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/u, '');
  if (/\/(?:chat\/completions|messages)$/iu.test(path)) {
    throw new TypeError('OpenAI Responses 与 API 地址不匹配。请在「设置 → 模型」填写基础地址或以 /responses 结尾的地址。');
  }
  url.pathname = path.endsWith('/responses') ? path : path + '/responses';
  return url;
}
