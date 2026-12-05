# terene

Automação da conferência de contratos: coleta os dados, mantém a planilha da conferência e gera os resumos.

## Requisitos

- Node.js 26 (versão no `.nvmrc`: rode `nvm use`)
- Docker com Docker Compose

## Como rodar

```bash
nvm use
npm install
npm run dev  # sobe o Postgres, roda as migrations e liga o Next (http://localhost:3000) e o worker
```

`npm run worker` liga só o worker. `npm run services:stop` para o Postgres e `npm run services:down` remove o container; os dados ficam no volume `terene_database` (para apagar: `docker volume rm terene_database`).

## Sistema de origem

O worker lê a lista de contratos de um sistema externo, só leitura. O endereço, a conta do robô e o perfil das consultas ficam fora do git, no `.env.local`:

```bash
SOURCE_URL=https://...
SOURCE_LOGIN=...
SOURCE_PASSWORD=...
SOURCE_PROFILE=docs/source-profile.json  # caminhos, campos e códigos de status do sistema
SOURCE_CITY=...
```

O perfil é um JSON no formato de `tests/fake-source.profile.json`, o perfil do sistema falso dos testes.

Na página, "Ler agora" põe uma leitura na fila. O worker entra com a conta do robô e lê a lista página a página, em passadas, até duas passadas completas seguidas trazerem os mesmos contratos (no máximo 4). Então grava os contratos, o histórico de status e os totais por empreendimento.

## Testes

Só testes de integração: Postgres de verdade em Docker, Next rodando e chamadas HTTP reais.

```bash
npm test                                                 # todas as suítes
npm test -- tests/integration/api/v1/status/get.test.js  # uma suíte
```

Os testes usam um banco próprio (`local_test_db`) e o `.env.test`, nunca o `.env.local`. O sistema de origem é um servidor falso (`tests/fake-source.js`) em `127.0.0.1:4010`. Pare o `npm run dev` antes do `npm test`: os dois usam a porta 3000.

## Qualidade

- `npm run lint` roda Prettier, ESLint e secretlint; `npm run lint:prettier:fix` formata.
- Commits seguem Conventional Commits: use `npm run commit`.
- No commit, o husky roda o lint-staged e o commitlint. No GitHub Actions, cada verificação é um job separado.
