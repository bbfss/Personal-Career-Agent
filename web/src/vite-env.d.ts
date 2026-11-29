/// <reference types="vite/client" />

/** 本次构建的唯一标识；开发服务器与测试里为空串 */
declare const __PCA_BUILD_ID__: string;
/** 仓库根目录 VERSION */
declare const __PCA_APP_VERSION__: string;

// 仅供 vite.config.ts 使用的最小声明（前端工程不安装 @types/node）
declare module "node:child_process" {
  export function execFileSync(file: string, args: string[], options: { encoding: "utf8"; stdio: ["ignore", "pipe", "ignore"] }): string;
}
declare module "node:crypto" {
  interface Hash { update(data: string | Uint8Array): Hash; digest(encoding: "hex"): string }
  export function createHash(algorithm: "sha256"): Hash;
}
declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: "utf8"): string;
}
