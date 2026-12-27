// T-140 契约测试类型垫片：web 是浏览器包，tsconfig.app 有意不含 node types（同 favicon.test.ts
// 避 node 依赖的纪律）；但样式契约测试需在运行时读 styles.css 源（vitest 跑在 node 进程，
// node builtins 运行时可用，仅类型缺声明）。此垫片只覆盖本包测试用到的两个 builtins 子集。
declare const __dirname: string;

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: string): string;
}

declare module 'node:path' {
  export function join(...parts: string[]): string;
}