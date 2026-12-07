export function rateLimit({
  limit, key = req => req.socket.remoteAddress, writesOnly = false,
}) {
  const windowMs = 60_000;
  const buckets = new Map();
  let currentWindow = 0;
  return (req, res, next) => {
    if (writesOnly && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    if (window !== currentWindow) {
      buckets.clear();
      currentWindow = window;
    }
    const client = key(req);
    const count = buckets.get(client) || 0;
    if (count >= limit || (!count && buckets.size >= 4096)) {
      res.set('Retry-After', String(Math.ceil(((window + 1) * windowMs - now) / 1000)));
      return res.status(429).json({ error: 'Limite de requisições atingido.' });
    }
    buckets.set(client, count + 1);
    return next();
  };
}
