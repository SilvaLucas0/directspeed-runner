# DirectSpeed Runner

Executor em nuvem do **DirectSpeed** — mantém a automação de prospecção rodando mesmo com o celular fechado, sem depender de um PC ligado.

## Problema

O DirectSpeed automatiza o envio de mensagens no Instagram, mas rodar isso no navegador do usuário exige manter o computador ligado e a aba aberta. Para quem opera pelo celular, não funcionava.

## Solução

Um serviço de backend que roda na nuvem: mantém uma sessão Chromium persistente por usuário e executa a fila de prospecção de forma contínua. O app mobile (feito no Base44) vira apenas a interface — quem trabalha é o Runner.

## Como funciona

- O app troca a sessão do usuário por um token próprio do Runner (`/api/auth/exchange`).
- O usuário conecta o Instagram pelo celular. A senha é usada só durante o login e **não é gravada**.
- Cookies e sessão do Chromium ficam em volume persistente (`/data/browser/<userId>`).
- Leads, mensagens, configurações e estado ficam em SQLite (`/data/directspeed.sqlite`).
- Start / Pause / Stop continuam valendo depois de fechar o app.

## Tecnologias

- **Node.js** (ES modules) + **Express 5**
- **Playwright** (Chromium headless) para a automação
- **better-sqlite3** para persistência
- **JWT** (jsonwebtoken) para autenticação
- **WebSocket** (ws) para status em tempo real
- **Zod** para validação
- **Docker** para deploy
- Integração com a **API Base44** (sessão da interface mobile)

## Como rodar

```bash
cd DirectSpeed-Runner-MVP
cp .env.example .env
# edite JWT_SECRET e ALLOWED_ORIGINS

docker build -t directspeed-runner .
docker run --env-file .env -p 8787:8787 -v directspeed-data:/data directspeed-runner
```

Teste rápido: `curl http://localhost:8787/health`

## Produção

- HTTPS obrigatório.
- Volume `/data` precisa ser persistente.
- Nunca registrar senha ou código 2FA em log.
- Escalar com pools isolados por grupo de contas.

## Status

MVP. Login comum e 2FA por código funcionam. Checkpoints/captcha visual do Instagram retornam `checkpoint` — o próximo passo é oferecer um navegador remoto para o usuário resolver pelo celular.

## DirectSpeed Mobile com Muse

A aba Muse registra abordagens individuais solicitadas ou autorizadas e permite que um conector consulte a fila pelo Runner. Consulte o [guia do conector](DirectSpeed-Runner-MVP/docs/muse/MUSE-CONECTOR.md), a [homologação no Railway e Base44](DirectSpeed-Runner-MVP/docs/muse/RAILWAY-BASE44.md) e o [relatório da alteração](DirectSpeed-Runner-MVP/docs/muse/RELATORIO.md).
