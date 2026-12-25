// Minimal ambient declarations for Node built-ins and heavy third-party packages
// so incremental `checkJs` runs in ~2-3s without requiring @types/node, @types/react,
// or loading ~1,400 googleapis .d.ts files.

declare var process: {
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  cwd(): string;
  exit(code?: number): never;
  nextTick(fn: (...args: any[]) => void, ...args: any[]): void;
  [key: string]: any;
};

declare var Buffer: {
  from(...args: any[]): any;
  isBuffer(value: any): boolean;
  concat(list: any[], totalLength?: number): any;
  byteLength(value: any, encoding?: string): number;
  alloc(size: number, fill?: any, encoding?: string): any;
  [key: string]: any;
};

declare module "path" {
  const pathMod: any;
  export default pathMod;
  export const join: (...paths: string[]) => string;
  export const resolve: (...paths: string[]) => string;
  export const dirname: (p: string) => string;
  export const basename: (p: string, ext?: string) => string;
  export const extname: (p: string) => string;
  export const relative: (from: string, to: string) => string;
  export const normalize: (p: string) => string;
  export const posix: any;
  export const sep: string;
}
declare module "node:path" {
  export * from "path";
  export { default } from "path";
}

declare module "fs" {
  const fsMod: any;
  export default fsMod;
  export const existsSync: (p: string) => boolean;
  export const readFileSync: (p: string, enc?: any) => any;
  export const writeFileSync: (p: string, data: any, enc?: any) => void;
  export const readdirSync: (p: string, opts?: any) => any[];
  export const mkdirSync: (p: string, opts?: any) => any;
  export const rmSync: (p: string, opts?: any) => void;
  export const mkdtempSync: (prefix: string) => string;
  export const statSync: (p: string) => any;
}
declare module "node:fs" {
  export * from "fs";
  export { default } from "fs";
}

declare module "crypto" {
  const cryptoMod: any;
  export default cryptoMod;
  export const createHash: (alg: string) => any;
  export const createHmac: (alg: string, key: any) => any;
  export const randomBytes: (size: number) => any;
  export const randomUUID: () => string;
  export const timingSafeEqual: (a: any, b: any) => boolean;
}
declare module "node:crypto" {
  export * from "crypto";
  export { default } from "crypto";
}

declare module "os" {
  const osMod: any;
  export default osMod;
  export const tmpdir: () => string;
}
declare module "node:os" {
  export * from "os";
  export { default } from "os";
}

declare module "url" {
  const urlMod: any;
  export default urlMod;
  export const fileURLToPath: (url: string | URL) => string;
  export const pathToFileURL: (p: string) => URL;
}
declare module "node:url" {
  export * from "url";
  export { default } from "url";
}

declare module "util" {
  const utilMod: any;
  export default utilMod;
  export const promisify: (fn: any) => any;
}
declare module "node:util" {
  export * from "util";
  export { default } from "util";
}

declare module "stream" {
  const streamMod: any;
  export default streamMod;
  export const Readable: any;
  export const Writable: any;
  export const PassThrough: any;
}
declare module "node:stream" {
  export * from "stream";
  export { default } from "stream";
}

declare module "node:async_hooks" {
  export const AsyncLocalStorage: any;
}

declare module "node:child_process" {
  export const execFileSync: (...args: any[]) => any;
  export const execSync: (...args: any[]) => any;
  export const spawn: (...args: any[]) => any;
}

declare module "googleapis" {
  export const google: any;
  export type sheets_v4 = any;
}

declare module "@supabase/supabase-js" {
  export const createClient: (...args: any[]) => any;
  export type SupabaseClient = any;
}

declare module "@vercel/functions" {
  export const waitUntil: (promise: Promise<any>) => void;
}

declare module "redis" {
  export const createClient: (...args: any[]) => any;
}

declare module "nodemailer" {
  const nodemailer: any;
  export default nodemailer;
  export const createTransport: (...args: any[]) => any;
}

declare module "jsonwebtoken" {
  const jwt: any;
  export default jwt;
}

declare module "@anthropic-ai/sdk" {
  const Anthropic: any;
  export default Anthropic;
}

declare module "@resvg/resvg-js" {
  export const Resvg: any;
}

declare module "pdfjs-dist" {
  const pdfjs: any;
  export default pdfjs;
}

declare module "xlsx" {
  const xlsx: any;
  export default xlsx;
}
