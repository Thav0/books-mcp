// The key of one start of the app, which the link of the app carries after "#token=".
const TOKEN_HASH = /^#token=([A-Za-z0-9_-]{43})$/;

export function takeToken(hash: string, stored: string | null): { token: string | null; fromAddress: boolean } {
  const found = TOKEN_HASH.exec(hash);
  return found ? { token: found[1]!, fromAddress: true } : { token: stored, fromAddress: false };
}
