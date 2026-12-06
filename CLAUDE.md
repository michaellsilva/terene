# Terene

App Node + Next que automatiza a conferência de contratos. O plano completo está em `docs/PLANO.md`, que existe só na máquina (fora do git).

## Repositório público

O repositório é público no GitHub. Nada interno entra em arquivo versionado: nome de empresa, cliente ou corretor, endereço e detalhes do sistema externo, relatórios. Material interno fica em `docs/`, ignorado pelo git.

## Stack

- Node 26 (`.nvmrc`) e ES modules (`"type": "module"`).
- Next 16 com Pages Router: telas em `pages/`, API em `pages/api/v1/` com `next-connect`. A documentação da versão instalada vem em `node_modules/next/dist/docs/`: consulte antes de mexer em APIs do Next. O `AGENTS.md` é gerado pelo `next dev` (opção `agentRules`).
- Postgres 19 em Docker (`infra/compose.yaml`), acesso com `pg` e migrations com `node-pg-migrate` em `infra/migrations/`.
- Worker separado (`worker/index.js`) com `pg-boss` no mesmo Postgres. O app só põe trabalho na fila; quem fala com o sistema de origem e com o Google é o worker.
- Google Sheets pela API REST com `fetch`, sem SDK, autorizado por OAuth com a conta de quem roda `npm run sheets:authorize`.
- `zod` valida o perfil do sistema de origem e o formato das respostas.
- Login por email e senha: senha com `scrypt` do `node:crypto`, sessão em cookie HttpOnly (pacote `cookie`) e email de ativação por SMTP com `nodemailer`. Em desenvolvimento e nos testes o email vai para o Mailpit (`infra/compose.yaml`, tela em http://localhost:8025).
- Jest 30, só testes de integração.

## Estrutura

- `infra/`: banco (`database.js`; `getNewClient({ direct: true })` e `directUrl()` dão a conexão direta, `DATABASE_URL_UNPOOLED`, para as migrations e a fila do worker), erros (`errors.js`), tratamento de erro e middlewares de sessão e permissão das rotas e telas (`controller.js`), cookie da sessão (`cookies.js`), hash de senha (`password.js`), envio de email (`email.js`), endereço do app para os links (`webserver.js`), carga do `.env` fora do Next (`env.js`), fila (`queue.js`), cliente do sistema de origem (`source.js`), cliente do Google Sheets (`sheets.js`), compose, migrations e scripts (`scripts/authorize-sheets.js` é o `npm run sheets:authorize`, `scripts/grant-features.js` é o `npm run users:grant`).
- `models/`: regra de negócio. As rotas só leem a requisição, chamam o model e respondem. `authorization.js` tem as permissões (features) de cada tipo de conta (anônimo, esperando ativação, ativada, administrador), o `can` e o `filterOutput`, que diz o que cada resposta pode mostrar; não usa o banco, então as telas usam também. `user.js` cria e muda contas (email só dos domínios de `AUTH_ALLOWED_EMAIL_DOMAINS`), `authentication.js` confere email e senha, `session.js` guarda só o hash do token da sessão (30 dias desde o último uso) e `activation.js` cria o link de ativação (24 horas, uma vez), manda o email e ativa a conta. `reading.js` faz a leitura (passadas, gravação, resumo da tela) e, no fim, chama `pendency.js`, que lê o chat dos contratos com pendência e guarda o que está em aberto (listas da conferência automática e, das solicitações abertas, o campo e a descrição do conferente, com nome do cliente, números e e-mails mascarados; o texto da conversa fica para trás); `contract-status.js` tem os status, na ordem e com as cores da tela (`withChat` marca os que têm o chat lido); `review-sheet.js` compara a planilha da 2ª conferência com a última leitura, simula e grava; `signature.js` faz a varredura das assinaturas dos aprovados (lista de pedidos, depois o detalhe de cada pedido aberto, dois de cada vez); `signature-status.js` tem as situações de assinatura e os filtros; `contract.js` monta a lista de contratos de um status (QD, LT, corretor, atendente, assinatura e pendência, sem dados do cliente); `contract-refresh.js` lê de novo um contrato só (botão "Atualizar" da linha): busca pelo código na lista, chat e assinatura conforme o status (`withChat`, `withSignature`).
- `pages/api/v1/<recurso>/index.js`: rotas, sempre com `router.use(controller.injectAnonymousOrUser)`, `controller.canRequest("<feature>")` em cada método e `router.handler(controller.errorHandlers)`. As da conta: `users` (criar), `users/[username]` (ler e mudar), `sessions` (entrar e sair), `user` (quem está logado, renova a sessão) e `activations/[token_id]` (ativar).
- `pages/index.js`: resumo por empreendimento, com o botão "Ler agora". `pages/contratos.js`: contratos por empreendimento e status, com o filtro de assinatura nos aprovados e em Com pendência, o botão "Verificar assinaturas" e o "Atualizar" de cada linha (a célula da pendência fica em `components/pendency-cell.js`). `pages/planilha.js`: simulação e gravação da planilha (o botão de gravar só aparece com `write:review_sheet`). Essas três telas exportam `getServerSideProps = controller.guardPage(feature, loadProps, emptyProps)`: sem sessão vão para o login, sem a permissão mostram `components/forbidden-page.js`, e todas têm a barra da conta (`components/account-bar.js`). `pages/login.js`, `pages/cadastro/index.js` e `pages/cadastro/ativar/[token].js` são entrar, criar conta e ativar; a ativação acontece no navegador, para um leitor de email que só abre o link não gastá-lo. Estilos em `styles/` (`layout.module.css` é o que as telas dividem) e peças comuns em `components/`.
- `worker/`: processo da fila. Agenda a leitura da madrugada (`NIGHTLY_REFRESH_CRON`, padrão 3h de Brasília, vazio desliga), que pede a varredura das assinaturas quando termina.
- `tests/integration/`: um arquivo por método HTTP de cada endpoint; o worker, as páginas e os scripts têm pastas próprias. `tests/orchestrator.js` espera os serviços (Mailpit incluído), limpa o banco, roda as migrations pelo script do `npm run migrations:up`, derruba e religa o Postgres, cria contas e sessões (`createUser`, `createAuthenticatedUser`; `asOperator`, `asSheetWriter` e `asAdministrator` devolvem as opções do `fetch` com o cookie de uma conta de cada tipo), lê e apaga os emails do Mailpit (`getLastEmail`, `deleteAllEmails`), sobe o worker (com variáveis trocadas, se o teste pedir) e pede e espera leituras e comparações com a planilha. `tests/seed.js` grava leituras e contratos direto no banco, para os testes de telas e rotas que só leem. `tests/fake-source.js` faz o papel do sistema de origem (lista de contratos, lista de pedidos de assinatura, detalhe do pedido em HTML e chat dos contratos), com o perfil `tests/fake-source.profile.json`, e `tests/fake-google.js`, o do Google (OAuth e Sheets, com a planilha em memória).

## Imports

Use os imports do `package.json` (`#components/...`, `#infra/...`, `#models/...`, `#tests/...`), sempre com `.js`. Caminho sem `#`, como `infra/...`, não funciona no worker, que roda no Node puro.

## Comandos

- `npm run dev`: Postgres, migrations, `next dev` e worker juntos.
- `npm run worker`: só o worker.
- `npm test`: Postgres, banco de testes (`local_test_db`), `NODE_ENV=test next dev --port 3000` e Jest com `--runInBand`. Uma suíte: `npm test -- <arquivo>`. Pare o `npm run dev` antes: os dois usam a porta 3000.
- `npm run lint`: Prettier, ESLint e secretlint. `npm run lint:prettier:fix` formata.
- `npm run migrations:create <nome>` e `npm run migrations:up`.
- `npm run sheets:authorize`: autoriza o Terene a editar planilhas com a conta Google de quem roda e grava o refresh token no `.env.local`. Opções depois de `--`: `--client <json>`, `--save-to <arquivo>`, `--no-browser`. Não use `--env-file`: o Node 26 lê essa opção mesmo depois do nome do script.
- `npm run users:grant -- <usuario>`: dá as permissões de administrador a uma conta ativada. `--feature <nome>` (repetível) dá só essas; `--revoke` tira.
- `npm run worker:production`, `npm run migrations:up:production` e `npm run users:grant:production`: os mesmos comandos contra o banco de produção (Neon), com `NODE_ENV=production`, que troca o `.env.development` pelo `.env.production.local`. O app roda na Vercel; o worker, numa máquina sempre ligada (veja "Produção" no README).
- `npm run commit`: commit em Conventional Commits.

## Convenções

- Erros são classes em `infra/errors.js`, com mensagem e ação em português. Nada de `try/catch` na rota só para formatar erro.
- Permissão nova entra em `models/authorization.js`, na lista do tipo de conta que a recebe. Rota nova declara a sua com `canRequest`; quando a regra depende do recurso (a conta de outra pessoa, gravar na planilha), a rota chama também `controller.assertCan`. Resposta com dado de conta ou sessão passa por `authorization.filterOutput`: email só para a própria pessoa, nunca hash de senha nem token.
- O Jest daqui compila para CommonJS, então pacote que só existe como ES module (`cookie`, `pg-boss`, `node-pg-migrate`) não entra num teste: rode num `node` filho, como o orchestrator faz.
- Testes sem mock de banco nem de `fetch`. Dentro do Claude Code o Jest detecta o agente e mostra só falhas e o resumo; para ver a árvore dos testes, passe `--reporters=default`.
- `.env.development` e `.env.test` têm só valores locais e vão para o git. Segredo de verdade fica em `.env*.local` ou no ambiente do servidor; em produção nada vem desses arquivos.
- A integração com o sistema externo é só leitura, com lista fechada de consultas. Dados pessoais são descartados na entrada e resposta crua nunca vai para log.
- Endereço, conta e perfil do sistema de origem (`SOURCE_*`) ficam no `.env.local`, e o perfil real em `docs/`. O código e os testes só conhecem o perfil genérico; o perfil falso usa códigos de status inventados.
- O domínio de email da empresa (`AUTH_ALLOWED_EMAIL_DOMAINS`) e o SMTP de produção (`EMAIL_SMTP_*`) também ficam só no `.env.local` ou no servidor. A planilha (`REVIEW_SHEET_*`) e a autorização do Google (`GOOGLE_SHEETS_*`) também ficam só no `.env.local`; o JSON do cliente OAuth fica em `docs/`. Erro do Google vira mensagem nossa: a resposta dele pode citar conteúdo da planilha.
- Na planilha da 2ª conferência o Terene só acrescenta linhas no fim da tabela, nas colunas A:D, e só as que a simulação mostrou (`simulation_id`). Nunca muda, apaga ou reordena linha existente.
- Com `NODE_ENV=test` o Next e o worker pulam o `.env.local`, então os testes nunca alcançam o sistema real nem apagam o banco de desenvolvimento.
- Os dados de desenvolvimento ficam no volume nomeado `terene_database` e sobrevivem ao `services:down`.

## Segurança pendente

Todas as rotas e telas pedem sessão e permissão desde o login (só cadastro, login, ativação e o status sem a versão do banco ficam abertos). Falta, antes de publicar:

- Limite de tentativas no `POST /api/v1/sessions` e no `POST /api/v1/users`, por IP e por email.
- "Esqueci a senha": hoje um administrador troca a senha de outra pessoa pelo `PATCH /api/v1/users/<usuario>`.
