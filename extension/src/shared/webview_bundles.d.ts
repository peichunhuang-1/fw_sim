// Virtual modules injected by esbuild.mjs containing the compiled browser IIFE scripts for each webview.

declare module "webview:editor" {
  const script: string;
  export default script;
}

declare module "webview:viewer" {
  const script: string;
  export default script;
}

declare module "webview:import" {
  const script: string;
  export default script;
}
