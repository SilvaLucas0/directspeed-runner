# Relatório da integração Muse

## Implementação

- **Runner.** Novas rotas do operador com JWT e do conector com API Key. Cadastro e importação deduplicam nomes de usuário. A interface registra a autorização do contato e a aprovação individual, que expira após 24 horas. O conector consulta e reserva tarefas elegíveis, registra resultados e sincroniza respostas com deduplicação.
- **Fila e histórico.** As filas usam tabelas próprias no SQLite do Runner. O histórico compartilhado protege os contatos nas duas direções. O piloto limita as reservas a cinco por dia UTC e mantém uma abordagem em execução por vez. Resultados incertos exigem conferência humana. A reserva permanece bloqueada se a integração for desativada com uma abordagem pendente de conferência.
- **Base44.** A rota protegida `/muse` na branch `feat/muse-mobile-mvp` usa a navegação e a sessão do DirectSpeed Cloud. Exibe totais, operação do conector, lead, aprovação, cancelamento, resposta e auditoria. O cliente Muse troca a sessão por um JWT mantido em memória e usa a origem HTTPS definida no build.
- **Segurança.** O Runner valida assinatura HS256, sujeito e expiração. Para as rotas Muse, também verifica emissor, audiência e idade de até oito horas. As chaves do conector são revogáveis, têm escopos por operação e ficam vinculadas ao operador e ao remetente. O operador gera a chave em terminal restrito e o SQLite guarda seu hash. O servidor usa origens exatas para a tela, controla o volume de requisições e registra eventos da fila com ator e horário. A troca de sessão descarta detalhes do erro externo e evita registrar tokens e provas.

## Validação

- `npm run check` verifica a sintaxe dos módulos do Runner.
- Os 15 casos de `npm test` passaram com `better-sqlite3`, o servidor Express em subprocesso e um serviço Base44 local de teste. A primeira chamada do conector é de leitura. Em seguida, o teste cadastra um lead fictício e verifica CORS, escopos, revogação, aprovação, concorrência, resultado idempotente, histórico entre filas e deduplicação de respostas.
- A tela foi testada em Chromium a 320 px com um serviço HTTP de teste e a 375 px com o Runner e SQLite reais, usando sessão Base44 e eventos do conector fictícios. O fluxo incluiu cadastro, importação, aprovação, respostas, auditoria, revogação e indisponibilidade. O build da branch Base44 também passou.

## Limites e pendências

- **Railway e Muse reais.** O domínio informado respondeu `404 Application not found` em `GET /health`. A homologação real exige um Runner HTTPS acessível, o usuário autorizado do Base44 e a capacidade do Muse de chamar o adaptador REST privado com chave protegida. Os testes locais verificam o contrato do DirectSpeed. A leitura da caixa de entrada, a rotina recorrente e o envio consentido dependem do Muse na conta de homologação.
- **Política do provedor.** Use o piloto para interações solicitadas ou autorizadas pelo destinatário. O registro informado pelo operador não verifica consentimento de forma independente. A API recebe o resultado e o conteúdo observado pelo conector. Consulte a [política de conectores do Muse](https://platform.muse.ai/policies).
- **Persistência.** Execute uma réplica com volume persistente. O piloto usa um operador e um remetente configurados. Mantém uma abordagem por lead, inclusive após cancelamento ou expiração. O histórico local da extensão PC fica fora da deduplicação entre filas do Runner.
- **Legado.** O WebSocket existente carrega o JWT na URL. Preserve o sigilo da query em logs do proxy e da infraestrutura. Os serviços antigos de licença da extensão precisam de revisão de credenciais e logs antes de exposição a novos usuários. As mudanças desta branch cobrem o Runner e a integração Muse.
- **Publicação.** O Runner e o Base44 foram preparados em branches separadas. O ambiente de produção exige validação da conta, do domínio, do conector e do volume antes da publicação.

[Guia do conector](MUSE-CONECTOR.md) · [OpenAPI](openapi.yaml) · [Prompt Muse](PROMPT-MUSE.txt) · [Railway e Base44](RAILWAY-BASE44.md)
