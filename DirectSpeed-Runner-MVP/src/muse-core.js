import { createHash, randomBytes, randomUUID } from 'node:crypto';

const APPROVAL_MS = 24 * 60 * 60 * 1000;
const UTC_DAY_CLAIM_LIMIT = 5;
const LEGACY_ACTIVE = new Set(['rodando', 'aguardando', 'pausado', 'pausa_ciclo', 'limite_hora']);
const CONNECTOR_TASK_STATES = new Set(['approved', 'in_progress', 'uncertain', 'sent', 'not_sent']);
export const MUSE_SCOPES = Object.freeze(['read', 'leads:write', 'tasks:execute', 'replies:write']);

export class ApiError extends Error {
  constructor(status, message, code, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function reject(status, message, code, retryAfter) {
  throw new ApiError(status, message, code, retryAfter);
}

export function normalizeUsername(value) {
  const username = typeof value === 'string' ? value.trim().replace(/^@/, '').toLowerCase() : '';
  if (!/^[a-z0-9._]{1,30}$/.test(username)) {
    reject(400, 'Informe um username válido do Instagram.', 'invalid_username');
  }
  return username;
}

function textValue(value, max, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    reject(400, `Informe ${field} com até ${max} caracteres.`, 'invalid_payload');
  }
  return value.trim();
}

function externalId(value) {
  return value == null ? null : textValue(value, 300, 'o ID externo');
}

function pagination(limit = 50, offset = 0) {
  function integer(value, min, max) {
    return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))
      && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= max;
  }
  if (!integer(limit, 1, 100) || !integer(offset, 0, Number.MAX_SAFE_INTEGER)) {
    reject(400, 'Use limit entre 1 e 100 e offset inteiro a partir de zero.', 'invalid_pagination');
  }
  return [Number(limit), Number(offset)];
}

function iso(value) {
  return new Date(value).toISOString();
}

function timestamp(value) {
  const format = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  if (typeof value !== 'string' || !format.test(value)) {
    reject(400, 'Use received_at no formato RFC 3339 com fuso horário.', 'invalid_timestamp');
  }
  const valueMs = Date.parse(value);
  const dayMs = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(valueMs) || !Number.isFinite(dayMs) || iso(dayMs).slice(0, 10) !== value.slice(0, 10)) {
    reject(400, 'O horário recebido é inválido.', 'invalid_timestamp');
  }
  return valueMs;
}

function transaction(db, operation) {
  if (typeof db.transaction === 'function') return db.transaction(operation).immediate();
  // The in-memory SQLite test driver exposes SQL transactions directly.
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function initSchema(db) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS muse_leads (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, username TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(owner, username)
      );
      CREATE TABLE IF NOT EXISTS muse_tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, lead_id TEXT NOT NULL, account TEXT NOT NULL,
        message TEXT NOT NULL, consent_evidence TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL,
        approved_at TEXT, expires_at TEXT, claimed_at TEXT, completed_at TEXT, evidence TEXT,
        external_id TEXT, claimed_by TEXT, connector_result_hash TEXT, UNIQUE(owner, lead_id),
        FOREIGN KEY (lead_id) REFERENCES muse_leads(id)
      );
      CREATE INDEX IF NOT EXISTS idx_muse_tasks_queue
        ON muse_tasks(owner, account, status, approved_at, id);
      CREATE INDEX IF NOT EXISTS idx_muse_tasks_claimed ON muse_tasks(owner, claimed_at);
      CREATE TABLE IF NOT EXISTS muse_replies (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, task_id TEXT NOT NULL, account TEXT NOT NULL,
        external_id TEXT, message TEXT NOT NULL, fingerprint TEXT NOT NULL,
        received_at TEXT NOT NULL, synced_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES muse_tasks(id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_muse_replies_external
        ON muse_replies(owner, account, external_id) WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_muse_replies_fingerprint
        ON muse_replies(owner, task_id, fingerprint);
      CREATE INDEX IF NOT EXISTS idx_muse_replies_received ON muse_replies(owner, received_at DESC);
      CREATE TABLE IF NOT EXISTS muse_credentials (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, account TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_muse_credentials_owner ON muse_credentials(owner, account);
      CREATE TABLE IF NOT EXISTS muse_audit (
        id INTEGER PRIMARY KEY, owner TEXT NOT NULL, action TEXT NOT NULL,
        actor_type TEXT NOT NULL, actor_id TEXT, resource_id TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_muse_audit_owner ON muse_audit(owner, id DESC);
    `);
    const columns = db.prepare('PRAGMA table_info(muse_tasks)').all().map(({ name }) => name);
    // A database copied from the pilot may hold tasks without consent or a connector identity.
    for (const column of ['consent_evidence', 'claimed_by', 'connector_result_hash']) {
      if (!columns.includes(column)) db.exec(`ALTER TABLE muse_tasks ADD COLUMN ${column} TEXT`);
    }
  });
}

function writeAudit(db, owner, action, resourceId, time, actorType = 'user', actorId = owner) {
  db.prepare(`
    INSERT INTO muse_audit(owner, action, actor_type, actor_id, resource_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(owner, action, actorType, actorId, resourceId, time);
}

const LEAD_FIELDS = 'id, username, created_at';
const TASK_QUERY = `
  SELECT t.id, t.lead_id, l.username, t.account, t.message, t.consent_evidence, t.status,
    t.created_at, t.approved_at, t.expires_at, t.claimed_at, t.completed_at, t.evidence, t.external_id
  FROM muse_tasks t JOIN muse_leads l ON l.id = t.lead_id AND l.owner = t.owner
`;
const REPLY_QUERY = `
  SELECT r.id, r.task_id, t.lead_id, l.username, r.account, r.external_id, r.message, r.received_at, r.synced_at
  FROM muse_replies r JOIN muse_tasks t ON t.id = r.task_id AND t.owner = r.owner
  JOIN muse_leads l ON l.id = t.lead_id AND l.owner = t.owner
`;

export function createMuseStore(db, {
  owner,
  account,
  legacyWasSent = () => false,
  legacyState = () => ({}),
  legacyRecordSent = () => {},
  legacyContactUncertain = () => false,
  now = Date.now,
}) {
  if (typeof owner !== 'string' || !owner.trim() || owner !== owner.trim()) {
    throw new TypeError('O ID do proprietário Muse é obrigatório.');
  }
  account = normalizeUsername(account);
  initSchema(db);

  const audit = (action, id, time, actorType, actorId) =>
    writeAudit(db, owner, action, id, time, actorType, actorId);

  function lead(id) {
    id = textValue(id, 100, 'a identificação do lead');
    const row = db.prepare(`SELECT ${LEAD_FIELDS} FROM muse_leads WHERE owner = ? AND id = ?`).get(owner, id);
    if (!row) reject(404, 'Lead não encontrado.', 'lead_not_found');
    return row;
  }

  function findLead(username) {
    return db.prepare(`SELECT ${LEAD_FIELDS} FROM muse_leads WHERE owner = ? AND username = ?`)
      .get(owner, username);
  }

  function findTask(id) {
    if (textValue(id, 100, 'a identificação da tarefa') !== id) {
      reject(400, 'A identificação da tarefa é inválida.', 'invalid_payload');
    }
    const row = db.prepare(`${TASK_QUERY} WHERE t.owner = ? AND t.id = ?`).get(owner, id);
    if (!row) reject(404, 'Tarefa não encontrada.', 'task_not_found');
    return row;
  }

  function reply(id) {
    return db.prepare(`${REPLY_QUERY} WHERE r.owner = ? AND r.id = ?`).get(owner, id);
  }

  function expire(at) {
    const rows = db.prepare(`
      UPDATE muse_tasks SET status = 'expired'
      WHERE owner = ? AND status = 'approved' AND expires_at <= ?
      RETURNING id
    `).all(owner, at);
    for (const { id } of rows) audit('task.expired', id, at, 'system', null);
  }

  function refreshExpired(at) {
    const due = db.prepare(`
      SELECT 1 FROM muse_tasks WHERE owner = ? AND status = 'approved' AND expires_at <= ? LIMIT 1
    `).get(owner, at);
    if (due) transaction(db, () => expire(at));
  }

  function legacyActive() {
    const state = legacyState(owner);
    return LEGACY_ACTIVE.has(state?.current_state) || Number(state?.queueProcessing ?? 0) > 0;
  }

  function assertNotContacted(username) {
    if (legacyWasSent(owner, username)) {
      reject(409, 'O contato já consta no histórico do Runner.', 'contact_already_sent');
    }
    if (legacyContactUncertain(owner, username)) {
      reject(409, 'O contato tem envio pendente de verificação no Runner.', 'legacy_contact_uncertain');
    }
  }

  function insertLead(username, at, actorType, actorId) {
    const id = randomUUID();
    const { changes } = db.prepare(`
      INSERT INTO muse_leads(id, owner, username, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner, username) DO NOTHING
    `).run(id, owner, username, at);
    if (changes) audit('lead.created', id, at, actorType, actorId);
    return { lead: findLead(username), created: Boolean(changes) };
  }

  function addLead(username, credentialId) {
    username = normalizeUsername(username);
    return transaction(db, () => insertLead(username, iso(now()), credentialId ? 'connector' : 'user', credentialId));
  }

  function importLeads(usernames) {
    if (!Array.isArray(usernames) || !usernames.length || usernames.length > 100) {
      reject(400, 'Envie de 1 a 100 usernames por importação.', 'invalid_import');
    }
    const unique = [...new Set(usernames.map(normalizeUsername))];
    return transaction(db, () => {
      const at = iso(now());
      const items = unique.map((username) => insertLead(username, at));
      const created = items.filter((item) => item.created).length;
      return { items, created, existing: unique.length - created };
    });
  }

  function lookup(username) {
    const row = findLead(normalizeUsername(username));
    if (!row) reject(404, 'Lead não encontrado.', 'lead_not_found');
    return row;
  }

  function listLeads(limit, offset) {
    return db.prepare(`
      SELECT ${LEAD_FIELDS} FROM muse_leads WHERE owner = ?
      ORDER BY created_at DESC, id LIMIT ? OFFSET ?
    `).all(owner, ...pagination(limit, offset));
  }

  function leadDetail(id, { limit, offset } = {}) {
    const contact = lead(id);
    const bounds = pagination(limit, offset);
    refreshExpired(iso(now()));
    const task = db.prepare(`${TASK_QUERY} WHERE t.owner = ? AND t.lead_id = ?`).get(owner, contact.id);
    const replies = task ? db.prepare(`
      ${REPLY_QUERY} WHERE r.owner = ? AND r.task_id = ? ORDER BY r.received_at DESC, r.id LIMIT ? OFFSET ?
    `).all(owner, task.id, ...bounds) : [];
    const contacted = Boolean(legacyWasSent(owner, contact.username) || legacyContactUncertain(owner, contact.username)
      || ['in_progress', 'uncertain', 'sent'].includes(task?.status));
    return { lead: contact, task: task ?? null, replies, contacted };
  }

  function draft(leadId, message, consentEvidence) {
    message = textValue(message, 1500, 'a mensagem');
    consentEvidence = textValue(consentEvidence, 500, 'o registro de autorização do contato');
    return transaction(db, () => {
      const contact = lead(leadId);
      const existing = db.prepare(`${TASK_QUERY} WHERE t.owner = ? AND t.lead_id = ?`).get(owner, contact.id);
      if (existing) {
        if (existing.status === 'draft' && existing.account === account
          && existing.message === message && existing.consent_evidence === consentEvidence) return existing;
        reject(409, 'Este lead já tem uma abordagem.', 'task_already_exists');
      }
      assertNotContacted(contact.username);
      const id = randomUUID();
      const at = iso(now());
      db.prepare(`
        INSERT INTO muse_tasks (id, owner, lead_id, account, message, consent_evidence, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', ?)
      `).run(id, owner, contact.id, account, message, consentEvidence, at);
      audit('task.drafted', id, at);
      return findTask(id);
    });
  }

  function assertCurrentAccount(task) {
    if (task.account !== account) {
      reject(409, 'A conta de envio da tarefa difere da conta configurada.', 'sender_changed');
    }
  }

  function assertConsent(task) {
    if (!task.consent_evidence?.trim()) {
      reject(409, 'A tarefa precisa de um registro de autorização do contato.', 'contact_consent_missing');
    }
  }

  function approve(id) {
    refreshExpired(iso(now()));
    return transaction(db, () => {
      const task = findTask(id);
      const atMs = now();
      const at = iso(atMs);
      assertCurrentAccount(task);
      assertConsent(task);
      if (task.status === 'approved' && task.expires_at > at) return task;
      if (task.status !== 'draft') {
        reject(409, 'Somente um rascunho pode ser aprovado.', 'invalid_task_status');
      }
      assertNotContacted(task.username);
      db.prepare(`
        UPDATE muse_tasks SET status = 'approved', approved_at = ?, expires_at = ? WHERE owner = ? AND id = ?
      `).run(at, iso(atMs + APPROVAL_MS), owner, id);
      audit('task.approved', id, at);
      return findTask(id);
    });
  }

  function cancel(id) {
    refreshExpired(iso(now()));
    return transaction(db, () => {
      const task = findTask(id);
      if (task.status === 'cancelled') return task;
      const at = iso(now());
      if (!['draft', 'approved'].includes(task.status) || (task.status === 'approved' && task.expires_at <= at)) {
        reject(409, 'A tarefa não pode ser cancelada neste estado.', 'invalid_task_status');
      }
      db.prepare(`UPDATE muse_tasks SET status = 'cancelled', completed_at = ? WHERE owner = ? AND id = ?`)
        .run(at, owner, id);
      audit('task.cancelled', id, at);
      return findTask(id);
    });
  }

  function task(id) {
    refreshExpired(iso(now()));
    return findTask(id);
  }

  function listTasks(limit, offset) {
    refreshExpired(iso(now()));
    return db.prepare(`
      ${TASK_QUERY} WHERE t.owner = ? ORDER BY t.created_at DESC, t.id LIMIT ? OFFSET ?
    `).all(owner, ...pagination(limit, offset));
  }

  function hasLegacyBlock() {
    return Boolean(db.prepare(`
      SELECT 1 FROM muse_tasks WHERE owner = ? AND status IN ('in_progress', 'uncertain') LIMIT 1
    `).get(owner));
  }

  function hasLegacyConflict(username) {
    return Boolean(db.prepare(`
      SELECT 1 FROM muse_tasks t JOIN muse_leads l ON l.id = t.lead_id AND l.owner = t.owner
      WHERE t.owner = ? AND l.username = ?
        AND (t.status IN ('in_progress', 'uncertain', 'sent')
          OR (t.status = 'approved' AND t.expires_at > ? AND trim(t.consent_evidence) <> ''))
    `).get(owner, normalizeUsername(username), iso(now())));
  }

  function remainingClaimTime(atMs) {
    const today = new Date(atMs);
    today.setUTCHours(0, 0, 0, 0);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM muse_tasks WHERE owner = ? AND claimed_at >= ?')
      .get(owner, today.toISOString());
    return count < UTC_DAY_CLAIM_LIMIT ? 0 : Math.ceil((today.getTime() + APPROVAL_MS - atMs) / 1000);
  }

  function next() {
    const atMs = now();
    const at = iso(atMs);
    refreshExpired(at);
    if (hasLegacyBlock() || legacyActive() || remainingClaimTime(atMs)) return null;
    const candidates = db.prepare(`
      ${TASK_QUERY} WHERE t.owner = ? AND t.account = ? AND t.status = 'approved'
        AND t.expires_at > ? AND trim(t.consent_evidence) <> '' ORDER BY t.approved_at, t.id
    `).iterate(owner, account, at);
    for (const candidate of candidates) {
      if (!legacyWasSent(owner, candidate.username) && !legacyContactUncertain(owner, candidate.username)) {
        return candidate;
      }
    }
    return null;
  }

  function connectorTask(id, credentialId) {
    const mayRead = (row) => row.account === account
      && Boolean(row.consent_evidence?.trim()) && CONNECTOR_TASK_STATES.has(row.status);
    const row = task(id);
    const { claimed_by: claimedBy } = db.prepare('SELECT claimed_by FROM muse_tasks WHERE owner = ? AND id = ?')
      .get(owner, id);
    if (!mayRead(row) || (claimedBy && claimedBy !== credentialId)) {
      reject(404, 'Tarefa não encontrada.', 'task_not_found');
    }
    return row;
  }

  function claim(id, credentialId) {
    credentialId = textValue(credentialId, 100, 'a identificação da credencial');
    refreshExpired(iso(now()));
    return transaction(db, () => {
      const atMs = now();
      const at = iso(atMs);
      const row = findTask(id);
      assertCurrentAccount(row);
      assertConsent(row);
      if (row.status !== 'approved' || !row.expires_at || row.expires_at <= at) {
        reject(409, 'Aprovação ausente, vencida ou já utilizada.', 'approval_unavailable');
      }
      assertNotContacted(row.username);
      if (hasLegacyBlock()) {
        reject(409, 'Resolva o envio anterior antes de continuar.', 'previous_task_unresolved');
      }
      if (legacyActive()) {
        reject(409, 'Encerre a operação da fila legada antes de reservar esta tarefa.', 'legacy_queue_active');
      }
      const retryAfter = remainingClaimTime(atMs);
      if (retryAfter) {
        reject(429, 'Limite diário de reservas atingido.', 'daily_claim_limit', retryAfter);
      }
      db.prepare(`
        UPDATE muse_tasks SET status = 'in_progress', claimed_at = ?, claimed_by = ? WHERE owner = ? AND id = ?
      `).run(at, credentialId, owner, id);
      audit('task.claimed', id, at, 'connector', credentialId);
      return findTask(id);
    });
  }

  function resultBody(body, allowedStatuses) {
    const status = body?.status;
    if (!allowedStatuses.includes(status)) reject(400, 'Resultado inválido.', 'invalid_result');
    return { status, evidence: textValue(body?.evidence, 1000, 'o registro do resultado'), external: externalId(body?.external_id) };
  }

  function finishTask(row, result, at, actor, credentialId, connectorHash = null) {
    db.prepare(`
      UPDATE muse_tasks SET status = ?, evidence = ?, external_id = ?, completed_at = ?,
        connector_result_hash = COALESCE(?, connector_result_hash) WHERE owner = ? AND id = ?
    `).run(result.status, result.evidence, result.external, at, connectorHash, owner, row.id);
    if (result.status === 'sent' && !legacyWasSent(owner, row.username)) {
      legacyRecordSent(owner, row.username);
    }
    audit(actor === 'connector' ? 'task.reported' : 'task.reconciled', row.id, at, actor, credentialId);
    return findTask(row.id);
  }

  function report(id, body, credentialId) {
    credentialId = textValue(credentialId, 100, 'a identificação da credencial');
    const result = resultBody(body, ['sent', 'not_sent', 'uncertain']);
    const hash = digest(JSON.stringify(result));
    return transaction(db, () => {
      const row = findTask(id);
      assertCurrentAccount(row);
      const reservation = db.prepare(`
        SELECT claimed_by, connector_result_hash FROM muse_tasks WHERE owner = ? AND id = ?
      `).get(owner, id);
      if (reservation.claimed_by !== credentialId) {
        reject(404, 'Tarefa não encontrada.', 'task_not_found');
      }
      if (reservation.connector_result_hash === hash) return row;
      if (row.status !== 'in_progress') {
        reject(409, 'A tarefa não tem um envio em execução.', 'invalid_task_status');
      }
      return finishTask(row, result, iso(now()), 'connector', credentialId, hash);
    });
  }

  function reconcile(id, body) {
    const result = resultBody(body, ['sent', 'not_sent']);
    return transaction(db, () => {
      const row = findTask(id);
      if (row.status === result.status && row.evidence === result.evidence && row.external_id === result.external) {
        return row;
      }
      if (!['in_progress', 'uncertain'].includes(row.status)) {
        reject(409, 'A tarefa não tem resultado pendente de revisão.', 'invalid_task_status');
      }
      return finishTask(row, result, iso(now()), 'user');
    });
  }

  function listContacted(limit, offset) {
    return db.prepare(`
      SELECT t.id, l.username, t.account, t.completed_at, t.external_id
      FROM muse_tasks t JOIN muse_leads l ON l.id = t.lead_id AND l.owner = t.owner
      WHERE t.owner = ? AND t.account = ? AND t.status = 'sent' AND trim(t.consent_evidence) <> ''
      ORDER BY t.completed_at DESC, t.id LIMIT ? OFFSET ?
    `).all(owner, account, ...pagination(limit, offset));
  }

  function syncReply(body, credentialId) {
    const taskId = textValue(body?.task_id, 100, 'a tarefa associada');
    const incomingId = externalId(body?.external_id);
    const message = textValue(body?.message, 3000, 'a resposta');
    const incomingMs = timestamp(body?.received_at);
    const receivedAt = iso(incomingMs);
    const fingerprint = digest(JSON.stringify([receivedAt, message]));
    return transaction(db, () => {
      const at = now();
      const row = findTask(taskId);
      assertCurrentAccount(row);
      assertConsent(row);
      if (row.status !== 'sent' || !row.claimed_at) {
        reject(409, 'Sincronize respostas apenas de tarefas com envio registrado.', 'task_not_sent');
      }
      if (incomingMs > at + 5 * 60_000 || incomingMs < Date.parse(row.claimed_at) - 5 * 60_000) {
        reject(400, 'O horário da resposta não corresponde ao período do envio.', 'invalid_timestamp');
      }
      const byExternalId = incomingId && db.prepare(`
        SELECT id, task_id, fingerprint FROM muse_replies WHERE owner = ? AND account = ? AND external_id = ?
      `).get(owner, account, incomingId);
      if (byExternalId) {
        if (byExternalId.task_id !== taskId || byExternalId.fingerprint !== fingerprint) {
          reject(409, 'O ID externo já está associado a outra resposta.', 'reply_conflict');
        }
        return { reply: reply(byExternalId.id), created: false };
      }
      const matching = db.prepare(`
        SELECT id FROM muse_replies WHERE owner = ? AND task_id = ? AND fingerprint = ?
          AND (? IS NULL OR external_id IS NULL) ORDER BY synced_at, id LIMIT 1
      `).get(owner, taskId, fingerprint, incomingId);
      if (matching) {
        if (incomingId) {
          db.prepare('UPDATE muse_replies SET external_id = ? WHERE owner = ? AND id = ?')
            .run(incomingId, owner, matching.id);
          audit('reply.linked', matching.id, iso(at), 'connector', credentialId ?? null);
        }
        return { reply: reply(matching.id), created: false };
      }
      const id = randomUUID();
      const syncedAt = iso(at);
      db.prepare(`
        INSERT INTO muse_replies(id, owner, task_id, account, external_id, message, fingerprint, received_at, synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, owner, taskId, account, incomingId, message, fingerprint, receivedAt, syncedAt);
      audit('reply.synced', id, syncedAt, 'connector', credentialId ?? null);
      return { reply: reply(id), created: true };
    });
  }

  function listReplies(limit, offset) {
    return db.prepare(`
      ${REPLY_QUERY} WHERE r.owner = ? ORDER BY r.received_at DESC, r.id LIMIT ? OFFSET ?
    `).all(owner, ...pagination(limit, offset));
  }

  function summary() {
    refreshExpired(iso(now()));
    return db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM muse_leads WHERE owner = ?) AS leads,
        COUNT(*) FILTER (WHERE status IN ('draft', 'approved', 'in_progress', 'uncertain')) AS pending,
        COUNT(*) FILTER (WHERE status = 'draft') AS awaiting_approval,
        COUNT(*) FILTER (WHERE status = 'approved') AS approved,
        COUNT(*) FILTER (WHERE status = 'in_progress') AS in_progress,
        COUNT(*) FILTER (WHERE status = 'uncertain') AS uncertain,
        COUNT(*) FILTER (WHERE status = 'sent') AS sent,
        (SELECT COUNT(*) FROM muse_replies WHERE owner = ?) AS replies
      FROM muse_tasks WHERE owner = ?
    `).get(owner, owner, owner);
  }

  function listAudit(limit, offset) {
    return db.prepare(`
      SELECT id, action, actor_type, actor_id, resource_id, created_at
      FROM muse_audit WHERE owner = ? ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(owner, ...pagination(limit, offset));
  }

  return {
    addLead, importLeads, lookup, listLeads, leadDetail, draft, approve, cancel, listTasks, next, claim,
    report, reconcile, task, connectorTask, syncReply, listReplies, listContacted, summary, listAudit,
    hasLegacyConflict, hasLegacyBlock,
  };
}

const CREDENTIAL_FIELDS = 'id, scopes, created_at, last_used_at, revoked_at';

function credentialDto(row) {
  return row ? { ...row, scopes: JSON.parse(row.scopes) } : null;
}

export function createMuseCredentials(db, { owner, account, now = Date.now }) {
  if (typeof owner !== 'string' || !owner.trim() || owner !== owner.trim()) {
    throw new TypeError('O ID do proprietário Muse é obrigatório.');
  }
  account = normalizeUsername(account);
  initSchema(db);

  function find(id) {
    const row = db.prepare(`
      SELECT ${CREDENTIAL_FIELDS} FROM muse_credentials WHERE owner = ? AND account = ? AND id = ?
    `).get(owner, account, id);
    if (!row) reject(404, 'Credencial não encontrada.', 'credential_not_found');
    return credentialDto(row);
  }

  function issue(scopes) {
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MUSE_SCOPES.length
      || new Set(scopes).size !== scopes.length || scopes.some((scope) => !MUSE_SCOPES.includes(scope))) {
      reject(400, 'Informe permissões válidas e sem repetições.', 'invalid_scopes');
    }
    const key = `dsm_${randomBytes(32).toString('base64url')}`;
    return transaction(db, () => {
      const id = randomUUID();
      const at = iso(now());
      db.prepare(`
        INSERT INTO muse_credentials(id, owner, account, key_hash, scopes, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, owner, account, digest(key), JSON.stringify(scopes), at);
      writeAudit(db, owner, 'credential.issued', id, at, 'operator', null);
      return { credential: find(id), key };
    });
  }

  function authenticate(key) {
    if (typeof key !== 'string' || !/^dsm_[A-Za-z0-9_-]{43}$/.test(key)) return null;
    return credentialDto(db.prepare(`
      SELECT ${CREDENTIAL_FIELDS} FROM muse_credentials
      WHERE owner = ? AND account = ? AND key_hash = ? AND revoked_at IS NULL
    `).get(owner, account, digest(key)));
  }

  function revoke(id) {
    return transaction(db, () => {
      const row = find(id);
      if (row.revoked_at) return row;
      const at = iso(now());
      db.prepare(`
        UPDATE muse_credentials SET revoked_at = ? WHERE owner = ? AND account = ? AND id = ?
      `).run(at, owner, account, id);
      writeAudit(db, owner, 'credential.revoked', id, at);
      return find(id);
    });
  }

  function list(limit, offset) {
    return db.prepare(`
      SELECT ${CREDENTIAL_FIELDS} FROM muse_credentials WHERE owner = ? AND account = ?
      ORDER BY revoked_at IS NOT NULL, created_at DESC, id LIMIT ? OFFSET ?
    `).all(owner, account, ...pagination(limit, offset)).map(credentialDto);
  }

  function recordUse(id) {
    const time = now();
    db.prepare(`
      UPDATE muse_credentials SET last_used_at = ?
      WHERE owner = ? AND account = ? AND id = ? AND revoked_at IS NULL
        AND (last_used_at IS NULL OR last_used_at <= ?)
    `).run(iso(time), owner, account, id, iso(time - 30_000));
  }

  function status() {
    return db.prepare(`
      SELECT COUNT(*) AS active_credentials, MAX(last_used_at) AS last_used_at
      FROM muse_credentials WHERE owner = ? AND account = ? AND revoked_at IS NULL
    `).get(owner, account);
  }

  return { issue, authenticate, revoke, list, recordUse, status };
}
