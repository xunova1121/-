/** 文件摘要：只用系统自带的加密接口，单独放一个小文件，免得为了算摘要把 XML 解析库、图标库带进首屏（2026-12-02） */

export async function diagramDigest(value) {
  const blob = value instanceof Blob ? value : new Blob([value]);
  if (blob.size > 20e6) throw Object.assign(new Error('图形产物超过20MB'), { code: 'DIAGRAM_SIZE', kind: 'input' });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (globalThis.crypto?.subtle)
    return 'sha256:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  let a = 2166136261,
    b = 5381;
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 16777619);
    b = Math.imul(b, 33) ^ byte;
  }
  return 'checksum:' + (a >>> 0).toString(16) + (b >>> 0).toString(16);
}

export async function digest(blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), (b) => b.toString(16).padStart(2, '0')).join('');
}
