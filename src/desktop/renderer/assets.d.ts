declare module '*.png' {
  const path: string;
  export default path;
}

interface Window {
  readonly workpai: import('../typed/contract.js').DesktopApi;
}
