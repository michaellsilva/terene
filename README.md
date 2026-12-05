# terene

Automação da conferência de contratos: coleta os dados, mantém a planilha da conferência e gera os resumos.

## Requisitos

- Node.js 26 (versão no `.nvmrc`: rode `nvm use`)
- Docker com Docker Compose

## Como rodar

```bash
nvm use
npm install
npm run dev     # sobe o Postgres, roda as migrations e abre o Next em http://localhost:3000
npm run worker  # em outro terminal: processo da fila de jobs
```

`npm run services:stop` para o Postgres e `npm run services:down` remove o container.

## Testes

Só testes de integração: Postgres de verdade em Docker, Next rodando e chamadas HTTP reais.

```bash
npm test                                                 # todas as suítes
npm test -- tests/integration/api/v1/status/get.test.js  # uma suíte
```

## Qualidade

- `npm run lint` roda Prettier, ESLint e secretlint; `npm run lint:prettier:fix` formata.
- Commits seguem Conventional Commits: use `npm run commit`.
- No commit, o husky roda o lint-staged e o commitlint. No GitHub Actions, cada verificação é um job separado.
