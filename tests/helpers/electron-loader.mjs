/**
 * electron-loader.mjs — 测试专用 ESM 解析钩子
 *
 * 作用：把 `import ... from 'electron'` 映射到同目录的桩模块，
 * 使 Node 里可以直接 import 主进程模块（src/main/updater.js）并驱动真实行为。
 * 用法（必须在 import 被测模块之前）：
 *   globalThis.__electronStub = { app, dialog, shell, net }
 *   register(new URL('./helpers/electron-loader.mjs', import.meta.url))
 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') {
    return {
      url: new URL('./electron-stub.mjs', import.meta.url).href,
      shortCircuit: true,
      format: 'module'
    }
  }
  return nextResolve(specifier, context)
}
