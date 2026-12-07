import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMuseStore } from '../src/muse-core.js';

test('fila legada consulta Muse e histórico compartilhado antes de tentar um envio', { timeout: 5000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'directspeed-muse-legacy-'));
  process.env.DATA_DIR = dataDir;
  const {
    runnerDb, ensureUser, saveCampaign, addLeads, listLeads, recordSent, wasSent, dailyCount, legacyContactUncertain,
  } = await import('../src/store.js');
  const { configureMuseLegacyGuard, legacyStateForMuse, startRunner, getInstagram, stopRunner } = await import('../src/runner.js');
  t.after(async () => {
    runnerDb.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const owner = 'cross-queue-test-owner';
  const account = 'local_synthetic_sender';
  const store = createMuseStore(runnerDb, {
    owner, account, legacyState: legacyStateForMuse, legacyWasSent: wasSent,
    legacyContactUncertain, legacyRecordSent: recordSent,
  });
  const guard = { owner, hasLegacyBlock: store.hasLegacyBlock, hasLegacyConflict: store.hasLegacyConflict };
  const broadcast = () => {};
  ensureUser({ id: owner });
  configureMuseLegacyGuard(guard);
  saveCampaign(owner, {
    settings: { hourStart: 0, hourEnd: 24 }, messages: [{ message: 'Mensagem fictícia da fila legada' }],
  });
  const fakeInstagram = getInstagram(owner);
  fakeInstagram.inspectLogin = async () => ({ state: 'connected' });
  let attempts = 0;
  fakeInstagram.sendDM = async () => { attempts += 1; return { status: 'sent' }; };

  function prepare(username) {
    const leadId = store.addLead(username).lead.id;
    return store.approve(store.draft(leadId, 'Mensagem fictícia Muse', 'O perfil fictício solicitou o teste.').id);
  }

  const alreadySent = prepare('test_sent_by_muse');
  store.claim(alreadySent.id, 'test-key');
  store.report(alreadySent.id, { status: 'sent', evidence: 'Envio fictício confirmado.' }, 'test-key');
  prepare('test_approved_by_muse');
  addLeads(owner, ['TEST_SENT_BY_MUSE', 'TEST_APPROVED_BY_MUSE']);
  await startRunner(owner, broadcast);
  assert.equal(attempts, 0);
  assert.equal(dailyCount(owner), 1);
  assert.deepEqual(listLeads(owner).map(lead => [lead.status, lead.template_used]), [['sent', 'histórico'], ['skipped', null]]);

  const museTask = prepare('test_parallel_muse');
  addLeads(owner, ['test_parallel_legacy']);
  const sendReached = Promise.withResolvers();
  const sendResult = Promise.withResolvers();
  fakeInstagram.sendDM = async () => { sendReached.resolve(); return sendResult.promise; };
  const legacyRun = startRunner(owner, broadcast);
  await Promise.race([sendReached.promise, legacyRun]);
  try {
    stopRunner(owner);
    assert.equal(legacyStateForMuse(owner).queueProcessing, 1);
    assert.throws(() => store.claim(museTask.id, 'test-key'), { status: 409 });
  } finally {
    sendResult.resolve({ status: 'sent' });
    await legacyRun;
  }

  store.claim(museTask.id, 'test-key');
  configureMuseLegacyGuard(null);
  await assert.rejects(startRunner(owner, broadcast), /Confira o resultado/);
  assert.equal(wasSent(owner, 'test_parallel_legacy'), true);
});
