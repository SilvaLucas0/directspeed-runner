import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';

const exec = promisify(execFile);
const runnerDirectory = new URL('../', import.meta.url);
const owner = 'muse-test-owner';
const otherOwner = 'different-test-owner';
const account = 'synthetic_sender';
const appId = 'synthetic-base44-app';
const origin = 'https://runner-development.example.test';
const foreignOrigin = 'https://another-development.example.test';
const jwtSecret = 'development-only-runner-secret-do-not-reuse-a0123456789';
const base44Token = jwt.sign({
  sub: owner,
  app_user_auth_proof: 'synthetic-proof-redaction-marker',
}, 'development-only-base44-test-secret');

function signAs(user, options = {}) {
  return jwt.sign({ sub: user, email: `${user}@example.test` }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '5m',
    issuer: 'directspeed-runner',
    audience: appId,
    ...options,
  });
}

async function launchRunner(t, env) {
  const child = spawn(process.execPath, ['src/server.js'], { cwd: runnerDirectory, env });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });

  let logs = '';
  const baseUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Runner indisponível localmente.\n${logs}`)), 5000);
    function read(chunk) {
      logs += chunk.toString();
      const listening = logs.match(/ouvindo em :(\d+)/);
      if (listening) {
        clearTimeout(timeout);
        resolve(`http://127.0.0.1:${listening[1]}`);
      }
    }
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(logs)); });
  });

  async function request(path, options = {}) {
    const { method = 'GET', body, key, token, headers = {} } = options;
    const requestHeaders = new Headers(headers);
    if (key) requestHeaders.set('X-API-Key', key);
    if (token) requestHeaders.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) requestHeaders.set('Content-Type', 'application/json');
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const raw = await response.text();
    const data = raw && response.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(raw) : raw;
    return { status: response.status, headers: response.headers, data };
  }

  return { request, logs: () => logs };
}

async function withDevelopmentRunner(t, { enabled = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'directspeed-muse-tests-'));
  const mockBase44 = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === `/api/apps/${appId}/entities/User/me`
        && req.headers['x-app-id'] === appId && req.headers.authorization === `Bearer ${base44Token}`) {
      res.end(JSON.stringify({ id: owner, email: 'test-owner@example.test' }));
    } else {
      res.writeHead(401).end(JSON.stringify({ message: 'synthetic-external-error-marker' }));
    }
  });
  mockBase44.listen(0, '127.0.0.1');
  await once(mockBase44, 'listening');
  t.after(async () => {
    await new Promise(resolve => mockBase44.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    PORT: '0', DATA_DIR: dataDir, JWT_SECRET: jwtSecret, BASE44_APP_ID: appId,
    BASE44_SERVER_URL: `http://127.0.0.1:${mockBase44.address().port}`,
    ALLOWED_ORIGINS: origin, MUSE_OWNER_ID: enabled ? owner : '', MUSE_INSTAGRAM_ACCOUNT: enabled ? account : '',
  };
  const runner = await launchRunner(t, env);
  async function issueKey(scopes, filename) {
    const output = join(dataDir, filename);
    const result = await exec(process.execPath, ['src/muse-key.js', '--scopes', scopes.join(','), '--output', output], {
      cwd: runnerDirectory, env,
    });
    const key = (await readFile(output, 'utf8')).trim();
    assert.ok(key.length >= 32);
    assert.equal((result.stdout + result.stderr).includes(key), false);
    assert.equal((await stat(output)).mode & 0o777, 0o600);
    return key;
  }
  function sql(action) {
    const db = new Database(join(dataDir, 'directspeed.sqlite'));
    try { return action(db); } finally { db.close(); }
  }

  return { ...runner, issueKey, sql };
}

function expectStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
}

test('Runner permanece acessível quando o piloto Muse está desativado', { timeout: 12000 }, async t => {
  const { request } = await withDevelopmentRunner(t, { enabled: false });
  assert.equal(expectStatus(await request('/health'), 200).service, 'directspeed-runner');
  assert.equal(expectStatus(await request('/v1/health'), 200).connector_enabled, false);
  expectStatus(await request('/api/state', { token: signAs(owner) }), 200);
  expectStatus(await request('/v1/leads'), 503);
});

test('fluxo HTTP do Muse com SQLite, usuários e contatos de desenvolvimento', { timeout: 25000 }, async t => {
  const { request, issueKey, sql, logs } = await withDevelopmentRunner(t);
  const ui = '/api/muse';
  const connector = '/v1';
  const auth = { token: signAs(owner) };
  const consent = 'Perfil fictício solicitou a mensagem em conversa de teste.';
  let readKey;
  let lead;
  let task;
  let writeKey;
  let otherWriteKey;
  let winningKey;

  await t.test('consulta somente leitura, credenciais de escopo mínimo e CORS por origem exata', async () => {
    const health = await request('/v1/health');
    assert.equal(expectStatus(health, 200).connector_enabled, true);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    readKey = await issueKey(['read'], 'readonly.key');
    assert.deepEqual(expectStatus(await request('/v1/leads?limit=1', { key: readKey }), 200).items, []);
    assert.equal(expectStatus(await request('/v1/tasks/next', { key: readKey }), 200).task, null);
    expectStatus(await request('/v1/leads'), 401);
    expectStatus(await request('/v1/leads', { key: 'synthetic-invalid-key' }), 401);
    expectStatus(await request(`${ui}/status`, { key: readKey }), 401);
    expectStatus(await request('/v1/leads', { method: 'POST', key: readKey, body: { username: 'muse_test_fixture' } }), 403);

    const preflight = await request(`${ui}/status`, {
      method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Authorization' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    const denied = await request(`${ui}/status`, { ...auth, headers: { Origin: foreignOrigin } });
    expectStatus(denied, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    expectStatus(await request('/v1/leads', { key: readKey, headers: { Origin: origin } }), 403);
  });

  await t.test('sessões verificadas, isolamento do proprietário e troca Base44 sem dados sensíveis nos logs', async () => {
    const invalidAudience = signAs(owner, { audience: 'wrong-audience' });
    const invalidAlgorithm = signAs(owner, { algorithm: 'HS512' });
    const expired = signAs(owner, { expiresIn: '-1s' });
    const oldRunnerToken = jwt.sign({ sub: owner, email: 'old-token@example.test' }, jwtSecret, { expiresIn: '5m' });
    for (const token of [invalidAudience, invalidAlgorithm, expired, oldRunnerToken]) {
      expectStatus(await request(`${ui}/status`, { token }), 401);
    }
    expectStatus(await request(`${ui}/status`, { token: signAs(otherOwner) }), 403);
    expectStatus(await request('/api/state', { token: oldRunnerToken }), 200);
    const accepted = expectStatus(await request('/api/auth/exchange', { method: 'POST', token: base44Token }), 200);
    assert.equal(accepted.user.id, owner);
    expectStatus(await request(`${ui}/status`, { token: accepted.token }), 200);
    const rejection = await request('/api/auth/exchange', { method: 'POST', token: 'synthetic-invalid-base44-marker' });
    expectStatus(rejection, 401);
    assert.doesNotMatch(JSON.stringify(rejection.data), /synthetic-external-error-marker/);
    assert.equal(logs().includes(base44Token.slice(0, 12)), false);
    assert.doesNotMatch(logs(), /synthetic-proof-redaction-marker|synthetic-external-error-marker|synthetic-invalid-base44-marker/);
  });

  await t.test('cadastro fictício após leitura, validação de importação e deduplicação', async () => {
    writeKey = await issueKey(['read', 'leads:write', 'tasks:execute', 'replies:write'], 'write.key');
    otherWriteKey = await issueKey(['read', 'tasks:execute'], 'other-write.key');
    const created = expectStatus(await request(`${connector}/leads`, {
      method: 'POST', key: writeKey, body: { username: '@Muse_Test_Fixture' },
    }), 200);
    assert.equal(created.created, true);
    lead = created.lead;
    const repeated = expectStatus(await request(`${connector}/leads`, {
      method: 'POST', key: writeKey, body: { username: 'muse_test_fixture' },
    }), 200);
    assert.equal(repeated.lead.id, lead.id);
    assert.equal(repeated.created, false);
    assert.equal(expectStatus(await request(`${connector}/leads/by-username/MUSE_TEST_FIXTURE`, { key: readKey }), 200).id, lead.id);

    expectStatus(await request(`${ui}/leads/import`, {
      ...auth, method: 'POST', body: { usernames: ['muse_rollback_fixture', 'https://example.test/contact'] },
    }), 400);
    expectStatus(await request(`${connector}/leads`, {
      method: 'POST', key: writeKey, body: { username: 'x'.repeat(20_000) },
    }), 413);
    const imported = expectStatus(await request(`${ui}/leads/import`, {
      ...auth, method: 'POST', body: { usernames: ['muse_test_fixture', 'muse_second_fixture'] },
    }), 200);
    assert.equal(imported.created, 1);
    assert.equal(imported.existing, 1);
    assert.equal(expectStatus(await request(`${ui}/status`, auth), 200).counts.leads, 2);
    expectStatus(await request(`${ui}/tasks`, { ...auth, method: 'POST', body: { lead_id: lead.id, message: 'Sem evidência' } }), 400);
    task = expectStatus(await request(`${ui}/tasks`, {
      ...auth, method: 'POST', body: { lead_id: lead.id, message: 'Mensagem fictícia', consent_evidence: consent },
    }), 200);
    assert.equal(task.status, 'draft');
    assert.equal(expectStatus(await request(`${connector}/tasks/next`, { key: readKey }), 200).task, null);
    expectStatus(await request(`${connector}/tasks/${task.id}`, { key: readKey }), 404);
    expectStatus(await request(`${ui}/tasks/${task.id}/approve`, { method: 'POST', key: writeKey, body: {} }), 401);
  });

  await t.test('reserva concorrente única, bloqueio da fila legada e resultado idempotente', async () => {
    const approved = expectStatus(await request(`${ui}/tasks/${task.id}/approve`, { ...auth, method: 'POST', body: {} }), 200);
    assert.equal(approved.status, 'approved');
    assert.equal(expectStatus(await request(`${connector}/tasks/next`, { key: readKey }), 200).task.id, task.id);
    const keys = [writeKey, otherWriteKey];
    const attempts = await Promise.all(keys.map(key => request(`${connector}/tasks/${task.id}/claim`, { method: 'POST', key, body: {} })));
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
    assert.equal(attempts.find(response => response.status === 200).data.status, 'in_progress');
    winningKey = keys[attempts.findIndex(response => response.status === 200)];
    const losingKey = keys[attempts.findIndex(response => response.status === 409)];

    for (const action of ['start', 'resume']) {
      expectStatus(await request(`/api/control/${action}`, { ...auth, method: 'POST', body: {} }), 409);
    }
    const body = { status: 'sent', evidence: 'Envio fictício verificado em homologação local.', external_id: 'local-fake-send' };
    expectStatus(await request(`${connector}/tasks/${task.id}/result`, { method: 'POST', key: losingKey, body }), 404);
    const result = expectStatus(await request(`${connector}/tasks/${task.id}/result`, { method: 'POST', key: winningKey, body }), 200);
    assert.equal(result.status, 'sent');
    const repeated = expectStatus(await request(`${connector}/tasks/${task.id}/result`, { method: 'POST', key: winningKey, body }), 200);
    assert.equal(repeated.completed_at, result.completed_at);
    expectStatus(await request(`${connector}/tasks/${task.id}/claim`, { method: 'POST', key: winningKey, body: {} }), 409);

    const history = sql(db => db.prepare('SELECT username FROM sent_history WHERE user_id=?').all(owner));
    assert.deepEqual(history, [{ username: lead.username }]);
    assert.equal(expectStatus(await request(`${connector}/tasks/sent`, { key: readKey }), 200).items[0].id, task.id);
  });

  await t.test('sincronização conserva a resposta original e chave revogada para de autenticar', async () => {
    const body = {
      task_id: task.id, message: 'Resposta fictícia recebida', external_id: 'local-fake-reply',
      received_at: new Date().toISOString(),
    };
    const incoming = expectStatus(await request(`${connector}/replies`, { key: writeKey, method: 'POST', body }), 200);
    assert.equal(incoming.created, true);
    const duplicate = expectStatus(await request(`${connector}/replies`, { key: writeKey, method: 'POST', body }), 200);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.reply.id, incoming.reply.id);
    expectStatus(await request(`${connector}/replies`, {
      key: writeKey, method: 'POST', body: { ...body, message: 'Texto diferente para o mesmo identificador' },
    }), 409);
    assert.equal(expectStatus(await request(`${ui}/replies`, auth), 200).items.length, 1);
    const detail = expectStatus(await request(`${ui}/leads/${lead.id}`, auth), 200);
    assert.equal(detail.lead.id, lead.id);
    assert.equal(detail.task.status, 'sent');
    assert.equal(detail.replies[0].id, incoming.reply.id);
    assert.equal(expectStatus(await request(`${ui}/status`, auth), 200).counts.replies, 1);
    expectStatus(await request(`${ui}/replies`, { token: signAs(otherOwner) }), 403);
    const audit = expectStatus(await request(`${ui}/audit`, auth), 200).items;
    for (const action of ['lead.created', 'task.claimed', 'task.reported', 'reply.synced']) {
      assert.ok(audit.some(entry => entry.action === action && entry.actor_type === 'connector' && entry.actor_id), action);
    }
    assert.equal(audit.filter(entry => entry.action === 'task.reported').length, 1);
    assert.equal(JSON.stringify(audit).includes(readKey), false);

    const credentials = expectStatus(await request(`${ui}/credentials`, auth), 200).items;
    const readCredential = credentials.find(item => item.scopes.length === 1 && item.scopes.includes('read'));
    assert.ok(readCredential.id);
    assert.ok(readCredential.last_used_at);
    assert.equal(JSON.stringify(credentials).includes(readKey), false);
    assert.doesNotMatch(JSON.stringify(credentials), /hash|digest/);
    expectStatus(await request(`${ui}/credentials/${readCredential.id}/revoke`, { ...auth, method: 'POST', body: {} }), 200);
    expectStatus(await request(`${connector}/leads`, { key: readKey }), 401);
    assert.equal(logs().includes(readKey), false);
    assert.equal(logs().includes(writeKey), false);
  });
});
