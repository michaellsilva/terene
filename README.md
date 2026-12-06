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

## Contas e permissões

Toda tela e toda rota da API pedem login, menos as de criar conta, entrar e ativar, e o `GET /api/v1/status` (sem a versão do banco).

1. Em `/cadastro`, a pessoa escolhe um nome de usuário e informa o email da empresa e uma senha. Só entram emails dos domínios de `AUTH_ALLOWED_EMAIL_DOMAINS`, no `.env.local` e separados por vírgula; sem ele, o cadastro fica fechado.
2. O Terene manda um link de ativação, que vale 24 horas e funciona uma vez. Quem tenta entrar antes de ativar recebe um link novo.
3. Com a conta ativada, a pessoa entra em `/login` e usa as telas: ler, ver os contratos, atualizar um contrato, verificar as assinaturas e simular a planilha. A sessão fica num cookie HttpOnly e dura 30 dias desde o último uso; o banco guarda só o hash do token.

O que é de administrador se dá no servidor, a uma conta já ativada:

```bash
npm run users:grant -- <usuario>                               # todas as permissões de administrador
npm run users:grant -- <usuario> --feature write:review_sheet  # só uma (repita --feature para mais)
npm run users:grant -- <usuario> --revoke                      # tira as de administrador
```

| Permissão                            | Para quê                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `write:review_sheet`                 | Gravar na planilha da 2ª conferência, que usa a conta Google de quem autorizou                 |
| `read:migration`, `create:migration` | Ver e rodar as migrations pela API                                                             |
| `read:status:all`                    | Ver a versão do banco no status                                                                |
| `update:user:others`                 | Mudar a conta de outra pessoa, como a senha de quem esqueceu (`PATCH /api/v1/users/<usuario>`) |

As permissões de cada tipo de conta ficam em `models/authorization.js`.

Em desenvolvimento e nos testes, os emails vão para o Mailpit, que sobe com o `npm run dev`: abra http://localhost:8025 para ver o link de ativação. Em produção, o envio sai por SMTP:

```bash
EMAIL_SMTP_HOST=...
EMAIL_SMTP_PORT=587
EMAIL_SMTP_SECURE=false         # true para a porta 465
EMAIL_SMTP_USER=...
EMAIL_SMTP_PASSWORD=...
EMAIL_FROM="Terene <...>"
APP_ORIGIN=https://...          # o endereço do app, que vai no link do email
AUTH_ALLOWED_EMAIL_DOMAINS=...  # os domínios aceitos no cadastro
```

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

Na página, "Ler agora" põe uma leitura na fila. O worker entra com a conta do robô e lê a lista página a página, em passadas, até duas passadas completas seguidas trazerem os mesmos contratos (no máximo 4). Então grava os contratos, o histórico de status e os totais por empreendimento. A leitura fica pronta aí, e o worker segue lendo o chat dos contratos com pendência (veja abaixo).

### Leitura da madrugada

Durante o dia, as leituras são pedidas na tela. Às 3h (horário de Brasília) o próprio worker pede uma leitura e, quando ela termina (lista e chats), uma varredura das assinaturas. Para isso o worker precisa estar ligado nessa hora. `NIGHTLY_REFRESH_CRON` muda o horário, em formato cron (padrão: `0 3 * * *`), e vazio desliga.

### Atualizar um contrato

Cada linha de `/contratos` tem o botão "Atualizar", que lê de novo só aquele contrato em poucos segundos: busca o contrato pelo código na lista do sistema de origem e, conforme o status, lê o chat e o pedido de assinatura. Os outros contratos ficam como a última leitura viu. Se o status mudou, a tela avisa ("passou de Com pendência para Aprovado") e a mudança entra no histórico. A busca usa o campo `{search}` do corpo de `contractList` e de `signatureList` no perfil.

## Contratos por status

Na página inicial, cada status de cada empreendimento abre a página `/contratos`, com os contratos daquele status: o código do contrato no sistema de origem (para buscar por ele lá), o identificador ("QD 150 LT 048"), corretor e atendente, por quadra e lote. O nome do cliente e os outros dados pessoais ficam fora da lista.

Nos aprovados (Aprovado e Aprovado com pendência) e em Com pendência, a lista mostra também como estão as assinaturas, com filtros: falta o corretor, falta o comprador, só falta a empresa, assinados e sem verificação. "Verificar assinaturas" põe na fila uma varredura, que o worker faz em duas etapas, só leitura:

1. Lê a lista de pedidos de assinatura do sistema de origem (uma consulta paginada para todos os contratos). Ela já diz quais contratos foram finalizados e quais nunca foram enviados.
2. Lê o detalhe de cada pedido aberto, dois de cada vez, com uma pausa entre eles, e grava cada contrato assim que o detalhe chega. Do detalhe, só sai o lado de cada signatário (corretor, comprador, empresa) e se ele assinou; nomes, e-mails e telefones ficam para trás.

Assinatura não se desfaz, então um pedido em que o corretor e o comprador já assinaram não é lido de novo enquanto não mudar. A primeira varredura lê uns mil pedidos (uns 30 minutos); as seguintes, só os que ainda esperam o corretor ou o comprador. Se o worker for desligado no meio, o que já foi lido fica salvo e a próxima varredura continua dali.

As consultas de assinatura ficam no mesmo perfil do sistema de origem (`signatureList` e `signatureDetail`, veja `tests/fake-source.profile.json`). `SOURCE_PAUSE_MS` muda a pausa entre duas consultas feitas uma a uma, detalhes de assinatura e chats (padrão: 500).

### Pendências

Em Com pendência e Aprovado com pendência, a lista tem a coluna "Pendência", lida no chat de cada contrato, em linhas curtas. Cada solicitação de correção mostra o campo e o que o conferente pediu ("Estado civil: Anexar certidão de nascimento"); o resto vem resumido: "Corrigir: nome e CEP", "Falta: 4 itens", "Falta assinar: comprador". Com mais de três campos ou itens, a linha só conta ("11 campos de dados pessoais") e "ver itens" abre a lista inteira. Depois de cada leitura, o worker lê o histórico do chat desses contratos, um de cada vez, com a mesma consulta do painel do chat, mas sem marcar nada como lido. De cada chat fica:

- Da conferência automática, a última mensagem de estado, separada nas listas "Falta", "Corrigir" e "Falta assinar". Os cards que ela repete a cada rodada ficam de fora.
- Das pessoas, as solicitações de correção ainda abertas ou em andamento: o campo ("Dados pessoais › Estado civil") e a descrição que o conferente escreveu, cortada em 300 caracteres. Quando o mesmo campo é pedido de novo, vale o pedido mais novo.
- Quem escreveu por último e quando, sem o texto.

Nada pessoal é guardado: nem o texto da conversa, nem o nome de quem falta assinar (só se é corretor ou comprador). O nome do cliente, números (CPF, RG, telefone, datas) e e-mails são mascarados nas listas da conferência automática e nas descrições das solicitações; uma descrição que era só uma data, um número ou o nome do cliente é descartada. Outros nomes escritos na descrição, como o de um cônjuge, não são reconhecidos. Se o sistema recusar um chat, fica o que foi visto na leitura anterior, com o aviso ao lado.

A consulta fica no perfil, em `chatHistory`, com os campos da solicitação em `request` (`field` e `description`) e o formato das mensagens da conferência automática em `automaticState`.

## Planilha da 2ª conferência

A página `/planilha` compara a planilha da 2ª conferência, no Google Sheets, com a última leitura. Entram os contratos do empreendimento com status Aprovado, Aprovado com pendência ou Com pendência, com uma linha por identificador ("QD 151 LT 042" vira "QUADRA 151 LOTE 042").

- **Simular** só lê a planilha. Mostra as linhas novas, na ordem em que entram (por vendedor, cliente e identificador, sem diferença de caixa e acento), as divergências e os contratos que uma pessoa precisa olhar.
- **Gravar** acrescenta no fim da tabela as linhas da simulação, só nas colunas Empreendimento, Vendedor, Identificador e Cliente, e reescreve a aba "Divergências". Não muda, não apaga e não reordena linha que já está na planilha. Se a planilha ou a leitura mudou desde a simulação, ou se a tabela tem linha em branco no meio, não grava nada.

O Terene usa a planilha com a conta Google de quem autorizou, por OAuth. Uma vez, na máquina do worker:

1. No Google Cloud, num projeto com a Google Sheets API ligada, crie um cliente OAuth do tipo "App para computador" e salve o JSON em `docs/google-oauth-client.json`.
2. Rode `npm run sheets:authorize`, entre com a conta que edita a planilha e permita o acesso. O script grava `GOOGLE_SHEETS_CLIENT_ID`, `GOOGLE_SHEETS_CLIENT_SECRET` e `GOOGLE_SHEETS_REFRESH_TOKEN` no `.env.local`, sem mostrar os valores.
3. Aponte a planilha no `.env.local` e reinicie o `npm run dev`:

```bash
REVIEW_SHEET_ID=...           # o id no endereço da planilha
REVIEW_SHEET_TAB=...          # a aba da tabela, que começa em A1 por Empreendimento, Vendedor, Identificador e Cliente
REVIEW_SHEET_DEVELOPMENT=...  # o empreendimento, com o nome igual ao do sistema de origem
```

## Produção

O app roda na Vercel, o banco no Neon, e o worker numa máquina sempre ligada, que hoje é a de quem opera o Terene: a Vercel não mantém um processo ligado, e o worker precisa ficar.

O Neon dá duas conexões. A com pool (o host tem `-pooler`) vai em `DATABASE_URL`, para o app. A direta vai em `DATABASE_URL_UNPOOLED`, para as migrations e a fila do worker, que precisam da mesma conexão do começo ao fim. Sem `DATABASE_URL_UNPOOLED`, tudo usa `DATABASE_URL`, como no desenvolvimento.

Na Vercel (Settings › Environment Variables, ambiente Production):

| Variável                                                                                                          | O quê                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`                                                                           | As duas conexões do Neon                                                                    |
| `APP_ORIGIN`                                                                                                      | O endereço público do app, sem barra no fim: vai no link do email                           |
| `AUTH_ALLOWED_EMAIL_DOMAINS`                                                                                      | Os domínios aceitos no cadastro                                                             |
| `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_SECURE`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, `EMAIL_FROM` | O serviço de envio (no Resend: `smtp.resend.com`, `465`, `true`, `resend` e a chave de API) |

Deixe as funções na mesma região do banco (Settings › Functions). Na máquina do worker, as duas conexões vão no `.env.production.local`, que só os comandos `*:production` leem; o resto (`SOURCE_*`, `GOOGLE_SHEETS_*`, `REVIEW_SHEET_*`) continua no `.env.local`:

```bash
npm run migrations:up:production                # antes do primeiro uso e a cada migration nova
npm run worker:production                       # fica ligado: lê quando pedirem na tela e às 3h
npm run users:grant:production -- <usuario>     # administrador em produção
```

## Testes

Só testes de integração: Postgres de verdade em Docker, Next rodando e chamadas HTTP reais.

```bash
npm test                                                 # todas as suítes
npm test -- tests/integration/api/v1/status/get.test.js  # uma suíte
```

Os testes usam um banco próprio (`local_test_db`) e o `.env.test`, nunca o `.env.local`. O sistema de origem é um servidor falso (`tests/fake-source.js`) em `127.0.0.1:4010`, e o Google, outro (`tests/fake-google.js`) em `127.0.0.1:4020`. Os emails vão para o Mailpit, e os testes os leem pela API dele. Pare o `npm run dev` antes do `npm test`: os dois usam a porta 3000.

## Qualidade

- `npm run lint` roda Prettier, ESLint e secretlint; `npm run lint:prettier:fix` formata.
- Commits seguem Conventional Commits: use `npm run commit`.
- No commit, o husky roda o lint-staged e o commitlint. No GitHub Actions, cada verificação é um job separado.
