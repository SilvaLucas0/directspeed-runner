import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { museConfig } from './muse-config.js';
import { createMuseCredentials } from './muse-core.js';

let file;
let path;
let credentialId;
let credentials;
try {
  const { values } = parseArgs({
    options: { scopes: { type: 'string' }, output: { type: 'string' } },
  });
  if (!values.scopes || !values.output) {
    throw new Error('Uso: node src/muse-key.js --scopes read --output /caminho/seguro/muse.key');
  }
  const config = museConfig();
  if (!config) throw new Error('Integração Muse desabilitada.');
  const { runnerDb } = await import('./store.js');
  path = values.output;
  file = openSync(path, 'wx', 0o600);
  credentials = createMuseCredentials(runnerDb, config);
  const { key, credential } = credentials.issue(values.scopes.split(',').map(scope => scope.trim()));
  credentialId = credential.id;
  writeFileSync(file, key + '\n', { flush: true });
  closeSync(file);
  file = undefined;
  console.log('Chave gravada no arquivo solicitado.');
} catch (error) {
  if (file !== undefined) {
    try { closeSync(file); } catch {}
    try { unlinkSync(path); } catch {}
    if (credentialId) {
      try { credentials.revoke(credentialId); } catch {}
    }
  }
  console.error(error?.code === 'EEXIST'
    ? 'O arquivo solicitado já existe. Indique um caminho novo.'
    : error?.status === 400 || !error?.code ? error.message : 'Não foi possível gravar a chave.');
  process.exitCode = 1;
}
