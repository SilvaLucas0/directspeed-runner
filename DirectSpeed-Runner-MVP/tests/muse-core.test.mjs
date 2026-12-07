import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createMuseCredentials, createMuseStore } from '../src/muse-core.js';

const owner = 'owner-1';
const account = 'synthetic_sender';
const consent = 'Solicitação recebida em conversa de teste.';
const keyId = 'test-credential';
const millisecondsPerDay = 24 * 60 * 60 * 1000;

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let time = Date.parse('2026-12-07T12:00:00.000Z');
  let legacyState = { current_state: 'parado', queueProcessing: 0 };
  const history = new Map();
  const records = [];
  const now = () => time;
  function recordSent(id, username) {
    records.push([id, username]);
    history.set(`${id}/${username}`, true);
  }
  const store = createMuseStore(db, {
    owner, account, now, legacyWasSent: (id, username) => history.has(`${id}/${username}`),
    legacyState: () => legacyState, legacyRecordSent: recordSent,
  });
  return {
    db, store, now, advance: span => { time += span; }, recordSent,
    setLegacyState: state => { legacyState = state; }, records,
  };
}

function draft(store, username = 'muse_test_ficticio') {
  return store.draft(store.addLead(username).lead.id, 'Mensagem individual de teste', consent);
}

function approved(store, username) {
  return store.approve(draft(store, username).id);
}

test('cadastro normaliza o nome de usuário, deduplica leads e isola proprietários', t => {
  const { db, store } = fixture(t);
  const created = store.addLead('@MUSe_Test_Ficticio');
  assert.equal(created.lead.username, 'muse_test_ficticio');
  assert.equal(created.created, true);
  const repeated = store.addLead('muse_test_ficticio');
  assert.equal(repeated.lead.id, created.lead.id);
  assert.equal(repeated.created, false);
  assert.throws(() => store.addLead('https://example.test/ficticio'), { status: 400 });
  assert.throws(() => store.importLeads(['ok_ficticio', 'perfil inválido']), { status: 400 });
  assert.equal(store.listLeads().length, 1);
  assert.equal(store.importLeads(['muse_test_ficticio', 'muse_second_fixture']).created, 1);
  assert.equal(store.listLeads(1, 1).length, 1);
  const task = draft(store);

  const other = createMuseStore(db, { owner: 'owner-2', account: 'other_sender' });
  assert.throws(() => other.task(task.id), { status: 404 });
  assert.throws(() => other.lookup(created.lead.username), { status: 404 });
  assert.equal(other.listLeads().length, 0);
  assert.equal(other.addLead(created.lead.username).created, true);
});

test('requer solicitação ou consentimento, aprovação vigente e reserva única', t => {
  const { store, advance } = fixture(t);
  const leadId = store.addLead('consent_fixture').lead.id;
  for (const evidence of [undefined, '', 'x'.repeat(501)]) {
    assert.throws(() => store.draft(leadId, 'Mensagem para teste', evidence), { status: 400 });
  }
  const task = store.draft(leadId, 'Mensagem para teste', consent);
  assert.equal(task.consent_evidence, consent);
  assert.equal(store.next(), null);
  assert.throws(() => store.connectorTask(task.id, keyId), { status: 404 });
  assert.throws(() => store.claim(task.id, keyId), { status: 409 });
  store.approve(task.id);
  assert.equal(store.next().id, task.id);

  advance(millisecondsPerDay);
  assert.equal(store.next(), null);
  assert.equal(store.task(task.id).status, 'expired');
  assert.throws(() => store.claim(task.id, keyId), { status: 409 });

  const second = approved(store, 'approved_fixture');
  assert.equal(store.claim(second.id, keyId).status, 'in_progress');
  assert.throws(() => store.claim(second.id, keyId), { status: 409 });
  assert.throws(() => store.cancel(second.id), { status: 409 });
});

test('retém resultados incertos até conferência e registra envio confirmado uma única vez', t => {
  const { store, records } = fixture(t);
  const first = approved(store, 'first_fixture');
  const second = approved(store, 'second_fixture');
  assert.equal(store.hasLegacyConflict('FIRST_FIXTURE'), true);
  assert.equal(store.hasLegacyBlock(), false);
  store.claim(first.id, keyId);
  assert.equal(store.hasLegacyBlock(), true);
  assert.equal(store.report(first.id, { status: 'uncertain', evidence: 'Tempo excedido.' }, keyId).status, 'uncertain');
  assert.throws(() => store.claim(second.id, keyId), { status: 409 });
  assert.throws(() => store.reconcile(first.id, { status: 'uncertain', evidence: 'Ainda desconhecido.' }), { status: 400 });
  assert.equal(store.reconcile(first.id, { status: 'not_sent', evidence: 'Conversa sem envio após conferência.' }).status, 'not_sent');
  assert.equal(store.hasLegacyBlock(), false);
  assert.throws(() => store.claim(first.id, keyId), { status: 409 });

  store.claim(second.id, keyId);
  const result = { status: 'sent', evidence: 'Envio observado.', external_id: 'fake_external_send' };
  const confirmed = store.report(second.id, result, keyId);
  assert.equal(confirmed.status, 'sent');
  assert.equal(store.report(second.id, result, keyId).completed_at, confirmed.completed_at);
  assert.deepEqual(records, [[owner, 'second_fixture']]);
  assert.throws(() => store.report(second.id, { ...result, evidence: 'Dado diferente.' }, keyId), { status: 409 });
  assert.throws(() => draft(store, 'second_fixture'), { status: 409 });
});

test('usa o histórico legado e bloqueia em caso de execução ou envio legado em trânsito', t => {
  const { store, recordSent, setLegacyState } = fixture(t);
  const task = approved(store, 'legacy_fixture');
  recordSent(owner, 'legacy_fixture');
  assert.throws(() => store.claim(task.id, keyId), { status: 409 });
  store.cancel(task.id);

  const second = approved(store, 'legacy_processing_fixture');
  setLegacyState({ current_state: 'parado', queueProcessing: 1 });
  assert.throws(() => store.claim(second.id, keyId), { status: 409 });
  setLegacyState({ current_state: 'rodando', queueProcessing: 0 });
  assert.throws(() => store.claim(second.id, keyId), { status: 409 });
  setLegacyState({ current_state: 'parado', queueProcessing: 0 });
  assert.equal(store.claim(second.id, keyId).status, 'in_progress');
});

test('permite apenas cinco reservas no dia UTC, mesmo com resoluções sequenciais', t => {
  const { store, advance } = fixture(t);
  for (let index = 0; index < 5; index += 1) {
    const task = approved(store, `limit_fixture_${index}`);
    store.claim(task.id, keyId);
    store.report(task.id, { status: 'not_sent', evidence: 'Envio de teste cancelado.' }, keyId);
  }
  const task = approved(store, 'limit_fixture_extra');
  assert.throws(() => store.claim(task.id, keyId), { status: 429, retryAfter: 43_200 });
  advance(millisecondsPerDay / 2);
  assert.equal(store.claim(task.id, keyId).status, 'in_progress');
});

test('só sincroniza respostas após o envio confirmado e preserva uma cópia por evento', t => {
  const { store, advance, now } = fixture(t);
  const task = approved(store, 'reply_fixture');
  const body = { task_id: task.id, message: 'Resposta de teste', received_at: new Date(now()).toISOString(), external_id: 'reply_1' };
  assert.throws(() => store.syncReply(body), { status: 409 });
  store.claim(task.id, keyId);
  store.report(task.id, { status: 'sent', evidence: 'Envio observado.' }, keyId);
  advance(1000);
  body.received_at = new Date(now()).toISOString();
  const created = store.syncReply({ ...body, external_id: undefined });
  const repeated = store.syncReply(body);
  assert.equal(created.created, true);
  assert.equal(repeated.created, false);
  assert.equal(repeated.reply.id, created.reply.id);
  assert.equal(repeated.reply.external_id, 'reply_1');
  assert.throws(() => store.syncReply({ ...body, message: 'Mensagem conflitante' }), { status: 409 });
  assert.equal(store.listReplies().length, 1);
  assert.equal(store.summary().replies, 1);
});

test('chave revogável tem escopos explícitos e metadados livres de segredo', t => {
  const { db, now, advance } = fixture(t);
  const credentials = createMuseCredentials(db, { owner, account, now });
  assert.throws(() => credentials.issue(['invalid']), { status: 400 });
  const { key, credential } = credentials.issue(['read']);
  assert.deepEqual(credential.scopes, ['read']);
  assert.equal(credentials.authenticate(key).id, credential.id);
  advance(1000);
  credentials.recordUse(credential.id);
  const metadata = credentials.list()[0];
  assert.equal(metadata.last_used_at, new Date(now()).toISOString());
  assert.equal(JSON.stringify(metadata).includes(key), false);
  assert.doesNotMatch(JSON.stringify(metadata), /hash|digest/);
  const other = createMuseCredentials(db, { owner: 'owner-2', account: 'other_sender', now });
  assert.equal(other.authenticate(key), null);
  assert.equal(other.list().length, 0);
  credentials.revoke(credential.id);
  assert.equal(credentials.authenticate(key), null);
  assert.ok(credentials.list()[0].revoked_at);
});
