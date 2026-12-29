# Terene

App Node + Next que automatiza a conferência de contratos. Este arquivo vale para qualquer agente de código; cada `CLAUDE.md` do repositório só importa o `AGENTS.md` da mesma pasta.

## Repositório público

O repositório é público. Nada interno entra em arquivo versionado, commit ou pull request: nome de empresa, cliente ou corretor, endereço e detalhes do sistema externo, relatórios. Material interno fica em `docs/`, que existe só na máquina (fora do git; o índice é o `docs/INDICE.md`).

## Arquitetura

- ES modules, no Node fixado em `engines` do `package.json`: o CI e a hospedagem leem dali, e o `.nvmrc` repete a versão para o `nvm use`. As outras versões que valem são as do `package.json`.
- Next com Pages Router: telas em `pages/`, API em `pages/api/v1/` com `next-connect`. As rotas só leem a requisição, chamam o model e respondem; a regra de negócio fica em `models/`.
- Postgres em Docker (`infra/compose.yaml`), com `pg` e as migrations do `node-pg-migrate` em `infra/migrations/`.
- Worker separado (`worker/index.js`), com `pg-boss` no mesmo Postgres. O app só põe trabalho na fila; quem fala com o sistema de origem é o worker.
- `zod` valida o perfil do sistema de origem e o formato das respostas dele.
- Use os imports do `package.json` (`#components/...`, `#infra/...`, `#models/...`, `#tests/...`), sempre com `.js`. Caminho sem `#`, como `infra/...`, não funciona no worker, que roda no Node puro.

## Áreas

Cada área tem o seu `AGENTS.md`, com o mapa dos arquivos e as regras dela. Leia o da área antes de mexer nela, abrindo o arquivo pelo caminho: nem toda ferramenta o carrega sozinha. Mudou o papel de um arquivo ou uma regra da área? Atualize o `AGENTS.md` da área, não este.

| Antes de mexer em                                                                 | Leia               |
| --------------------------------------------------------------------------------- | ------------------ |
| `infra/`, migrations, perfil do sistema de origem, `SOURCE_*`, `DOCUMENT_VISION*` | `infra/AGENTS.md`  |
| `models/` (regra de negócio)                                                      | `models/AGENTS.md` |
| `pages/` (telas e `pages/api/v1/`), `components/`, `styles/`                      | `pages/AGENTS.md`  |
| `worker/`, filas e horários                                                       | `worker/AGENTS.md` |
| `tests/`                                                                          | `tests/AGENTS.md`  |

## Comandos

- `npm run dev`: Postgres, migrations, `next dev` e worker juntos; o email vai para o Mailpit (http://localhost:8025). `npm run worker`: só o worker.
- `npm test`: os testes de integração, em quatro faixas (portas 3000 a 3003); sobe sozinho o Postgres, o Mailpit e o `next dev` de cada faixa. Pare o `npm run dev` antes: os dois usam a porta 3000. Só alguns arquivos: `npm test -- <pedaço do caminho>`. Tudo numa faixa: `TEST_LANES=1 npm test`. `npm run test:watch` roda de novo o que mudar.
- `npm run test:e2e`: as jornadas no navegador (Playwright), com os mesmos serviços e o mesmo banco do `npm test`; `-- --headed` mostra o navegador. O Chromium vem do `npx playwright install chromium`.
- `npm run lint`: Prettier, ESLint e secretlint. `npm run lint:prettier:fix` formata.
- `npm run migrations:create <nome>` e `npm run migrations:up`.
- `npm run users:grant -- <usuario>`: dá as permissões de administrador a uma conta ativada. `--feature <nome>` (repetível) dá só essas; `--revoke` tira.
- `npm run worker:production`, `npm run migrations:up:production` e `npm run users:grant:production` rodam contra o banco de produção, com o `.env.production.local` (veja "Produção" no README): só quando a pessoa pedir.

## Convenções

- Código, comentários, testes e commits em inglês. Textos de tela e mensagens de erro para a pessoa em português.
- Erros são classes de `infra/errors.js`, com mensagem e ação em português. Nada de `try/catch` na rota só para formatar erro.
- Testes só de integração, com banco, servidor e `fetch` de verdade: o ESLint recusa `vi.mock`, `vi.fn`, `vi.spyOn` e parecidos. Dentro de um agente o Vitest mostra só as falhas e o resumo; `--reporter=default` mostra cada arquivo e `--reporter=tree`, cada teste.
- Permissão nova entra em `models/authorization.js`, na lista do tipo de conta que a recebe. Rota nova declara a sua com `controller.canRequest`; quando a regra depende do recurso (a conta de outra pessoa), chama também `controller.assertCan`.
- Uma migration já aplicada nunca é apagada: o `node-pg-migrate` recusa rodar sem o arquivo dela.
- `.env.development` e `.env.test` têm só valores locais e vão para o git; em produção nada vem deles. Segredo, domínio de email da empresa (`AUTH_ALLOWED_EMAIL_DOMAINS`), SMTP de produção (`EMAIL_SMTP_*`) e tudo do sistema de origem ficam em `.env*.local` ou no ambiente do servidor.
- Com `NODE_ENV=test` o Next e o worker pulam o `.env.local`: os testes nunca alcançam o sistema real nem apagam o banco de desenvolvimento, que fica no volume `terene_database` e sobrevive ao `services:down`.

## Sistema de origem

Os detalhes estão em `infra/AGENTS.md`. O que vale em qualquer mudança:

- Só leitura, com lista fechada de consultas, um pedido de cada vez e limite por dia. As únicas escritas são as ações de `models/contract-action.js` e os passos de `models/bot-attendance.js`, sem repetição automática e desligadas sem `SOURCE_WRITES=on` no worker. As ações pedidas pelo menu do contrato pedem também `SOURCE_MENU_WRITES=on`.
- O worker nunca abre um canal ao vivo com ele.
- Dados pessoais são descartados na entrada: do cadastro do cliente só saem marcas, nunca um valor. Resposta crua nunca vai para log. O que o modelo lê num documento para preencher ou corrigir o cadastro fica na memória do conector, que o grava no sistema de origem e não o guarda, não o mostra nem o põe em log.
- O modelo com visão é o único ponto em que um arquivo de cliente sai da máquina. Fica desligado sem `DOCUMENT_VISION=on`, que vai no `.env.production.local` e nunca no `.env.local`. Nenhum teste fala com o serviço de verdade.
- Endereço, conta e cidades ficam no `.env.local`, e o perfil real em `docs/`. Nome de cidade, empreendimento ou corretor não entra no código: o código e os testes só conhecem o perfil genérico.

## Segurança

Os mecanismos estão em `models/AGENTS.md` ("Contas"). O que nenhuma mudança pode quebrar:

- Toda rota e toda tela pedem sessão e permissão. Abertos, só cadastro, login, ativação, troca de senha esquecida e o status sem a versão do banco.
- Resposta com dado de conta, sessão ou leitura passa por `authorization.filterOutput`: email só para a própria pessoa e para quem administra as contas, nunca hash de senha nem token.
- Dado de contrato ou de leitura sai só das cidades que a conta vê, filtrado no model (`user` como parâmetro), contadores incluídos; o atendente, só para quem tem `read:reviewer`.
- Login, cadastro, reenvio da ativação e pedido de troca de senha têm limite de tentativas (`models/rate-limit.js`). Mudar o próprio email ou a própria senha pede a senha atual.
- Nem tela nem erro dizem os domínios de email aceitos, e o `next` do login só aceita um caminho do próprio app.

## Fluxo de trabalho

Toda mudança segue o GitHub Flow:

1. Parta da `main` atualizada (`git switch main && git pull --ff-only`) e abra uma branch só para a mudança (`tipo/assunto-curto`). Nada vai direto para a `main`.
2. Faça commits em Conventional Commits: o commitlint do hook recusa o resto, e `npm run commit` ajuda. Antes de cada commit, `npm test` e `npm run lint` têm de passar.
3. Abra um pull request para a `main` e espere as verificações do GitHub Actions.
4. O merge é feito pelo pull request. A `main` é o que está em produção: o merge publica o app, e o worker é atualizado à parte.
5. Depois do merge, apague a branch local e a remota (`git branch -d <branch>` e `git push origin --delete <branch>`) e volte para a `main` atualizada.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
