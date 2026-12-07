# Homologação no Railway e no Base44

## Railway

1. Selecione `feat/muse-mobile-mvp` em um ambiente de homologação. Use `DirectSpeed-Runner-MVP` como diretório raiz do serviço e o `Dockerfile` já existente. A imagem continua atendendo ao executor legado com Chromium. Nas operações Muse, o Runner usa o banco e a API HTTP.
2. Monte um volume persistente em `/data` e configure `DATA_DIR=/data`. Mantenha uma réplica para a base SQLite local `directspeed.sqlite`, compartilhada pelas duas filas. O volume deve ter acesso restrito e backup. Faça backup antes de trocar a revisão executada em um ambiente com dados existentes.
3. Confira as variáveis em `DirectSpeed-Runner-MVP/.env.example`. Use um `JWT_SECRET` exclusivo, aleatório e com pelo menos 32 bytes no gerenciador de variáveis do Railway. Configure o ID e a URL corretos do app Base44 de homologação. Inclua em `ALLOWED_ORIGINS` somente as origens HTTPS exatas dos clientes autorizados, separadas por vírgula. Configure `MUSE_OWNER_ID` com o identificador Base44 do operador e `MUSE_INSTAGRAM_ACCOUNT` com o nome de usuário da conta remetente. Sessões do Runner com tokens da versão anterior à atualização precisam refazer a troca de token pelo Base44.
4. Use a porta injetada pelo Railway em `PORT` ou configure a porta e o alvo do domínio em conjunto. Nas configurações do serviço, defina `GET /health` como a rota de verificação do deploy. Confira `GET /v1/health` separadamente para verificar a configuração do módulo.
5. Retenha a URL HTTPS da homologação nas configurações do app e do conector. O endereço informado para produção, `https://directspeed-runner-production.up.railway.app`, retornou `404 App not found` na verificação desta entrega. Confirme o domínio e o serviço no painel Railway antes de apontar o app para produção.

## Base44

O app **DirectSpeed Cloud** tem o ID `6a7e4fafba892f2e86dfa7e7`. A branch de homologação `feat/muse-mobile-mvp` está separada de `main`. Siga os passos abaixo para reaplicar a integração em outra cópia.

1. Instale a página `src/pages/MuseMobile.jsx` e aplique as alterações do pacote em `src/App.jsx`, `src/components/AppShell.jsx` e `src/api/runnerClient.js`. O cliente Runner reutiliza a sessão do Base44 e troca-a por um JWT do backend para chamadas do operador. Use os passos 2 e 3 se precisar aplicar as mudanças de rota e navegação manualmente.
2. Em `src/App.jsx`, importe `MuseMobile` e registre a rota protegida dentro de `AppShell`.

   ```jsx
   import MuseMobile from '@/pages/MuseMobile';

   <Route path="/muse" element={<MuseMobile />} />
   ```

3. Adicione um `NavLink` para `/muse` em `src/components/AppShell.jsx`, junto aos modos existentes, com o estilo de navegação do app.
4. Defina `VITE_DIRECTSPEED_RUNNER_URL` com a URL HTTPS da homologação no ambiente de build do Base44 e inclua a origem exata desse preview em `ALLOWED_ORIGINS` no Runner. A aba Muse usa essa configuração de build. Teste a troca da sessão e a rota Muse com a conta do piloto e depois confira a restrição com outra conta.
5. No celular, confira o carregamento, a indisponibilidade, o estado vazio e a atualização dos totais após criar, aprovar ou cancelar uma abordagem. Emita uma credencial no terminal restrito do Runner, confira os escopos no app e revogue a chave pelo app. Verifique que a revogação bloqueia a próxima chamada.

O app usa o JWT do Runner nas ações do operador. A chave do conector deve ficar no cofre de credenciais do Muse. A configuração do frontend precisa apenas da URL do Runner e da sessão Base44.

## Ordem dos testes remotos

1. Rode os testes do Runner e valide `GET /health` e `GET /v1/health` no ambiente de homologação.
2. Use uma credencial com permissão de leitura para conferir o acesso do Muse. Execute exclusivamente operações `GET` nesse teste.
3. Com uma credencial de homologação que também permita cadastrar leads, cadastre um identificador fictício e consulte o registro. Repita o cadastro para conferir a deduplicação. Mantenha o lead fictício sem tarefa de envio.
4. Em um teste separado com contas controladas, aprove no app uma mensagem individual, consulte-a pelo Muse e verifique o registro do resultado e de uma resposta recebida. Execute um envio real somente com a autorização do operador e as confirmações exigidas pelo Muse e pelo Instagram.

Consulte os procedimentos do conector, exemplos de requisição e estados da tarefa. [Guia do conector](./MUSE-CONECTOR.md)
