# Terene

App Node + Next que automatiza a conferência de contratos. O plano completo está em `docs/PLANO.md`, e o índice de todas as notas em `docs/INDICE.md`; `docs/` existe só na máquina (fora do git).

## Repositório público

O repositório é público no GitHub. Nada interno entra em arquivo versionado: nome de empresa, cliente ou corretor, endereço e detalhes do sistema externo, relatórios. Material interno fica em `docs/`, ignorado pelo git.

## Stack

- Node 26 (`.nvmrc`) e ES modules (`"type": "module"`).
- Next 16 com Pages Router: telas em `pages/`, API em `pages/api/v1/` com `next-connect`. A documentação da versão instalada vem em `node_modules/next/dist/docs/`: consulte antes de mexer em APIs do Next. O `AGENTS.md` é gerado pelo `next dev` (opção `agentRules`).
- Postgres 19 em Docker (`infra/compose.yaml`), acesso com `pg` e migrations com `node-pg-migrate` em `infra/migrations/`.
- Worker separado (`worker/index.js`) com `pg-boss` no mesmo Postgres. O app só põe trabalho na fila; quem fala com o sistema de origem é o worker.
- `zod` valida o perfil do sistema de origem e o formato das respostas.
- Login por email e senha: senha com `scrypt` do `node:crypto`, sessão em cookie HttpOnly (pacote `cookie`) e email de ativação por SMTP com `nodemailer`. Em desenvolvimento e nos testes o email vai para o Mailpit (`infra/compose.yaml`, tela em http://localhost:8025).
- O worker lê os anexos do cadastro na própria máquina: `pdfjs-dist` e `@napi-rs/canvas` desenham as páginas de um PDF, `tesseract.js` lê o texto das imagens, com os modelos de `@tesseract.js-data/por` (português) e `@tesseract.js-data/osd` (lado da página). Essa leitura não manda nenhum arquivo para outro serviço. Só com `DOCUMENT_VISION=on` no ambiente do worker (desligado por padrão) o arquivo que ela não reconhece é mostrado a um modelo com visão, pelo `@anthropic-ai/sdk`; com `registration.detail.fill` no perfil, o modelo lê também o que o documento de uma pessoa traz, para o bot preencher um campo em branco do cadastro dela e corrigir um que está diferente do documento.
- Vitest 5, só testes de integração (`vitest.config.js`). Playwright 1.65 para o bot (`tests/e2e/`), que usa o app num navegador como uma pessoa.

## Estrutura

Cada área tem o seu `CLAUDE.md`, com o que cada arquivo faz e as regras dela. **Leia o da área antes de mexer nela.** Ele só carrega sozinho na pasta em que a sessão foi aberta: numa worktree ao lado (`../terene-*`), abra o arquivo dela pelo caminho.

| Antes de mexer em                                                                 | Leia               |
| --------------------------------------------------------------------------------- | ------------------ |
| `infra/`, migrations, perfil do sistema de origem, `SOURCE_*`, `DOCUMENT_VISION*` | `infra/CLAUDE.md`  |
| `models/` (regra de negócio)                                                      | `models/CLAUDE.md` |
| `pages/` (telas e `pages/api/v1/`), `components/`, `styles/`                      | `pages/CLAUDE.md`  |
| `worker/`, filas e horários                                                       | `worker/CLAUDE.md` |
| `tests/`                                                                          | `tests/CLAUDE.md`  |

As rotas só leem a requisição, chamam o model e respondem. Mudou o que um arquivo faz? Atualize o `CLAUDE.md` da área, não este.

## Imports

Use os imports do `package.json` (`#components/...`, `#infra/...`, `#models/...`, `#tests/...`), sempre com `.js`. Caminho sem `#`, como `infra/...`, não funciona no worker, que roda no Node puro.

## Comandos

- `npm run dev`: Postgres, migrations, `next dev` e worker juntos.
- `npm run worker`: só o worker.
- `npm test` (`vitest run`): quatro faixas ao mesmo tempo (`tests/lanes.js`); o `tests/global-setup.js` sobe o Postgres e, para cada faixa, o banco de testes (`local_test_db`, `_2`, `_3`, `_4`), o `NODE_ENV=test next dev` (portas 3000 a 3003, cada um num `distDir` próprio) e o Mailpit; cada worker do Vitest é uma faixa (`VITEST_POOL_ID`, `tests/lane-env.js`), e os arquivos que chamam `stopDatabase` são o projeto `alone` do `vitest.config.js`, que roda depois, sozinho. Só alguns arquivos: `npm test -- <pedaço do caminho>`; `npm run test:watch` roda de novo o que mudar; `TEST_LANES=1 npm test` roda tudo numa faixa. Nos testes, o endereço do app é `orchestrator.origin`, nunca `localhost:3000`, e o worker procura trabalho a cada meio segundo (`QUEUE_POLLING_SECONDS` do `.env.test`; em produção, a cada segundo). Pare o `npm run dev` antes: os dois usam a porta 3000.
- `npm run test:e2e`: o bot, com os mesmos serviços e o mesmo banco do `npm test` (Playwright sobe o `next dev`); `-- --headed` mostra o navegador. O Chromium vem do `npx playwright install chromium`.
- `npm run lint`: Prettier, ESLint e secretlint. `npm run lint:prettier:fix` formata.
- `npm run migrations:create <nome>` e `npm run migrations:up`.
- `npm run users:grant -- <usuario>`: dá as permissões de administrador a uma conta ativada. `--feature <nome>` (repetível) dá só essas; `--revoke` tira.
- `npm run worker:production`, `npm run migrations:up:production` e `npm run users:grant:production`: os mesmos comandos contra o banco de produção (Neon), com `NODE_ENV=production`, que troca o `.env.development` pelo `.env.production.local`. O app roda na Vercel; o worker, numa máquina sempre ligada (veja "Produção" no README).
- `npm run commit`: commit em Conventional Commits.

## Convenções

- Erros são classes em `infra/errors.js`, com mensagem e ação em português. Nada de `try/catch` na rota só para formatar erro.
- Permissão nova entra em `models/authorization.js`, na lista do tipo de conta que a recebe. Rota nova declara a sua com `canRequest`; quando a regra depende do recurso (a conta de outra pessoa), a rota chama também `controller.assertCan`. Resposta com dado de conta, sessão ou leitura passa por `authorization.filterOutput`: email só para a própria pessoa e para quem administra as contas, nunca hash de senha nem token. Dado de contrato ou de leitura sai só das cidades que a conta vê, filtrado no model (`user` como parâmetro), e o atendente só para quem tem `read:reviewer`.
- Sistema de origem (detalhes em `infra/CLAUDE.md`):
  - Só leitura, com lista fechada de consultas, um pedido de cada vez e limite por dia. As únicas escritas são as ações de `models/contract-action.js` e os passos de `models/bot-attendance.js`, sem repetição automática e desligadas sem `SOURCE_WRITES=on` no worker. O perfil real fica sem `writes` até a escrita ser liberada.
  - O worker nunca abre um canal ao vivo com ele.
  - Dados pessoais são descartados na entrada: do cadastro do cliente só saem marcas, nunca um valor. Resposta crua nunca vai para log. O que o modelo lê num documento para preencher ou corrigir o cadastro fica na memória do conector, que o grava no sistema de origem e não o guarda, não o mostra nem o põe em log.
  - O modelo com visão é o único ponto em que um arquivo de cliente sai da máquina. Fica desligado sem `DOCUMENT_VISION=on`, que vai no `.env.production.local` e nunca no `.env.local`. Nenhum teste fala com o serviço de verdade.
  - Endereço, conta e cidades ficam no `.env.local`, e o perfil real em `docs/`. Nome de cidade, empreendimento ou corretor não entra no código.
- Uma migration já aplicada nunca é apagada: o `node-pg-migrate` recusa rodar sem o arquivo dela.
- Testes sem mock de banco nem de `fetch`: o ESLint (`@vitest/eslint-plugin`) recusa `vi.mock`, `vi.fn`, `vi.spyOn` e parecidos. Dentro do Claude Code o Vitest detecta o agente e mostra só falhas e o resumo; para ver cada arquivo, passe `--reporter=default` (ou `--reporter=tree` para cada teste).
- `.env.development` e `.env.test` têm só valores locais e vão para o git. Segredo de verdade fica em `.env*.local` ou no ambiente do servidor; em produção nada vem desses arquivos.
- O domínio de email da empresa (`AUTH_ALLOWED_EMAIL_DOMAINS`) e o SMTP de produção (`EMAIL_SMTP_*`) também ficam só no `.env.local` ou no servidor.
- Com `NODE_ENV=test` o Next e o worker pulam o `.env.local`, então os testes nunca alcançam o sistema real nem apagam o banco de desenvolvimento.
- Os dados de desenvolvimento ficam no volume nomeado `terene_database` e sobrevivem ao `services:down`.

## Segurança

Todas as rotas e telas pedem sessão e permissão desde o login, e o que é de contrato só mostra as cidades da conta; só cadastro, login, ativação, troca de senha esquecida e o status sem a versão do banco ficam abertos. Login, cadastro e pedido de troca de senha têm limite de tentativas por email e por endereço (`models/rate-limit.js`). Mudar o próprio email ou a própria senha pede a senha atual (`authentication.assertCurrentPassword`), que conta no limite do login. O `next` do login só aceita um caminho do app, lido como o navegador lê (sem tab nem quebra de linha, `\` como `/`). A ativação pede a senha do cadastro (`authentication.assertSignUpPassword`), o reenvio do link tem limite próprio (`activation`) e uma conta pendente há mais de 7 dias sai no cadastro seguinte com o mesmo email ou nome. Nem a tela de cadastro nem os erros dizem os domínios aceitos. De outra conta, `GET /api/v1/users/<usuario>` mostra só o nome, menos a quem administra as contas. Os contadores de chat e de assinatura somam só as cidades da conta: a leitura e a verificação os guardam também por cidade, no JSON `cities` (`models/city-counters.js`), e uma linha anterior a isso não os mostra a quem vê só algumas cidades.
