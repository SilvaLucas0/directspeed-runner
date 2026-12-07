# Homologação no Railway e no Base44

## Railway

1. Selecione `feat/muse-mobile-mvp` em um ambiente de homologação. Use `DirectSpeed-Runner-MVP` como diretório raiz do serviço e o `Dockerfile` já existente. A imagem continua atendendo ao executor legado com Chromium. Nas operações Muse, o Runner usa o banco e a API HTTP.
2. Monte um volume persistente em `/data` e configure `DATA_DIR=/data`. Mantenha uma réplica para a base SQLite local `directspeed.sqlite`, compartilhada pelas duas filas. O volume deve ter acesso restrito e backup. Faça backup antes de trocar a revisão executada em um ambiente com dados existentes.
3. Confira as variáveis em `DirectSpeed-Runner-MVP/.env.example`. Use um `JWT_SECRET` exclusivo, aleatório e com pelo menos 32 bytes no gerenciador de variáveis do Railway. Configure o ID e a URL corretos do app Base44 de homologação. Inclua em `ALLOWED_ORIGINS` somente as origens HTTPS exatas dos clientes autorizados, separadas por vírgula. Configure `MUSE_OWNER_ID` com o identificador Base44 do operador e `MUSE_INSTAGRAM_ACCOUNT` com o nome de usuário da conta remetente. Sessões do Runner com tokens da versão anterior à atualização precisam refazer a troca de token pelo Base44.
4. Use a porta injetada pelo Railway em `PORT` ou configure a porta e o alvo do domínio em conjunto. Nas configurações do serviço, defina `GET /health` como a rota de verificação do deploy. Confira `GET /v1/health` separadamente para verificar a configuração do módulo.
5. O serviço `directspeed-runner-muse` do ambiente `homologacao-muse` usa a porta `8080`. Use a URL HTTPS desse serviço para o app de teste e para o conector. [Health do Muse em homologação](https://directspeed-runner-muse-homologacao-muse.up.railway.app/v1/health)

## Base44

O app **DirectSpeed Cloud** tem o ID `6a7e4fafba892f2e86dfa7e7`. A branch de homologação `feat/muse-mobile-mvp` está separada de `main`. Siga os passos abaixo para reaplicar a integração em outra cópia.

1. Instale a página `src/pages/MuseMobile.jsx` e aplique as alterações do pacote em `src/App.jsx`, `src/components/AppShell.jsx` e `src/api/runnerClient.js`. O cliente Runner reutiliza a sessão do Base44 e troca-a por um JWT do backend para chamadas do operador. Use os passos 2 e 3 se precisar aplicar as mudanças de rota e navegação manualmente.
2. Em `src/App.jsx`, importe `MuseMobile` e registre a rota protegida dentro de `AppShell`.

   ```jsx
   import MuseMobile from '@/pages/MuseMobile';

   <Route path="/muse" element={<MuseMobile />} />
   ```

3. Adicione um `NavLink` para `/muse` em `src/components/AppShell.jsx`, junto aos modos existentes, com o estilo de navegação do app.
4. O cliente Muse da branch aponta para a homologação. Para sobrescrever o endereço no build dessa branch, use `VITE_DIRECTSPEED_MUSE_RUNNER_URL`. Inclua a origem HTTPS exata do preview em `ALLOWED_ORIGINS` do Runner. Entre com a conta do piloto para testar a rota `/muse`.
5. No celular, abra `/muse` e selecione **Leads**. Volte à primeira página com **Anterior**, se necessário, e toque em **Atualizar**. Confira que `@ds_lead_teste_001` aparece uma única vez e abra os detalhes do registro. Compare o ID nos retornos do POST, da consulta por nome e da repetição do POST. Na aba **Conector**, confira os escopos `read` e `leads:write` da chave nova e revogue as credenciais temporárias ao terminar.

O app usa o JWT do Runner nas ações do operador. A chave do conector deve ficar no cofre de credenciais do Muse. A configuração do frontend precisa apenas da URL do Runner e da sessão Base44.

## Ordem dos testes remotos

1. Rode os testes do Runner e valide `GET /health` e `GET /v1/health` no ambiente de homologação.
2. Preserve a chave exclusiva `read` usada na etapa somente de leitura, já confirmada pelo operador. Se precisar repetir a etapa, limite as chamadas do Muse a `GET /v1/health` e `GET /v1/leads?limit=1`.
3. Emita uma nova chave de homologação com exatamente `read` e `leads:write` e guarde-a no cofre do Muse. Use essa chave no cadastro de `ds_lead_teste_001`, na consulta pelo nome e na repetição do POST. Confira `created:false` na repetição e o mesmo ID nas três respostas.
4. Faça `GET /v1/leads?limit=1&offset=0` e `GET /v1/leads?limit=1&offset=1`. Confira o envelope `items` com até um item por página. Quando o banco tem somente o lead fictício, a segunda página fica vazia. Valide múltiplos registros no teste local.
5. Confira o registro na aba **Leads** do Base44 de homologação. Encerre após a conferência, sem tarefa de envio, consulta ao Instagram ou DM.

Consulte os procedimentos do conector, exemplos de requisição e estados da tarefa. [Guia do conector](./MUSE-CONECTOR.md)
