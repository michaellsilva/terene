# Terene

App Node + Next que automatiza a conferência de contratos. O plano completo está em `docs/PLANO.md`, que existe só na máquina (fora do git).

## Repositório público

O repositório é público no GitHub. Nada interno entra em arquivo versionado: nome de empresa, cliente ou corretor, endereço e detalhes do sistema externo, relatórios. Material interno fica em `docs/`, ignorado pelo git.

## Stack

- Node 26 (`.nvmrc`) e ES modules (`"type": "module"`).
- Next 16 com Pages Router: telas em `pages/`, API em `pages/api/v1/` com `next-connect`. A documentação da versão instalada vem em `node_modules/next/dist/docs/`: consulte antes de mexer em APIs do Next. O `AGENTS.md` é gerado pelo `next dev` (opção `agentRules`).
- Postgres 19 em Docker (`infra/compose.yaml`), acesso com `pg` e migrations com `node-pg-migrate` em `infra/migrations/`.
- Worker separado (`worker/index.js`) com `pg-boss` no mesmo Postgres.
- Login com a conta Google da empresa (OpenID Connect com `openid-client`). No dev e nos testes, o contêiner `oidc` do compose faz o papel do Google: é o `mock-oauth2-server` da NAV, configurado em `infra/oidc-server.json`.
- Jest 30, só testes de integração.

## Estrutura

- `infra/`: banco (`database.js`), erros (`errors.js`), tratamento de erro e autenticação das rotas (`controller.js`), cookies (`cookies.js`), cliente OIDC (`oidc.js`), carga do `.env` fora do Next (`env.js`), compose, migrations e scripts.
- `models/`: regra de negócio (`authentication`, `session`, `user`, `migrator`, `status`). As rotas só leem a requisição, chamam o model e respondem.
- `pages/api/v1/<recurso>/index.js`: rotas, sempre com `router.handler(controller.errorHandlers)`.
- `worker/`: processo da fila.
- `tests/integration/`: um arquivo por método HTTP de cada endpoint. `tests/orchestrator.js` espera os serviços, limpa o banco, roda as migrations, derruba e religa o Postgres e o OIDC, faz login e sobe o worker.

## Imports

Use os imports do `package.json` (`#infra/...`, `#models/...`, `#tests/...`), sempre com `.js`. Caminho sem `#`, como `infra/...`, não funciona no worker, que roda no Node puro.

## Comandos

- `npm run dev`: contêineres (Postgres e OIDC), migrations e `next dev`.
- `npm run worker`: worker.
- `npm test`: contêineres, `next dev` e Jest com `--runInBand`. Uma suíte: `npm test -- <arquivo>`.
- `npm run lint`: Prettier, ESLint e secretlint. `npm run lint:prettier:fix` formata.
- `npm run migrations:create <nome>` e `npm run migrations:up`.
- `npm run commit`: commit em Conventional Commits.

## Convenções

- Erros são classes em `infra/errors.js`, com mensagem e ação em português. Nada de `try/catch` na rota só para formatar erro.
- Rota que exige login: `router.use(controller.injectUser)` e, no método, `controller.requireUser` ou `controller.requireAdmin`. Os perfis são `user` e `admin`. Sem sessão a rota responde 401, e com o perfil errado responde 403.
- Qualquer conta Google do domínio da empresa entra como `user`. Os e-mails de `ADMIN_EMAILS` entram como `admin`, e um admin promove os outros por `PATCH /api/v1/users/[id]`.
- Testes sem mock de banco nem de `fetch`. O login nos testes é o fluxo real contra o OIDC local: `orchestrator.signInWithGoogle({ email, name })`, com `hostedDomain` e `emailVerified` para simular conta de fora. Dentro do Claude Code o Jest detecta o agente e mostra só falhas e o resumo; para ver a árvore dos testes, passe `--reporters=default`.
- `.env.development` e `.env.test` têm só valores locais e vão para o git. Segredo de verdade fica em `.env*.local` ou no ambiente do servidor; em produção nada vem desses arquivos. O domínio da empresa e os e-mails de admin também ficam fora do git.
- A integração com o sistema externo é só leitura, com lista fechada de consultas. Dados pessoais são descartados na entrada e resposta crua nunca vai para log.
