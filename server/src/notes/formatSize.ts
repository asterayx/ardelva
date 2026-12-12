export function fmtSize(n: number): string {
  return n < 1024 ? `${n} 字节` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
