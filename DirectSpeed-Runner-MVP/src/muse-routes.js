import cors from 'cors';
import express from 'express';
import { ApiError } from './muse-core.js';
import { rateLimit } from './request-limit.js';

const read = 'read';
const leadWrite = 'leads:write';
const execute = 'tasks:execute';
const replyWrite = 'replies:write';

const json = express.json({ limit: '16kb' });
const endpoint = handler => (req, res) => res.json(handler(req));
const page = (operation, req) => ({ items: operation(req.query.limit, req.query.offset) });

function body(req, fields) {
  const value = req.body === undefined && fields.length === 0 ? {} : req.body;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(field => !fields.includes(field))) {
    throw new ApiError(400, 'Corpo JSON inválido.');
  }
  return value;
}

export function installMuseRoutes(app, { config, uiOrigins, store, credentials, ownerAuth }) {
  app.get('/v1/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ ok: true, connector_enabled: Boolean(config), version: 'muse-mvp-2' });
  });

  const ui = express.Router();
  const api = express.Router();
  app.use('/api/muse', ui);
  app.use('/v1', api);

  const noCache = (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };
  ui.use(noCache);
  api.use(noCache);

  const uiCors = cors({
    origin: uiOrigins,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  });
  ui.use((req, res, next) => {
    const origin = req.get('Origin');
    if (origin && !uiOrigins.includes(origin)) {
      return res.status(403).json({ error: 'Origem não permitida.' });
    }
    uiCors(req, res, next);
  });
  if (!config) {
    const disabled = (_req, res) => res.status(503).json({ error: 'Integração Muse indisponível.' });
    ui.use(disabled);
    api.use(disabled);
    return;
  }

  ui.use(rateLimit({ limit: 180 }), ownerAuth, (req, res, next) => {
    if (req.user.id !== config.owner) return res.status(403).json({ error: 'Integração indisponível para esta conta.' });
    next();
  }, rateLimit({ limit: 40, key: req => req.user.id, writesOnly: true }), json);

  ui.get('/status', endpoint(() => {
    const { active_credentials, last_used_at } = credentials.status();
    return {
      enabled: true,
      account: config.account,
      counts: store.summary(),
      connector: { active_keys: active_credentials, last_used_at },
    };
  }));
  ui.get('/leads', endpoint(req => page(store.listLeads, req)));
  ui.post('/leads', endpoint(req => store.addLead(body(req, ['username']).username)));
  ui.post('/leads/import', endpoint(req => store.importLeads(body(req, ['usernames']).usernames)));
  ui.get('/leads/:id', endpoint(req => store.leadDetail(req.params.id, req.query)));
  ui.get('/tasks', endpoint(req => page(store.listTasks, req)));
  ui.post('/tasks', endpoint(req => {
    const { lead_id, message, consent_evidence } = body(req, ['lead_id', 'message', 'consent_evidence']);
    return store.draft(lead_id, message, consent_evidence);
  }));
  ui.post('/tasks/:id/approve', endpoint(req => {
    body(req, []);
    return store.approve(req.params.id);
  }));
  ui.post('/tasks/:id/cancel', endpoint(req => {
    body(req, []);
    return store.cancel(req.params.id);
  }));
  ui.post('/tasks/:id/reconcile', endpoint(req => store.reconcile(
    req.params.id, body(req, ['status', 'evidence', 'external_id']),
  )));
  ui.get('/replies', endpoint(req => page(store.listReplies, req)));
  ui.get('/audit', endpoint(req => page(store.listAudit, req)));
  ui.get('/credentials', endpoint(req => page(credentials.list, req)));
  ui.post('/credentials/:id/revoke', endpoint(req => {
    body(req, []);
    return credentials.revoke(req.params.id);
  }));

  api.use((req, res, next) => {
    if (req.get('Origin')) return res.status(403).json({ error: 'Conector acessível somente entre servidores.' });
    next();
  }, rateLimit({ limit: 180 }), json, (req, res, next) => {
    const credential = credentials.authenticate(req.get('X-API-Key'));
    if (!credential) return res.status(401).json({ error: 'Chave inválida ou revogada.' });
    req.museCredential = credential;
    next();
  }, rateLimit({
    limit: 30,
    key: req => req.museCredential.id,
    writesOnly: true,
  }));

  function scope(required) {
    return (req, res, next) => {
      if (!req.museCredential.scopes.includes(required)) {
        return res.status(403).json({ error: 'Permissão insuficiente para esta operação.' });
      }
      credentials.recordUse(req.museCredential.id);
      next();
    };
  }

  api.get('/leads', scope(read), endpoint(req => page(store.listLeads, req)));
  api.get('/leads/by-username/:username', scope(read), endpoint(req => store.lookup(req.params.username)));
  api.post('/leads', scope(leadWrite), endpoint(req => store.addLead(
    body(req, ['username']).username, req.museCredential.id,
  )));
  api.get('/tasks/next', scope(read), endpoint(() => ({ task: store.next() })));
  api.get('/tasks/sent', scope(read), endpoint(req => page(store.listContacted, req)));
  api.get('/tasks/:id', scope(read), endpoint(req => store.connectorTask(req.params.id, req.museCredential.id)));
  api.post('/tasks/:id/claim', scope(execute), endpoint(req => {
    body(req, []);
    return store.claim(req.params.id, req.museCredential.id);
  }));
  api.post('/tasks/:id/result', scope(execute), endpoint(req => store.report(
    req.params.id, body(req, ['status', 'evidence', 'external_id']), req.museCredential.id,
  )));
  api.post('/replies', scope(replyWrite), endpoint(req => store.syncReply(
    body(req, ['task_id', 'external_id', 'message', 'received_at']), req.museCredential.id,
  )));

  for (const router of [ui, api]) {
    router.use((_req, res) => res.status(404).json({ error: 'Operação não encontrada.' }));
    router.use((err, _req, res, _next) => {
      if (err instanceof ApiError) {
        if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
        return res.status(err.status).json({ error: err.message });
      }
      if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Corpo JSON acima do limite.' });
      if (err.status === 400) return res.status(400).json({ error: 'Requisição inválida.' });
      console.error('muse: operação interna falhou');
      return res.status(500).json({ error: 'Erro interno.' });
    });
  }
}
