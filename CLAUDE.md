# Terene

App Node + Next que automatiza a conferência de contratos. O plano completo está em `docs/PLANO.md`, que existe só na máquina (fora do git).

## Repositório público

O repositório é público no GitHub. Nada interno entra em arquivo versionado: nome de empresa, cliente ou corretor, endereço e detalhes do sistema externo, relatórios. Material interno fica em `docs/`, ignorado pelo git.

## Stack

- Node 26 (`.nvmrc`) e ES modules (`"type": "module"`).
- Next 16 com Pages Router: telas em `pages/`, API em `pages/api/v1/` com `next-connect`. A documentação da versão instalada vem em `node_modules/next/dist/docs/`: consulte antes de mexer em APIs do Next. O `AGENTS.md` é gerado pelo `next dev` (opção `agentRules`).
- Postgres 19 em Docker (`infra/compose.yaml`), acesso com `pg` e migrations com `node-pg-migrate` em `infra/migrations/`.
- Worker separado (`worker/index.js`) com `pg-boss` no mesmo Postgres. O app só põe trabalho na fila; quem fala com o sistema de origem é o worker.
- `zod` valida o perfil do sistema de origem e o formato das respostas.
- Jest 30, só testes de integração.

## Estrutura

- `infra/`: banco (`database.js`), erros (`errors.js`), tratamento de erro das rotas (`controller.js`), carga do `.env` fora do Next (`env.js`), fila (`queue.js`), cliente do sistema de origem (`source.js`), compose, migrations e scripts.
- `models/`: regra de negócio. As rotas só leem a requisição, chamam o model e respondem. `reading.js` faz a leitura (passadas, gravação, resumo da tela); `contract-status.js` tem os status, na ordem e com as cores da tela.
- `pages/api/v1/<recurso>/index.js`: rotas, sempre com `router.handler(controller.errorHandlers)`.
- `pages/index.js`: resumo por empreendimento, com o botão "Ler agora". Estilos em `styles/`.
- `worker/`: processo da fila.
- `tests/integration/`: um arquivo por método HTTP de cada endpoint; o worker e a página têm pastas próprias. `tests/orchestrator.js` espera os serviços, limpa o banco, roda as migrations, derruba e religa o Postgres, sobe o worker e pede e espera leituras. `tests/fake-source.js` faz o papel do sistema de origem, com o perfil `tests/fake-source.profile.json`.

## Imports

Use os imports do `package.json` (`#infra/...`, `#models/...`, `#tests/...`), sempre com `.js`. Caminho sem `#`, como `infra/...`, não funciona no worker, que roda no Node puro.

## Comandos

- `npm run dev`: Postgres, migrations, `next dev` e worker juntos.
- `npm run worker`: só o worker.
- `npm test`: Postgres, banco de testes (`local_test_db`), `NODE_ENV=test next dev --port 3000` e Jest com `--runInBand`. Uma suíte: `npm test -- <arquivo>`. Pare o `npm run dev` antes: os dois usam a porta 3000.
- `npm run lint`: Prettier, ESLint e secretlint. `npm run lint:prettier:fix` formata.
- `npm run migrations:create <nome>` e `npm run migrations:up`.
- `npm run commit`: commit em Conventional Commits.

## Convenções

- Erros são classes em `infra/errors.js`, com mensagem e ação em português. Nada de `try/catch` na rota só para formatar erro.
- Testes sem mock de banco nem de `fetch`. Dentro do Claude Code o Jest detecta o agente e mostra só falhas e o resumo; para ver a árvore dos testes, passe `--reporters=default`.
- `.env.development` e `.env.test` têm só valores locais e vão para o git. Segredo de verdade fica em `.env*.local` ou no ambiente do servidor; em produção nada vem desses arquivos.
- A integração com o sistema externo é só leitura, com lista fechada de consultas. Dados pessoais são descartados na entrada e resposta crua nunca vai para log.
- Endereço, conta e perfil do sistema de origem (`SOURCE_*`) ficam no `.env.local`, e o perfil real em `docs/`. O código e os testes só conhecem o perfil genérico; o perfil falso usa códigos de status inventados.
- Com `NODE_ENV=test` o Next e o worker pulam o `.env.local`, então os testes nunca alcançam o sistema real nem apagam o banco de desenvolvimento.
- Os dados de desenvolvimento ficam no volume nomeado `terene_database` e sobrevivem ao `services:down`.

## Segurança pendente

- `POST /api/v1/migrations` está aberto. Proteger quando o login do app existir, antes de publicar.
