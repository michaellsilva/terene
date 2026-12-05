# terene

Automação da conferência de contratos: coleta os dados, mantém a planilha da conferência e gera os resumos.

## Requisitos

- Node.js 26 (versão no `.nvmrc`: rode `nvm use`)
- Docker com Docker Compose

## Como rodar

```bash
nvm use
npm install
npm run dev     # sobe os contêineres, roda as migrations e abre o Next em http://localhost:3000
npm run worker  # em outro terminal: processo da fila de jobs
```

`npm run services:stop` para os contêineres e `npm run services:down` os remove.

## Login

O Terene entra com a conta Google da empresa (OpenID Connect). No desenvolvimento e nos testes, um servidor OIDC local em Docker faz o papel do Google: em "Entrar com Google", digite um e-mail `@example.com` como usuário. `admin@example.com` entra como administrador, e os outros entram como usuário.

Em produção, estas variáveis vêm do ambiente do servidor, nunca do repositório:

| Variável                                              | Valor                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `APP_URL`                                             | Endereço público do Terene                                                                                   |
| `GOOGLE_OIDC_ISSUER`                                  | `https://accounts.google.com`                                                                                |
| `GOOGLE_OIDC_CLIENT_ID` e `GOOGLE_OIDC_CLIENT_SECRET` | Cliente OAuth do Google Cloud, com o redirecionamento autorizado `<APP_URL>/api/v1/sessions/google/callback` |
| `GOOGLE_OIDC_HOSTED_DOMAIN`                           | Domínio do Google Workspace da empresa                                                                       |
| `ADMIN_EMAILS`                                        | E-mails que entram como administrador, separados por vírgula                                                 |

## Testes

Só testes de integração: Postgres e servidor OIDC de verdade em Docker, Next rodando e chamadas HTTP reais.

```bash
npm test                                                 # todas as suítes
npm test -- tests/integration/api/v1/status/get.test.js  # uma suíte
```

## Qualidade

- `npm run lint` roda Prettier, ESLint e secretlint; `npm run lint:prettier:fix` formata.
- Commits seguem Conventional Commits: use `npm run commit`.
- No commit, o husky roda o lint-staged e o commitlint. No GitHub Actions, cada verificação é um job separado.
