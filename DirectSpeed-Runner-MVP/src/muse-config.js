export function museConfig(env = process.env) {
  const owner = env.MUSE_OWNER_ID?.trim();
  const account = env.MUSE_INSTAGRAM_ACCOUNT?.trim().replace(/^@/, '').toLowerCase();
  if (!owner && !account) return null;
  if (!owner || !account || !/^[a-z0-9._]{1,30}$/.test(account)) {
    throw new Error('Configure MUSE_OWNER_ID e MUSE_INSTAGRAM_ACCOUNT válidos para habilitar o Muse.');
  }

  const origins = (env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!origins.length || origins.some(origin => !isAllowedOrigin(origin, env.NODE_ENV))) {
    throw new Error('Configure as origens exatas do DirectSpeed em ALLOWED_ORIGINS para habilitar o Muse.');
  }
  if (Buffer.byteLength(env.JWT_SECRET || '') < 32) {
    throw new Error('O Muse exige JWT_SECRET com pelo menos 32 bytes.');
  }
  return { owner, account, origins };
}

function isAllowedOrigin(origin, nodeEnv) {
  try {
    const url = new URL(origin);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.origin === origin &&
      (url.protocol === 'https:' || (local && nodeEnv !== 'production' && url.protocol === 'http:'));
  } catch {
    return false;
  }
}
