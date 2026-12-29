# tests/

Só testes de integração: banco, servidor e `fetch` de verdade, sem mock (o ESLint recusa os métodos de mock do `vi`). O que fica fora do projeto tem um serviço falso, que o teste sobe: o sistema de origem, o modelo com visão e o email.

## Como rodam

- `npm test` (`vitest run`) roda quatro faixas ao mesmo tempo (`tests/lanes.js`): o `tests/global-setup.js` sobe o Postgres e, para cada faixa, o banco de testes, o `NODE_ENV=test next dev` (portas 3000 a 3003, cada um num `distDir` próprio) e o Mailpit. Cada worker do Vitest é uma faixa (`VITEST_POOL_ID`, `tests/lane-env.js`), e os arquivos que chamam `stopDatabase` são o projeto `alone` do `vitest.config.js`, que roda depois, sozinho.
- `npm run test:e2e` usa os mesmos serviços e o mesmo banco do `npm test`, e é o Playwright que sobe o `next dev`. O `playwright.config.js` força `NODE_ENV=test` e lê o `.env.test`.
- O endereço do app é `orchestrator.origin`, nunca `localhost:3000`.
- Os testes rodam como ES modules, cada arquivo num processo com o ambiente da sua faixa: um teste importa `pg-boss` ou `node-pg-migrate` direto, e um processo que ele abre herda a faixa sem passar `env`.
- `globals: true` dá `describe`, `test` e `expect` sem import. Um teste em que nenhum `expect` roda falha (`expect.requireAssertions`).
- O `.env.test` lê só a cidade 10, sem pausa entre pedidos, sem limite do dia e com a regra dos contratos parados desligada, porque os contratos dos testes têm data fixa. O teste que precisa de outra coisa sobe um worker com as variáveis trocadas.

## Integração (`tests/integration/`)

- Um arquivo por método HTTP de cada endpoint. O worker, as páginas, os scripts e os casos de uso têm pastas próprias.
- `orchestrator.js` espera os serviços, limpa o banco, roda as migrations, cria contas e sessões (`createUser`, `createAuthenticatedUser`; `asOperator` e `asAdministrator` dão as opções do `fetch` com o cookie de uma conta de cada tipo, `asApprover` e `asDistributor` são contas com `create:contract_action`, e `asWritingAdministrator`, um administrador com ela), lê os emails do Mailpit, sobe o worker e pede e espera leituras, varreduras, auditorias, ações de contrato e distribuições.
- `seed.js`, `distribution-seed.js` e `action-seed.js` gravam direto no banco o que os testes de telas e de rotas que só leem precisam.
- `fake-source.js` faz o papel do sistema de origem, com o perfil `fake-source.profile.json`, e guarda as escritas que recebeu em `state.writes`.
- `fake-vision.js` e `fake-ollama.js` fazem o papel do modelo com visão, e `fake-documents.js` faz os documentos inventados dos anexos.
- `database-tunnel.js` é uma porta até o banco dos testes que deixa mudas as conexões abertas (`silence`), como faz uma troca de rede.
- Os testes de `migrations` desfazem a última migration e chamam a API com a sessão de um administrador. Por isso a última migration não pode tirar nada que o login lê (colunas de `users` e `sessions`): uma coluna nova da conta vai numa migration, e outra mudança vem depois dela.

## Navegador (`tests/e2e/`)

- Uma jornada por arquivo, cada uma um teste do Playwright com um `test.step` por ação, com o orchestrator, o seed e o sistema falso dos testes de integração.
- `person.js` entra pela tela de login, abre o link do último email, usa a tela no tamanho do celular (`onPhone`) e confere se ela cabe nele (`expectToFitPhone`: só a tabela rola de lado, dentro da caixa dela).
- Localize pelo que a pessoa vê (`getByRole`, `getByLabel`, `getByText`) e espere o título de cada tela antes de digitar: duas telas seguidas podem ter um campo com o mesmo nome.
