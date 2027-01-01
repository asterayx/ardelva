// workerd 在 nodejs_compat 下提供 node:async_hooks；这里只声明用到的部分（不引入整套 @types/node，避免和 workers-types 冲突）
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, fn: () => R): R;
    getStore(): T | undefined;
  }
}
declare module "node:crypto" {
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}
