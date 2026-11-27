/**
 * electron-stub.mjs — `electron` 的最小桩（测试用）
 *
 * 行为由测试通过 `globalThis.__electronStub` 注入。这里导出的是**对象引用**，
 * 所以测试在 import 之后替换 `stub.net.fetch` / `stub.dialog.showMessageBox` 依然生效
 * （替换整个对象不会生效，请注意）。
 */
const stub = globalThis.__electronStub || {}

export const app = stub.app || {
  getVersion: () => '0.0.0',
  getPath: () => process.cwd()
}
export const dialog = stub.dialog || { showMessageBox: async () => ({ response: 0 }) }
export const shell = stub.shell || { openExternal: async () => {}, showItemInFolder: () => {} }
export const clipboard = stub.clipboard || { writeText: () => {} }
export const net = stub.net || {
  fetch: async () => {
    throw new Error('net.fetch 未注入')
  }
}
export default stub
