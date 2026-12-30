# terene

Automação da conferência de contratos: coleta os dados e gera os resumos.

## Requisitos

- Node.js 26, fixado em `engines` do `package.json`, que o CI lê; o `.nvmrc` tem a mesma versão: rode `nvm use`
- Docker com Docker Compose

## Como rodar

```bash
nvm use
npm install
npm run dev  # sobe o Postgres, roda as migrations e liga o Next (http://localhost:3000) e o worker
```

`npm run worker` liga só o worker. `npm run services:stop` para o Postgres e `npm run services:down` remove o container; os dados ficam no volume `terene_database` (para apagar: `docker volume rm terene_database`).

## Contas e permissões

Toda tela e toda rota da API pedem login, menos as de criar conta, entrar, ativar e trocar a senha esquecida, e o `GET /api/v1/status` (sem a versão do banco).

1. Em `/cadastro`, a pessoa escolhe um nome de usuário e informa o email da empresa e uma senha. Só entram emails dos domínios de `AUTH_ALLOWED_EMAIL_DOMAINS`, no `.env.local` e separados por vírgula; sem ele, o cadastro fica fechado. Nem a tela nem as mensagens de erro dizem quais são os domínios, para não contar a quem chega de fora de quem é o app.
2. O Terene manda um link de ativação, que vale 24 horas e funciona uma vez. A tela do link pede a senha escolhida no cadastro: quem cadastra o email de outra pessoa não consegue que ela ative a conta só clicando no link. Quem tenta entrar antes de ativar recebe um link novo, até 3 por hora. Uma conta que ninguém ativou em 7 dias devolve o email e o nome de usuário para um cadastro novo.
3. Com a conta ativada, a pessoa entra em `/login`, mas ainda não vê nenhuma cidade: um administrador libera na tela de usuários (`/usuarios`) as cidades que ela confere e diz se ela pode buscar e se vê os atendentes. A sessão fica num cookie HttpOnly e dura 30 dias desde o último uso; o banco guarda só o hash do token.
4. Quem esqueceu a senha clica em "Esqueci a senha" no login (`/recuperar-senha`) e recebe um link que vale 1 hora e funciona uma vez. A senha nova encerra todas as sessões da conta e faz os outros links pararem de valer. A resposta é a mesma para um email com ou sem conta; um email da empresa sem conta recebe um aviso de que não há conta, com o link do cadastro. O banco guarda só o hash do token do link.
5. Para mudar o próprio email ou a própria senha pela API (`PATCH /api/v1/users/<usuario>`), a conta manda também a senha atual, em `current_password`: uma sessão aberta num computador destravado não basta para tomar a conta. A senha atual errada responde 403, sem encerrar a sessão, e conta como login errado do email. Quem administra as contas muda a de outra pessoa sem a senha dela.

Na tela de usuários, o administrador escolhe para cada conta:

- **Cidades**: o que ela vê no resumo, nos contratos e nas leituras. "Todas" inclui as cidades que entrarem depois em `SOURCE_CITIES`; uma lista vale só para aquelas. De uma cidade que não vê, a leitura mostra só que ela existe, sem nome nem números, e o "Atualizar" responde que o contrato não existe. Os contadores do chat e da verificação de assinaturas somam só as cidades dela: cada leitura e cada verificação os guardam cidade por cidade. As leituras e verificações anteriores a essa contagem não mostram contadores a quem vê só algumas cidades.
- **Pode buscar**: Ler agora, Atualizar, Atualizar fila e Verificar assinaturas, que consultam o sistema de origem de novo (`create:reading`, `create:contract_refresh` e `create:signature_sweep`). Sem isso, a conta só vê o que as leituras já gravaram, e os botões somem.
- **Vê atendentes**: o atendente de cada contrato, na lista de contratos (coluna e busca), nos relatórios (o "Por atendente" do resumo e a coluna das listas de cada corretor) e no que se baixa deles, PDF e imagem (`read:reviewer`). Sem isso, o servidor nem manda o nome do atendente, e a imagem do resumo de um dia mostra os corretores no lugar. Serve para um gerente de filial ou supervisor de vendas ver os contratos sem saber quem está com cada um. Conta nova começa sem; administrador sempre vê, e a tela não deixa tirar.

A mudança vale a partir do próximo clique da conta, sem precisar entrar de novo. As contas ativadas antes da tela de usuários continuaram vendo todas as cidades e podendo buscar, e as ativadas antes do "Vê atendentes" continuaram vendo os atendentes.

O que é de administrador se dá no servidor, a uma conta já ativada:

```bash
npm run users:grant -- <usuario>                               # todas as permissões de administrador
npm run users:grant -- <usuario> --feature read:migration  # só uma (repita --feature para mais)
npm run users:grant -- <usuario> --revoke                      # tira as de administrador
```

| Permissão                            | Para quê                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `read:migration`, `create:migration` | Ver e rodar as migrations pela API                                                                               |
| `read:status:all`                    | Ver a versão do banco no status                                                                                  |
| `update:user:others`                 | Mudar a conta de outra pessoa, como a senha de quem esqueceu (`PATCH /api/v1/users/<usuario>`)                   |
| `read:user:others`                   | Abrir a tela de usuários e listar as contas, com o email (`GET /api/v1/users`)                                   |
| `update:user:permissions`            | Mudar as cidades, o "Pode buscar" e o "Vê atendentes" de uma conta (`PATCH /api/v1/users/<usuario>/permissions`) |
| `read:audit`, `create:audit_run`     | Abrir a página do bot de conferência e pedir uma rodada da auditoria                                             |

Mudar contratos no sistema de origem (`create:contract_action`, veja "Ações no contrato") não vem com as de administrador: é dado a uma conta de cada vez, pelo nome, com `npm run users:grant -- <usuario> --feature create:contract_action`, e tirado com o mesmo comando e `--revoke`.

As permissões de cada tipo de conta ficam em `models/authorization.js`.

Login, cadastro e troca de senha têm limite de tentativas, contadas por email e pelo endereço de onde vêm (`models/rate-limit.js`):

| Ação                  | Conta                                        | Por email | Por endereço | Janela     |
| --------------------- | -------------------------------------------- | --------- | ------------ | ---------- |
| Login                 | só as que falham; a senha certa zera o email | 5         | 20           | 15 minutos |
| Cadastro              | todas, porque cada conta nova manda um email | 3         | 20           | 1 hora     |
| Troca de senha        | todas, porque cada pedido manda um email     | 3         | 20           | 1 hora     |
| Novo link de ativação | cada login certo de conta ainda não ativada  | 3         | —            | 1 hora     |

Passado o limite, a resposta é 429 com o tempo de espera, e nem a senha certa entra. Um email sem conta conta igual, para o limite não dizer quais existem. A tentativa conta antes de a senha ser conferida, e as que chegam juntas para o mesmo email ou endereço esperam umas pelas outras: uma rajada de pedidos ao mesmo tempo não passa do limite. O endereço é o primeiro do `x-forwarded-for`, que a Vercel escreve ela mesma; um IPv6 conta pela sua rede /64. O banco guarda só o SHA-256 de cada email e endereço, e apaga as tentativas com mais de um dia.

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
SOURCE_CITIES=...  # as cidades lidas; veja abaixo
SOURCE_LAUNCH_DATES=...  # opcional: o dia do lançamento de cada cidade, onde os relatórios começam
SOURCE_IGNORED_BROKERS=...  # opcional: os corretores de vendas de teste ou internas, que ficam de fora
SOURCE_DISTRIBUTION_EXCLUDED=...  # opcional: os assistentes a quem o "Distribuir" nunca manda contrato
```

O perfil é um JSON no formato de `tests/fake-source.profile.json`, o perfil do sistema falso dos testes.

`SOURCE_CITIES` diz quais cidades o Terene lê: os códigos delas no sistema de origem, separados por vírgula. Para ler só alguns empreendimentos de uma cidade, os códigos deles vêm depois de `:`, separados por `+`. Com `10,20:7+8`, entram a cidade 10 inteira e, da cidade 20, só os empreendimentos 7 e 8. O nome de cada cidade vem da própria lista.

`SOURCE_LAUNCH_DATES`, opcional, diz em que dia começou o lançamento de cada cidade: o código, `:` e a data, separados por vírgula (`10:2026-12-01,20:2026-11-24`). A leitura guarda a data junto da cidade, e os relatórios contam só os contratos enviados a partir dela (dia de Brasília). A página inicial e a lista de contratos continuam com todos. Uma cidade sem data entra inteira nos relatórios, e uma data nova vale a partir da próxima leitura.

`SOURCE_IGNORED_BROKERS`, opcional, tem os nomes dos corretores cujos contratos o Terene ignora, separados por vírgula (`Nome Um,Nome Dois`): quem faz venda de teste no sistema de origem ou venda interna. O contrato de um deles não é gravado, não entra em lista, relatório, contador nem auditoria, e o chat e as assinaturas dele não são lidos. Vale o nome sem acento nem maiúscula, e as palavras dele têm de aparecer juntas e inteiras no nome do corretor: `Ana Souza` tira "ANA SOUZA LIMA" e "Maria Ana Souza", e deixa "Ana Lima Souza" e "Mariana Souza". Um contrato gravado antes sai das telas na leitura seguinte. Os nomes ficam só no `.env.local`.

Na página, "Ler agora" põe uma leitura na fila. O worker entra com a conta do robô e lê a lista de cada cidade, uma depois da outra, página a página. Uma passada pela lista vale quando está completa: nenhum contrato veio repetido e todas as páginas disseram o mesmo total. Se ela traz menos contratos do que a última leitura tinha da cidade, só uma segunda passada igual confirma que eles saíram mesmo (no máximo 4 passadas por cidade). Os contratos dos empreendimentos que ficam de fora são lidos para conferir a passada e descartados. Se uma cidade não fecha, a leitura não grava nada e a tela continua com a última completa. Quando todas fecham, o worker grava os contratos, o histórico de status e os totais por cidade e empreendimento. A leitura fica pronta aí, e o worker segue lendo o chat dos contratos com pendência (veja abaixo).

### Leitura da madrugada

Durante o dia, as leituras são pedidas na tela. Às 3h (horário de Brasília) o próprio worker pede uma leitura e, quando ela termina (lista e chats), uma varredura das assinaturas, que termina guardando o parecer do bot. Nenhum cadastro é lido de madrugada: a [auditoria](#auditoria-dos-cadastros) só roda quando alguém pede. Se o perfil tiver `registration`, a leitura e a varredura das 3h olham também o chat e as assinaturas de todos os contratos em andamento ("Em conferência", "Aguardando conferência" e os outros que ainda não foram aprovados), que o parecer do bot usa; durante o dia, uma leitura ou verificação pedida na tela lê o mesmo de sempre. Para isso o worker precisa estar ligado nessa hora. `NIGHTLY_REFRESH_CRON` muda o horário, em formato cron (padrão: `0 3 * * *`), e vazio desliga.

A lista de contratos e a de pedidos de assinatura são lidas inteiras toda noite. O chat e o detalhe da assinatura, um pedido por contrato, não: quanto mais tempo um contrato está parado (sem mudar de status, sem mensagem no chat e sem assinatura nova), menor a chance de uma noite trazer algo novo dele.

| Parado há       | O chat e a assinatura são lidos |
| --------------- | ------------------------------- |
| Menos de 3 dias | Toda noite                      |
| 3 a 14 dias     | A cada 2 noites                 |
| 14 a 21 dias    | A cada 3 noites                 |
| 21 dias ou mais | Uma vez por semana              |

- Cada contrato tem a sua noite, pelo código, para todas as rodadas pesarem o mesmo. Uma noite perdida (o computador desligado) faz o contrato ser lido na seguinte.
- O que é novo é lido sempre: o contrato nunca lido, o que mudou de status depois da última vez, o recusado, o pedido de assinatura que tomou o lugar de outro. E a novidade põe o contrato de volta em toda noite.
- "Em conferência", "Aguardando conferência" e os outros status em que a tela não mostra a pendência têm o chat lido quando mudam de status ou uma vez por semana: o pedido de um conferente vem com a mudança de status. O contrato que o bot diz que pode ser aprovado é a exceção: o chat dele é lido toda noite, porque um pedido perdido ali é o erro que mais custa.

`STILL_CONTRACT_NIGHTS` muda a espera mais longa (7 noites, uma semana), e 1 lê tudo toda noite. O valor tem de ser o mesmo no worker e no app: o app usa a mesma conta para dizer se o que foi lido dias atrás ainda vale no parecer do bot. O que se pede na tela não segue essa conta: "Verificar assinaturas" lê todos os pedidos abertos, e o "Atualizar", o menu e o bot leem o contrato deles na hora.

### Ritmo e limites do dia

O Terene pesa no sistema de origem como uma pessoa usando-o: o worker manda um pedido de cada vez, venha ele da leitura, da varredura, da auditoria, do bot ou do "Atualizar", e espera 5 segundos entre o fim de um e o começo do próximo. Os pedidos de trabalhos diferentes esperam a vez uns dos outros, por isso o "Atualizar" e o menu levam meio minuto ou mais, e a rodada da madrugada, uma hora ou duas. `SOURCE_PAUSE_MS` muda os 5 segundos (5000). Para pesar ainda menos, `READING_CHATS=night` deixa os chats só na leitura da madrugada, e `READING_CHATS=off` os tira de todas (veja [Pendências](#pendências)).

Os dois pedidos que mais pesam têm um limite por dia (horário de Brasília), contado no banco:

- **Detalhe de um pedido de assinatura**: 300 por dia. É o pedido mais demorado, porque o sistema de origem consulta o serviço de assinatura na hora. `SIGNATURE_DETAIL_DAILY_LIMIT` muda o limite.
- **Consultas de cadastro** (a busca da pessoa, o cadastro e a lista de anexos): 400 por dia. `REGISTRATION_DAILY_LIMIT` muda o limite.

As varreduras e as rodadas da auditoria usam no máximo 80% de cada limite (240 e 320). Os que ficam de fora são os primeiros da rodada seguinte (na auditoria, só até a meia-noite: ela lê os aprovados do dia), e o resto do dia fica para um contrato de cada vez: o "Atualizar", o menu e o bot. Passado o limite, o contrato fica com o que foi lido por último, com o aviso ao lado. Vazio, cada variável tira o limite. A tela de status mostra quanto de cada limite já foi usado no dia.

### Rodada do lançamento

Durante o lançamento de uma cidade a equipe aprova centenas de contratos por dia, e uma leitura por noite é pouco. A cada meia hora, das 7h às 21h30 (horário de Brasília), o worker lê de novo só as cidades em lançamento: as de `SOURCE_LAUNCH_DATES` cujo lançamento começou há menos de 8 dias, contando o dia do lançamento (`LAUNCH_ROUND_DAYS` muda os 8). `LAUNCH_ROUND_CITIES` (`10,20`, opcional) deixa só essas cidades entre as que estão em lançamento. Cada rodada é uma leitura dessas cidades (a lista e o chat dos contratos com pendência, como o "Ler agora") e, depois dela, uma varredura das assinaturas delas. Com o cadastro no perfil (`registration`), a rodada lê também o chat e as assinaturas de todos os contratos em andamento dessas cidades, como a rodada da noite, e guarda depois o parecer do bot de cada contrato em andamento. As outras cidades entram na leitura nova como a leitura anterior as viu, e cada cidade guarda a hora em que foi lida: o "Posição de" das telas e dos relatórios é a hora da cidade escolhida, ou a mais antiga das cidades da conta. Sem cidade em lançamento, ou com uma leitura ou varredura ainda em andamento, a rodada daquela hora não faz nada. `LAUNCH_ROUND_CRON` muda os horários, em formato cron (padrão: `0,30 7-21 * * *`), e vazio desliga.

### Atualizar um contrato

Cada linha de `/contratos` tem o botão "Atualizar", que lê de novo só aquele contrato em poucos segundos: busca o contrato pelo código na lista do sistema de origem e lê o chat e o pedido de assinatura dele, em qualquer status em andamento ou aprovado (a leitura geral lê o chat só dos com pendência). Os outros contratos ficam como a última leitura viu. Se o status mudou, a tela avisa ("passou de Com pendência para Aprovado") e a mudança entra no histórico. A busca usa o campo `{search}` do corpo de `contractList` e de `signatureList` no perfil.

Nas abas Aguardando conferência e Em conferência, o botão "Atualizar fila" lê de novo só os contratos desses dois status, da cidade escolhida ou de todas as da conta, sem passar pelos outros:

- A busca da lista do sistema de origem aceita o nome do status, então uma cidade custa um pedido por status quando a fila cabe numa página. O texto de cada busca fica no perfil, em `contractList.statusSearch` (`awaiting` e `in_review`); sem ele, a atualização falha dizendo o que falta.
- Os contratos que saíram da fila desde a última leitura são lidos de novo pelo código, para não ficarem na aba errada. Quando são mais do que as páginas da lista da cidade, uma passada pela lista toma o lugar dessas buscas. O que não está mais na lista do sistema de origem sai das telas até uma leitura o ver de novo.
- Os chats e as assinaturas ficam para as leituras e varreduras, e o resto dos contratos continua como a última leitura viu. O topo da página mostra as duas horas: "Posição de 15/12 às 03h10 · fila de 15/12 às 14h32".
- Cada cidade é gravada assim que é lida (`review_queue_refreshes`): se o sistema de origem parar de responder no meio, as cidades já lidas ficam. Com uma leitura de todos os contratos em andamento, a atualização é recusada, porque a leitura já traz a fila.

O worker só faz o mesmo sozinho quando `REVIEW_QUEUE_CRON` dá os horários, em formato cron e no horário de Brasília (`15 8-18 * * 1-5` é de hora em hora, das 8h15 às 18h15, de segunda a sexta). Sem a variável, ou com ela vazia, a fila só é lida a pedido: pelo botão, por uma distribuição ou pelo bot, para o sistema de origem não receber pedido que ninguém usa. A rodada lê a fila de todas as cidades de `SOURCE_CITIES`, e de nenhuma outra. Um horário é pulado nos feriados nacionais (`models/calendar.js`; Carnaval, Corpus Christi e feriados de cidade não contam), com o worker parado, com uma leitura ou outra atualização da fila em andamento, antes da primeira leitura e enquanto o perfil não tiver `contractList.statusSearch`; o log do worker diz qual foi o motivo.

Nessas duas abas, os contratos de cada empreendimento vêm do enviado há mais tempo para o mais novo, com há quantos dias cada um espera.

### Ações no contrato

É a única parte do Terene que muda o sistema de origem, e fica **desligada**. Para ligar, são precisas as quatro coisas:

1. `SOURCE_WRITES=on` no ambiente do worker. Sem isso, a ação termina recusada antes de o worker entrar no sistema de origem.
2. `SOURCE_MENU_WRITES=on` no ambiente do worker, só para as ações pedidas pelo menu do contrato. Sem isso elas terminam recusadas do mesmo jeito, e o "Distribuir" e o atendimento do bot continuam valendo: dá para deixar a escrita só com os dois.
3. A seção `writes` no perfil, com as chamadas de cada ação (o formato está em `tests/fake-source.profile.json`). Essas chamadas têm uma lista de caminhos só delas, que as leituras não usam. Uma ação sem a sua chamada no perfil termina recusada.
4. A permissão `create:contract_action` na conta de quem clica (veja "Contas e permissões"). Para direcionar um atendimento, a conta precisa também ver os atendentes ("Vê atendentes"). Com "pode buscar", abrir o menu lê o contrato de novo.

Quem tem a permissão vê, ao lado do "Atualizar" de cada contrato em andamento ou aprovado, o botão de três pontinhos. Ele abre o menu do contrato. O menu mostra na hora o que a última leitura viu e lê o contrato de novo, como o "Atualizar": o status, o chat, o pedido de assinatura e, num Aguardando conferência ou num Em conferência, quem pode receber o contrato. Cada ação aparece com uma linha que diz o que ela faz ou por que não vale agora; uma que o worker não pode escrever (escrita desligada, ações do menu desligadas, ou sem a chamada no perfil) aparece apagada, com esse motivo:

- **Direcionar atendimento**, nos Aguardando conferência e nos Em conferência: o contrato vai para o assistente escolhido, da lista do grupo de conferência da cidade (os outros perfis da lista, como corretores, ficam de fora; da lista só o código, o nome e se a pessoa está online, na tabela `source_attendants`). Num Em conferência a linha diz com quem o contrato está, e tirá-lo dessa pessoa pede uma segunda confirmação, numa caixa da janela.
- **Devolver para a fila**, nos Em conferência: o contrato volta para Aguardando conferência, sem atendente, com a mesma segunda confirmação. Precisa de `writes.release` no perfil e, como o direcionar, de uma conta que vê os atendentes. Nos Com pendência, este item e o de direcionar aparecem apagados, com o motivo.
- **Aprovar**, nos em andamento e nos aprovados com pendência, só depois da assinatura do corretor e do comprador. Sem elas, o item fica apagado com o que falta.
- **Aprovar com pendência**, nos em andamento, com o que o chat diz que está em aberto numa linha. Na confirmação, "Depois, mandar para assinatura" põe na fila, quando a aprovação termina, o pedido de assinatura como uma ação à parte.
- **Integrar com o ERP**, nos aprovados e nos aprovados com pendência sem integração ativa (`writes.integrate` no perfil). O envio pode levar alguns minutos, e a linha do contrato mostra o andamento. Se o contrato já estava no ERP, de um envio anterior que passou do tempo, só o vínculo é registrado, e a tela diz "Já existia no ERP" (o trecho da resposta que diz isso fica em `writes.integrate.existed`). Um contrato de integração desfeita pede uma segunda confirmação. Sem resposta a tempo, a ação termina com falha, avisando que o envio pode ainda estar em andamento, e nunca é mandada de novo sozinha.
- **Enviar para assinatura**, nos aprovados e nos aprovados com pendência que nunca foram para assinatura. O worker procura o único documento da venda que aceita assinatura digital e os signatários que o próprio sistema marca, todos eles, confere que todos têm e-mail e manda o pedido com as ordens deles em ordem crescente (corretor, comprador, testemunha, vendedora, anexo).
- **Cancelar assinatura**, em qualquer contrato com pedido de assinatura, assinado ou não. A confirmação diz como o pedido está.

Para quem vê o bot de conferência (os administradores, enquanto ele está em sombra), o menu de um contrato em andamento mostra também o parecer do bot, acima das ações, com os primeiros motivos. Abrir o menu manda o contrato para a fila do bot, que lê de novo o contrato e o cadastro do cliente, com os anexos, como o "Conferir" da página do bot. Um contrato que o bot conferiu nos últimos 10 minutos não volta para a fila. Enquanto o bot confere, o parecer é o da última auditoria do cadastro, com o chat e a assinatura que o menu acabou de ler. O parecer não muda nenhuma ação do menu.

Cada clique abre uma confirmação. Confirmada, a ação (`contract_actions`) vai para a fila `contract-actions`, uma de cada vez. O worker:

1. lê o contrato de novo, como o "Atualizar";
2. recusa se o status mudou desde que a tela foi aberta, se a ação não vale mais, se o assistente escolhido saiu da lista, se o contrato em conferência passou para outra pessoa, se o pedido de assinatura mudou ou se a integração com o ERP não está mais como a tela mostrou;
3. escreve **uma vez**, nunca repetida, nem depois de um erro de rede: a ação guarda a hora da escrita antes de mandá-la;
4. lê o contrato outra vez, para dizer se a mudança aparece.

A ação termina feita, recusada (nada mudou) ou com falha, com o motivo na tela. O pedido de assinatura não guarda nome nem e-mail dos signatários, só a ordem de cada um.

#### Distribuir

Na aba Aguardando conferência, quem tem a permissão e vê os atendentes tem o botão **Distribuir**: os contratos aguardando conferência vão para os assistentes que a pessoa marcar, um "Direcionar atendimento" por contrato. Ele não pede `SOURCE_MENU_WRITES`: basta a escrita ligada, a chamada no perfil e a permissão. Com uma cidade escolhida na página, são os dela (ou só os do empreendimento escolhido). Sem cidade escolhida, são os de todas as cidades da conta, e a janela tem uma caixa por cidade para deixar alguma de fora.

Antes de mostrar a divisão, a janela manda o worker ler tudo de novo (`POST /api/v1/review-queue-refreshes` com `for_distribution`), a não ser que isso tenha sido feito há menos de 2 minutos; se não der, avisa e mostra os contratos da última posição. Com a escrita ligada no worker, são lidos:

- a fila das cidades da distribuição, como no "Atualizar fila", e, em cada uma com contrato aguardando, quem pode receber;
- os contratos em conferência das outras cidades de `SOURCE_CITIES`, porque o limite do sistema de origem é um só para todas. De uma cidade que a conta não vê, só entra na tela o total de cada pessoa. Uma cidade fora de `SOURCE_CITIES` não é lida nem contada;
- uma vez, com `writes.assign.limits` no perfil, o limite de contratos em conferência de cada pessoa (o dela, ou o geral) e as equipes de conferência em que ela está. Do registro de cada pessoa que o sistema de origem manda, só o código, o limite e o nome da equipe ficam.

A lista mostra cada assistente uma vez, com quantos contratos ele tem em conferência, o limite, quantos vai receber e, com várias cidades, de quais. Os contratos de cada um são contados pelo código dele no sistema de origem, que `contractList.fields.reviewerCode` do perfil diz onde está: duas contas com o mesmo nome não se misturam. Sem esse campo, a conta é pelo nome. Um contrato que está sendo direcionado a alguém já conta como dele. Dá para marcar um a um ou uma equipe inteira; ninguém vem marcado.

Só recebe quem está online, como na atribuição do próprio sistema de origem, e conferindo: quem está offline, ou foi marcado como quem não está conferindo, aparece no fim da lista, sem poder ser marcado. Um administrador diz na própria janela que alguém não está conferindo, e a pessoa fica fora das distribuições de todas as cidades até ser marcada de volta (`PATCH /api/v1/attendants/<código>`, permissão `update:attendant`, tabela `attendants_not_reviewing`), sem mexer no worker. `SOURCE_DISTRIBUTION_EXCLUDED`, opcional, no ambiente do worker, tem os nomes de quem uma distribuição nunca manda contrato, separados por vírgula e comparados como os de `SOURCE_IGNORED_BROKERS`; essas pessoas nem aparecem na janela. Tanto elas quanto quem não está conferindo continuam podendo receber um contrato pelo "Direcionar atendimento" do menu.

A divisão é sempre a mesma: o contrato enviado há mais tempo vai primeiro, seja de que cidade for, para quem tem menos contratos em conferência, contando os que acabou de receber, entre quem está na lista da cidade dele. Ninguém passa do limite, que é um só para todas as cidades. No empate, quem recebeu menos nesta distribuição, depois pelo nome. O que ninguém pode receber continua em Aguardando, e a janela diz quantos e por quê. No máximo 200 contratos por distribuição.

Um contrato que estava em conferência com alguém e voltou para a fila não vai de novo sozinho para a mesma pessoa. A janela e a coluna Atendente da aba Aguardando conferência dizem com quem ele estava. Isso fica no contrato (`returned_from`) enquanto ele aguarda, e vale para as voltas que o Terene viu: um contrato que foi e voltou entre duas leituras não conta.

Confirmada, a distribuição (`contract_distributions`) põe cada contrato na fila `contract-actions` como uma ação à parte, com as mesmas regras: um de cada vez, o contrato lido de novo antes, uma escrita só e a leitura depois. A tela acompanha e, no fim, lê a fila das cidades de novo (para quem pode buscar) e diz quantos cada pessoa recebeu, o que não foi, o que ficou sem vaga e o que já voltou para a fila. O limite que o sistema de origem conta é o que vale: se ele recusa um contrato, só aquele termina com falha e os outros seguem. Antes de cada escrita o worker lê de novo quem pode receber: o contrato de quem ficou offline ou foi marcado como quem não está conferindo depois da divisão é recusado e continua em Aguardando. Uma cidade tem uma distribuição de cada vez, e um contrato que já tem uma ação em andamento fica de fora. A distribuição não tira contrato de quem já está conferindo e nunca roda sozinha.

## Contratos por status

Na página inicial, cada status de cada empreendimento abre a página `/contratos`, com os contratos daquele status: o código do contrato no sistema de origem (para buscar por ele lá), o identificador ("QD 150 LT 048"), corretor e atendente, por quadra e lote. O nome do cliente e os outros dados pessoais ficam fora da lista.

Com mais de uma cidade, as duas páginas têm a lista suspensa "Cidade" ao lado do título (`?cidade=` no endereço), e escolher uma cidade deixa só os empreendimentos dela. Sem cidade escolhida, cada empreendimento aparece com o nome da sua cidade.

A lista de contratos vem agrupada por empreendimento, com quantos contratos cada um tem. O empreendimento também é escolhido numa lista suspensa, e os status são abas. Os relatórios e a página do bot têm as mesmas duas listas, no mesmo lugar. Numa tela pequena, cada contrato vira um cartão.

A lista de contratos tem um campo de busca, como o da conferência do sistema de origem. Ele filtra enquanto se digita e acha a palavra em qualquer coluna: código, cidade, empreendimento, identificador, corretor, atendente, pendência e assinatura.

- Maiúsculas e acentos não importam ("lucia" acha "Lúcia").
- Com mais de uma palavra, todas precisam estar no contrato ("ana 74").
- "QD 74" e "LT 8" acham exatamente aquela quadra e lote, com ou sem os zeros da lista.
- A busca fica no endereço (`?busca=`) e continua valendo quando se troca de filtro. Os números dos chips continuam sendo os da lista inteira, e o título da lista diz quantos a busca achou ("4 de 120 contratos").

Nos aprovados (Aprovado e Aprovado com pendência) e em Com pendência, a lista mostra também como estão as assinaturas, com filtros, só os que têm contratos: falta o corretor, falta o comprador, só falta a empresa, assinados e sem verificação. "Verificar assinaturas" põe na fila uma varredura, que o worker faz em duas etapas, só leitura:

1. Lê a lista de pedidos de assinatura do sistema de origem (uma consulta paginada para todos os contratos). Ela já diz quais contratos foram finalizados e quais nunca foram enviados.
2. Lê o detalhe de cada pedido aberto, um de cada vez, e grava cada contrato assim que o detalhe chega. Para na parte das varreduras no limite do dia (veja [Ritmo e limites do dia](#ritmo-e-limites-do-dia)): o que fica de fora guarda o que mostrou antes e é o primeiro da próxima varredura. Do detalhe, só sai o lado de cada signatário (corretor, comprador, empresa) e se ele assinou; nomes, e-mails e telefones ficam para trás. O serviço de assinatura segue a ordem da estrutura de assinatura: o corretor, depois os compradores e cônjuges, depois a empresa (testemunha, vendedora e a segunda testemunha). Por isso, se algum comprador já assinou, o corretor conta como assinado, e se alguém da empresa já assinou, os compradores também contam, mesmo que o pedido mostre alguém como "Não encontrado" ou "Aguardando": quando o link não chega a uma pessoa, a equipe corrige o contato ou marca a assinatura direto no serviço de assinatura, e o pedido continua desatualizado.

Assinatura não se desfaz, então um pedido em que o corretor e o comprador já assinaram não é lido de novo enquanto não mudar. As varreduras leem só os que ainda esperam o corretor ou o comprador, primeiro os nunca lidos e depois os lidos há mais tempo. Se o worker for desligado no meio, o que já foi lido fica salvo e a próxima varredura continua dali.

As consultas de assinatura ficam no mesmo perfil do sistema de origem (`signatureList` e `signatureDetail`, veja `tests/fake-source.profile.json`).

A lista de pedidos de assinatura diz também se cada contrato foi integrado com o ERP, e a varredura guarda isso logo na primeira etapa, sem nenhum pedido a mais: sem integração (nunca mandado), integrado ou integração desfeita (todas as que ele teve foram excluídas ou canceladas). O "Atualizar" de uma linha faz o mesmo com aquele contrato. Em Aprovado e Aprovado com pendência, a lista ganha então o filtro "Integração" (`?integracao=missing`), que mostra os que faltam seja qual for a assinatura, e a linha de cada um diz "Sem integração" ou "Integração desfeita". Muitos contratos só são integrados depois da aprovação, então um contrato visto sem integração antes de ser aprovado conta como ainda não verificado até a próxima varredura. No perfil, isso vem de `signatureList.integrations`; sem essa seção, o filtro não aparece.

### Pendências

Em Com pendência e Aprovado com pendência, a lista tem a coluna "Pendência", lida no chat de cada contrato, em linhas curtas, e a coluna "Última mensagem", com quem escreveu por último no chat e o dia. Cada solicitação de correção mostra o campo e o que o conferente pediu ("Estado civil: Anexar certidão de nascimento"); o resto vem resumido: "Corrigir: nome e CEP", "Falta: 4 itens", "Falta assinar: comprador". Com mais de três campos ou itens, a linha só conta ("11 campos de dados pessoais") e "ver itens" abre a lista inteira. Depois de cada leitura, o worker lê o histórico do chat desses contratos, um de cada vez, com a mesma consulta do painel do chat, mas sem marcar nada como lido. De cada chat fica:

- Da conferência automática, a última mensagem de estado, separada nas listas "Falta", "Corrigir" e "Falta assinar". Os cards que ela repete a cada rodada ficam de fora.
- Das pessoas, as solicitações de correção ainda abertas ou em andamento: o campo ("Dados pessoais › Estado civil") e a descrição que o conferente escreveu, cortada em 300 caracteres. Quando o mesmo campo é pedido de novo, vale o pedido mais novo.
- Quem escreveu por último e quando, sem o texto.

Fora da leitura da madrugada (a rodada do lançamento, o "Ler agora"), o chat lido há menos de 2 horas não é lido de novo enquanto o contrato tiver o mesmo status daquela leitura: o pedido de um conferente quase sempre vem com uma mudança de status, e é o chat que mais pesa no sistema de origem. O contrato que mudou de status, o que nunca teve o chat lido e o que teve o chat recusado são lidos sempre; a leitura da madrugada segue [outra conta](#leitura-da-madrugada); o "Atualizar" e o menu de ações leem o chat do contrato na hora. Esses chats saem do total da leitura, e o log do worker conta quantos ficaram de fora. `CHAT_KEPT_MINUTES` muda as 2 horas (120), e 0 lê todos os chats em toda leitura.

`READING_CHATS=night` deixa os chats só na leitura da madrugada, de todas as cidades, fora do horário comercial; as leituras do dia (o "Ler agora", a rodada do lançamento) só atualizam quantos contratos há em cada status, e cada contrato fica com a pendência que a madrugada leu. Assim o parecer do bot continua sabendo o que está aberto no chat de cada contrato, que ele dá por não lido quando passou a noite de ler de novo. `READING_CHATS=off` tira os chats de toda leitura, a da madrugada também, e cada contrato fica com a pendência lida por último; o que entrou em pendência depois mostra "Chat ainda não lido.". Com qualquer valor, o "Atualizar", o menu de ações e o bot continuam lendo o chat do contrato deles. Sem a variável, ou com `on`, toda leitura lê os chats; um valor que não seja `on` nem `night` os desliga.

Nada pessoal é guardado: nem o texto da conversa, nem o nome de quem falta assinar (só se é corretor ou comprador). O nome do cliente, números (CPF, RG, telefone, datas) e e-mails são mascarados nas listas da conferência automática e nas descrições das solicitações; uma descrição que era só uma data, um número ou o nome do cliente é descartada. Outros nomes escritos na descrição, como o de um cônjuge, não são reconhecidos. Se o sistema recusar um chat, fica o que foi visto na leitura anterior, com o aviso ao lado.

A consulta fica no perfil, em `chatHistory`, com os campos da solicitação em `request` (`field` e `description`) e o formato das mensagens da conferência automática em `automaticState`.

## Relatórios

A barra do topo tem o link dos relatórios (`/relatorios`), uma página com quatro abas, uma para cada relatório. Todas usam a última leitura, só das cidades que a conta vê, e têm os filtros de cidade e empreendimento. Cada cidade começa no dia do seu lançamento (`SOURCE_LAUNCH_DATES`): os contratos enviados antes ficam de fora. A cidade e o empreendimento escolhidos passam de uma aba para a outra. No PDF, as abas ficam de fora e o título é o do relatório. Os endereços antigos (`/relatorio`, `/pendencias` e `/assinaturas`) levam à aba.

- **Resumo** (`/relatorios`): os contratos por status, os envios dos últimos dias, e as tabelas por atendente e por corretor, com uma coluna para cada status. O filtro "Envio" (`?envio=2026-12-01`) deixa só os contratos enviados naquele dia (dia de Brasília).
- **Pendências por corretor** (`/relatorios/pendencias`): os contratos em Com pendência e Aprovado com pendência, divididos pelo que o chat diz que falta.
  - Os grupos são cadastro ou documento, só assinatura e nada em aberto no chat; se o chat ainda não foi lido, o contrato aparece como "Chat não lido".
  - A lista mostra cada corretor, do que tem mais contratos para o que tem menos, com a pendência mais antiga. Clicar no corretor mostra os contratos dele.
  - "Aberta há" conta os dias desde o pedido mais antigo ainda aberto no chat; os da conferência automática contam da última mensagem dela.
- **Aprovados sem assinatura** (`/relatorios/assinaturas`): os contratos em Aprovado e em Aprovado com pendência que ainda esperam a assinatura do corretor ou do comprador, pela última verificação de assinaturas. Só conta como pendência o contrato não enviado para assinatura ou em que o corretor ou o comprador não assinou; o que espera só a empresa já está assinado pelos dois.
  - Os cards dizem quantos faltam: o comprador (o corretor já assinou), os dois, ou o pedido de assinatura que nem foi enviado. Ao lado, os já assinados pelos dois, que esperam só a empresa ou estão finalizados.
  - A lista mostra cada corretor, do que tem mais contratos sem assinatura para o que tem menos, com quantos aprovados ele tem. Clicar no corretor mostra os contratos dele, com o status de cada um quando algum é Aprovado com pendência.
  - Os aprovados que a verificação ainda não leu, ou cujo pedido o sistema de origem recusou, ficam contados à parte.
- **Aprovados por dia** (`/relatorios/aprovados`): quantos contratos foram aprovados em cada dia (Aprovado e Aprovado com pendência), quantos já estão integrados com o ERP e, cidade por cidade, a lista dos que faltam, do aprovado há mais tempo para o mais novo, com a hora da aprovação e a situação da assinatura. O filtro "Aprovação" (`?dia=2026-12-01`) deixa só os aprovados naquele dia (dia de Brasília).
  - A hora da aprovação é desde quando o contrato está no status atual, como o sistema de origem diz (`contractList.fields.statusSince` no perfil). Um contrato aprovado com pendência que depois passa a Aprovado conta no dia da segunda aprovação. Sem essa hora, ele entra no total e em nenhum dia.
  - Os aprovados depois da última varredura ficam contados à parte, como ainda não verificados.

Cada tela tem dois botões:

- **Baixar PDF**: abre a impressão do navegador, já em A4 e sem os filtros e botões; é só escolher "Salvar como PDF". O PDF de pendências e o de aprovados sem assinatura trazem o resumo e, depois, os contratos de cada corretor numa folha só dele. No alto da folha vão o nome, quantos contratos, o empreendimento (quando ele tem um só) e quantos de cada tipo; a tabela começa pelas colunas da lista de contratos (Código, Identificador, Atendente) e termina nas do relatório. Dá para imprimir uma folha por corretor, e o "Baixar PDF do corretor", dentro de cada corretor, imprime só a folha dele, com o nome dele no arquivo.
- Nos relatórios, na tela, no PDF e na imagem, os nomes de corretores e atendentes saem como "Nome Sobrenome", mesmo quando o sistema de origem os escreve em maiúsculas. O empreendimento sai como está lá.
- **Baixar imagem** (menos em Aprovados por dia): baixa um PNG de 1080x1350, no formato dos posts que eram feitos à mão. A imagem vem de `/api/v1/report-images/summary`, `/api/v1/report-images/pendencies` e `/api/v1/report-images/signatures` (`city`, `development` e, no resumo, `day`). Ela é desenhada no servidor com o `next/og` e a fonte Inter (`@fontsource/inter`), que o `next.config.js` leva junto para a função na Vercel.

## Auditoria dos cadastros

A barra do topo tem, para administradores, o link do bot de conferência (`/bot`), que tem quatro abas: "Painel", "Conferir" (`/bot/conferir`), "Parecer" (`/bot/parecer`) e "Auditoria dos aprovados" (`/bot/auditoria`). O Terene lê o cadastro do cliente de cada contrato e diz o que falta nele. A aba da auditoria mostra só os aprovados: é o controle de qualidade da conferência, porque um achado num aprovado é algo que passou. Os achados dos contratos em andamento aparecem no parecer de cada um, na aba "Parecer".

"Auditar aprovados do dia" põe na fila uma rodada dos contratos aprovados hoje (dia de Brasília), de todas as cidades. A auditoria só roda por esse botão: nenhuma é automática. Para cada contrato, um de cada vez e com a pausa de `SOURCE_PAUSE_MS`, o worker:

1. Procura a pessoa pelo nome do cliente, exatamente como está no contrato, entre os clientes do vendedor do contrato; se não achar, entre os de todos. O contrato não traz o código do cliente. Sem ninguém com o nome ou com duas pessoas com o mesmo nome, o resultado é "Não deu para dizer", com o motivo.
2. Lê o cadastro e a lista de anexos da pessoa e, quando ela é casada ou tem união estável, os do cônjuge vinculado. Quando o cliente é uma empresa, lê os do representante legal vinculado.

Do cadastro só saem marcas, nunca um valor: qual campo obrigatório está em branco, se o endereço secundário está em branco, pela metade (e o que falta nele) ou igual ao principal, quantos contatos de referência há, se o e-mail tem formato de e-mail, quais documentos não estão anexados e, de cada campo comparado com os documentos, só se confere, se parece diferente ou se não deu para ler. CPF, RG, telefone, endereço e o endereço dos arquivos não são guardados nem escritos em log.

Os achados:

- **Cadastro incompleto**: campo obrigatório em branco; regime de bens (ou outro campo do casal) em branco; cônjuge não vinculado ou com campo em branco no cadastro dele; endereço secundário em branco, incompleto ou igual ao principal; menos contatos de referência que o mínimo. Contam como contato de referência os telefones do tipo de referência e, dos outros, todos menos um, que é o do próprio cliente.
- **Empresa (pessoa jurídica)**: o cadastro de uma empresa segue regras próprias, e nenhuma das de pessoa física (estado civil, certidões, nome da mãe...). Contam os campos obrigatórios da empresa, o representante legal vinculado, o endereço secundário, os contatos de referência, o formato do e-mail e os documentos da empresa: contrato social, documento de identidade do representante (também vale quando está no cadastro do próprio representante) e comprovante de endereço. Que o contrato social dê ao sócio poderes para comprar em nome da empresa não é conferido: poucos contratos sociais dizem isso com todas as letras.
- **Documento não anexado**: pelo tipo que cada anexo recebeu. Como as pessoas escolhem qualquer tipo para qualquer documento, a falta só é certa quando não sobra anexo: cada um é o documento de outra regra. Sobrando um (o segundo de um tipo, ou um de um tipo que nenhuma regra pede), o achado vira "Conferir nos anexos" e, sozinho, deixa o contrato em "Não deu para dizer". O documento do cônjuge também vale quando está no cadastro do próprio cônjuge, e o de uma empresa quando está no do representante, onde o perfil diz (`inSpouse`, `inRepresentative`). Quando o perfil diz como reconhecer cada documento, o worker lê os anexos para tirar a dúvida (veja "Leitura dos anexos").

- **Diferente no documento**: um campo do cadastro que um documento da própria pessoa mostra de outro jeito (veja "Comparar o cadastro com os documentos"). Nunca é certo: aparece como "Parece diferente no documento" e, sozinho, deixa o contrato em "Não deu para dizer", para uma pessoa olhar.

O que o cadastro tem de ter fica no perfil do sistema de origem, em `registration` (veja `tests/fake-source.profile.json`): os campos obrigatórios, os do casal e os do cônjuge, o endereço secundário, o mínimo de contatos e os documentos de cada estado civil e, em `registration.detail.company`, as regras de empresa. Um campo do endereço secundário com `label` (`{ "label": "CEP", "field": "..." }`) é dito pelo nome quando é o que falta. Mudar essa seção faz a auditoria recomeçar, menos as regras de empresa: o cadastro de uma empresa é lido de novo a cada rodada, e mudá-las não refaz o de ninguém mais. Sem ela, a rodada para logo, com o aviso de que o perfil não tem as consultas do cadastro.

A rodada lê só os contratos aprovados no dia em que foi pedida e que ainda estão aprovados (Aprovado ou Aprovado com pendência). A hora da aprovação é desde quando o contrato está no status, como o sistema de origem diz (`contractList.fields.statusSince` no perfil); sem ela, vale a hora em que o Terene viu o contrato mudar para aprovado. As aprovações chegam com as leituras e com o "Atualizar fila", que também roda de hora em hora: um contrato aprovado depois da última fica para a próxima vez que alguém clicar no botão.

- Clicar de novo no mesmo dia lê os que faltam, os aprovados depois da rodada anterior e os que tinham algo a corrigir ou não deram para dizer, porque o cadastro pode ter sido corrigido. Um cadastro lido depois da aprovação e sem achados não é lido de novo, a menos que as regras tenham mudado ou que o cliente seja uma empresa.
- O cadastro lido antes da aprovação, pelo bot, não entra na conta dos já auditados do dia: o que ele achou aparece na lista, com "antes da aprovação" ao lado da hora, e a rodada o lê de novo.
- Cada rodada lê no máximo `AUDIT_RUN_LIMIT` contratos (padrão: 500), e para antes, na parte da auditoria no limite do dia de consultas de cadastro (veja [Ritmo e limites do dia](#ritmo-e-limites-do-dia)): com cerca de 4 consultas por contrato, são uns 80 contratos por dia. A tela diz quantos ficaram de fora. O que não foi lido até a meia-noite não entra mais em rodada nenhuma.
- Se o sistema de origem recusar um cadastro, fica o que a auditoria viu antes, com o aviso ao lado; com 8 recusas seguidas a rodada para.

O cadastro de um contrato em andamento só é lido quando alguém manda o contrato para o bot, em "Conferir" ou abrindo o menu de ações ([Bot de conferência](#bot-de-conferência)).

### Leitura dos anexos

Um documento que falta pelo tipo dos anexos muitas vezes está lá: anexado com outro tipo, ou dentro de um arquivo com vários documentos. Para dizer, o worker lê os anexos da pessoa, um arquivo de cada vez, e para assim que acha tudo o que faltava. Só os contratos com documento faltando são lidos (todos, quando o perfil tem campos a comparar), e só no worker: as páginas do app não carregam o leitor. O que pode estar no cadastro do cônjuge ou do representante é procurado também nos anexos dele, depois dos do cliente.

A leitura acontece na máquina do worker e na memória: o arquivo não é gravado em disco nem mandado para outro serviço. Foto (JPEG, PNG) e PDF são lidos; de um PDF, o texto do próprio arquivo e, nas páginas escaneadas, o da imagem (`infra/documents.js`: `pdfjs-dist` desenha a página, `tesseract.js` lê, com o modelo de português que vem no pacote, e acerta o lado de uma foto tirada com o celular deitado). De um PDF com mais de 6 páginas são lidas as 4 primeiras e as 2 últimas. O texto lido não sai do conector: dele fica só qual documento cada página é.

No perfil, em `registration.attachments`:

- `file`: o campo com o endereço do arquivo (`url`) e os servidores de onde um arquivo pode ser lido (`hosts`), além do próprio sistema de origem. Um endereço de outro servidor não é lido. A sessão do robô não vai junto do pedido. Com `lastModified: true`, o servidor dos arquivos diz quando cada um foi enviado (cabeçalho `Last-Modified`): veja "Parecer do bot".
- `recognize`: as palavras de cada documento, em maiúsculas e sem acento. Uma página é do primeiro documento da lista que tiver pelo menos uma das palavras de `anyOf` e, somando as de `support`, `minimum` delas. A ordem importa: uma certidão também traz palavras de documento de identidade.

O que muda no achado:

- O documento foi reconhecido num anexo, qualquer que seja o tipo dele: não falta.
- Todos os anexos foram lidos por inteiro, cada página é outro documento, e o que falta não apareceu: "Falta anexar", com certeza.
- Um arquivo não pôde ser lido (outro formato, mais de 15 MB, fora dos servidores do perfil, mais de 90 segundos), uma página não foi reconhecida ou a pessoa tem mais de 12 anexos: continua "Conferir nos anexos".
- Um arquivo com mais de 6 páginas conta como lido quando o começo e o fim são do mesmo documento: um contrato social de 20 páginas não esconde um comprovante de endereço. Com pontas diferentes, ou uma que não foi reconhecida, continua "Conferir nos anexos".
- De quem é um documento de identidade, a leitura não diz: o documento do cônjuge continua como os tipos deixaram.

Com o modelo com visão ligado, o arquivo com uma página não reconhecida, ou o de mais de 6 páginas que as pontas não resolveram, ainda passa por ele antes de ficar em "Conferir nos anexos": veja abaixo. Os anexos do cônjuge e do representante só são lidos na máquina: o modelo não os vê.

Um anexo guardado com o tipo de outro documento aparece ao lado do contrato ("Anexo com o tipo trocado: comprovante de endereço, guardado como documento de identidade"), sem ser um achado, porque é comum. Só é dito dos arquivos lidos.

Se um documento está vencido ou ilegível, a leitura não diz: continua com os conferentes. Sem `file` ou sem `recognize` no perfil, nada é lido e a auditoria fica só com os tipos. Mudar essas duas partes do perfil não faz a auditoria recomeçar: os contratos com documento faltando já voltam a ser lidos.

Durante a leitura o worker usa perto de 1 GB de memória e, por contrato lido, de alguns segundos a um minuto.

### Comparar o cadastro com os documentos

Com `registration.detail.compare` no perfil, a auditoria põe campos do cadastro ao lado do que os documentos dizem (`infra/document-fields.js`). Cada campo tem `id`, `label`, `field`, `type` e `kinds`, os documentos em que ele aparece:

| `type`     | O que é                      | "Parece diferente" quando o documento mostra                   |
| ---------- | ---------------------------- | -------------------------------------------------------------- |
| `name`     | Nome da pessoa ou da empresa | O mesmo nome com uma palavra escrita de outro jeito            |
| `parent`   | Nome da mãe ou do pai        | O mesmo, a não ser que seja o nome de outra pessoa do cadastro |
| `number`   | RG, CNPJ                     | O número com um dígito trocado                                 |
| `taxpayer` | CPF                          | Outro CPF válido, que não é de ninguém do cadastro             |
| `date`     | Nascimento                   | A data com um dígito trocado, ou com o dia no lugar do mês     |
| `email`    | E-mail                       | O e-mail com até dois caracteres diferentes                    |

- A resposta de cada campo é uma só palavra: confere, parece diferente ou não deu para ler. Nenhum valor sai do conector. Um campo em branco não é comparado: já é um achado.
- A leitura local serve mais para confirmar do que para acusar: não achar um valor numa foto não diz nada, e fica como "Não deu para ler". Para "parece diferente", as palavras precisam ter sido lidas com certeza, numa página que o perfil reconhece e, nos números e nas datas, num documento que mostra o nome da pessoa.
- De uma empresa, `registration.detail.company.compare` tem os campos dela, e os de `detail.compare` valem para o representante. Os documentos dos dois são procurados nos dois cadastros. Os dados do cônjuge não são comparados.
- Com a comparação ligada, a auditoria lê os anexos de todos os contratos, até achar todos os campos, e demora mais: uns 5 segundos de pausa e o tempo da leitura por arquivo. Mudar `detail.compare` faz a auditoria recomeçar.

### Modelo com visão

Desligado por padrão. Com `DOCUMENT_VISION=on` no ambiente do worker, um arquivo em que alguma página ficou sem reconhecimento, ou com mais páginas do que o leitor local lê, é mostrado a um modelo com visão (`infra/vision.js`, a API da Anthropic pelo SDK oficial), que responde quais documentos o arquivo mostra. É o único ponto em que um arquivo de cliente sai da máquina, então:

- Vai só o arquivo, sem o nome do cliente nem dado do cadastro, e só enquanto o que falta não foi achado. Quando só falta um documento que o modelo não sabe dizer (de quem é uma identidade), nenhum arquivo é mostrado: a resposta não mudaria nada.
- A resposta é uma lista fechada de tipos de documento (identidade, CPF, comprovante de endereço, certidão de nascimento, certidão de casamento, averbação, pessoa jurídica, outro) e se alguma parte está ilegível. Nada do que está escrito no arquivo volta.
- Cada arquivo vai uma vez: a tabela `document_kinds` guarda o SHA-256 do arquivo e a resposta, e mais nada dele.
- Uma foto com mais de 2.576 pontos de lado é reduzida antes de ir. Um PDF vai como está e inteiro, até 20 páginas e 15 MB: acima disso não é mostrado e continua "Conferir nos anexos". O modelo local (abaixo) só vê os de até 6 páginas.
- Nada do arquivo nem da resposta vai para log. A rodada registra quantos arquivos foram mostrados e quantos tokens custaram.
- Depois de 3 arquivos seguidos sem resposta, o modelo fica de lado até o fim da rodada: um serviço fora do ar não segura a auditoria.
- `DOCUMENT_VISION_PROVIDER` só aceita `anthropic` (o padrão, sem a variável) ou `ollama`. Com qualquer outro valor nenhum arquivo é mostrado a modelo nenhum: um erro de digitação no nome do modelo local não manda arquivo para fora.

O que muda no achado:

- O modelo viu o documento que faltava: não falta.
- O modelo disse o que é cada parte de cada arquivo, e o que falta não está lá: "Falta anexar", com certeza.
- O modelo disse que algo está ilegível, não respondeu ou recusou: continua "Conferir nos anexos".
- De quem é um documento de identidade, o modelo também não diz.

A credencial vem do ambiente do worker (`ANTHROPIC_API_KEY`), nunca do código; sem ela, a rodada segue como se o modelo estivesse desligado. `DOCUMENT_VISION_MODEL` troca o modelo (padrão: `claude-opus-5-5`). Um pedido que o modelo recusa é tentado no modelo que o serviço indicar. Os arquivos são dados pessoais: antes de ligar, confira a política de retenção de dados da API para a sua organização.

#### Modelo local (Ollama), em sombra

Com `DOCUMENT_VISION=on` e `DOCUMENT_VISION_PROVIDER=ollama`, o arquivo vai para um modelo servido pelo Ollama nesta máquina, e nada sai dela. Um PDF é desenhado em imagens, uma página por pedido.

- **Sombra:** a resposta não muda achado nenhum. A auditoria só anota, em `facts.documents_suggested`, os documentos que faltam pelo tipo e que o modelo diz estarem anexados.
- `OLLAMA_URL` (padrão `http://127.0.0.1:11434`) só aceita esta máquina, e um modelo da nuvem do Ollama é recusado: pelo nome e, antes do primeiro arquivo de cada rodada, pelo que o próprio servidor diz do modelo (`/api/show`). Um modelo remoto com outro nome, ou que o servidor não tem, não recebe arquivo.
- As respostas ficam guardadas como `ollama:<modelo>`, à parte das do modelo de fora: uma resposta em sombra nunca é lida de volta como uma que vale. No serviço do Ollama, `OLLAMA_NO_CLOUD=1` desliga a nuvem de vez.
- `DOCUMENT_VISION_MODEL` troca o modelo (padrão `qwen3.5:9b`: 6,6 GB para baixar com `ollama pull`; numa placa de 8 GB, parte dele fica na RAM).

### Auditoria e conferentes

Nos contratos com o chat lido ("Com pendência" e "Aprovado com pendência"), a tela põe a auditoria ao lado do que os conferentes pedem, assunto por assunto. O assunto de cada pedido vem das palavras da descrição (`models/pendency-subject.js`), porque o campo em que o pedido foi aberto não diz: endereço secundário, contatos de referência, cônjuge, comprovante de endereço, certidão e estado civil, documento de identidade e, quando o cliente é uma empresa, contrato social.

- **Conferentes pedem**: contratos com pedido aberto sobre o assunto.
- **Auditoria também aponta**: desses, os que têm um achado da auditoria no mesmo assunto.
- **Só lendo o documento**: o pedido é sobre um documento que está anexado, mas vencido, ilegível ou diferente do cadastro. Pela lista de anexos a auditoria não tem como saber.
- **Só a auditoria aponta**: a auditoria tem certeza do achado e nenhum conferente pediu.

Entram só os contratos em que o cliente foi achado no cadastro.

A tela abre nos aprovados de hoje, com quantos deles já foram auditados; "Todos" mostra todos os aprovados, com o que as auditorias antigas acharam. Ela mostra os contratos por resultado (com achados, sem achados, não deu para dizer, ainda não auditado), quando cada cadastro foi lido, o que mais falta e, por atendente, quantos dos contratos auditados têm achados. As rotas são `POST` e `GET /api/v1/audit-runs`, `GET /api/v1/audit-runs/<id>` e `GET /api/v1/audits` (`city`, `development`, `scope`, `period`, que é `today` ou `all`, e `verdict`).

## Parecer do bot

A aba "Parecer" da página do bot (`/bot/parecer`) mostra o que o bot de conferência diz de cada contrato que ainda não foi aprovado, olhando o que um conferente olha. Ele junta o que o Terene já guarda, sem ler nada de novo do sistema de origem: os achados da auditoria do cadastro, o que o chat diz que está aberto e as assinaturas. O bot só diz: não aprova contrato e não escreve no sistema de origem.

| Parecer             | Quando                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pode aprovar        | Nada a corrigir no cadastro, lido há no máximo 2 dias, nenhum pedido aberto no chat e corretor e comprador assinaram                                                  |
| Só falta assinatura | O mesmo, menos a assinatura: falta, o pedido não foi enviado ou ninguém verificou ainda                                                                               |
| Conferir de novo    | Há pedido aberto no chat, mas a auditoria não acha mais o que ele pedia, ou entrou anexo novo depois dele; ou só falta ler de novo o cadastro, lido há mais de 2 dias |
| Tem pendência       | A auditoria tem certeza de um achado, ou há pedido aberto que ela não tem como dar por atendido                                                                       |
| Não sei             | O cadastro não foi auditado, o cliente não foi achado, um documento ficou em "Conferir nos anexos" ou o chat não foi lido                                             |

Como o bot decide (`models/review-rules.js`):

- Vale o motivo mais forte: algo a corrigir, depois o que não deu para ver, depois o pedido que parece atendido, depois a assinatura. "Pode aprovar" só sai quando todas as regras puderam ser avaliadas.
- Um pedido do chat conta pelo assunto (`models/pendency-subject.js`), nunca pelo texto. Parece atendido quando o assunto é um dos que a auditoria vê (endereço secundário, contatos de referência, cônjuge, um documento que faltava) e ela não aponta mais nada nele. Pedido sobre documento vencido, ilegível ou diferente do cadastro (ou sobre um contrato social sem a última alteração consolidada) continua aberto, porque só lendo o documento dá para saber, a menos que um anexo tenha chegado depois dele (veja abaixo). Pedido de assinatura fica por conta das assinaturas. Pedido sobre os poderes do sócio no contrato social não conta: poucos contratos sociais dizem isso com todas as letras.
- Anexo novo depois do pedido: nos contratos com pedido aberto no chat, a auditoria pergunta ao servidor dos arquivos só os cabeçalhos de cada anexo do cliente e do cônjuge, sem baixar nada, e guarda quantos foram enviados depois do pedido mais recente, nunca a data de nenhum. Com pelo menos um, os pedidos sobre documento feitos até ali passam a "Conferir de novo". Precisa de `registration.attachments.file.lastModified` no perfil; sem ele, esses pedidos continuam abertos.
- O chat e as assinaturas contam em todos os status. Em "Com pendência" o chat é lido a cada leitura; nos outros status em andamento, o chat e as assinaturas são lidos na rodada das 3h e, nas cidades em lançamento, a cada rodada do lançamento. O que foi lido vale até a noite em que a rodada leria o contrato de novo ([conforme o tempo parado](#leitura-da-madrugada)): um dia para o que mudou há pouco, uma semana para o parado há semanas. Passada essa noite (o computador desligado, ou um contrato que acabou de entrar num status que só a rodada da noite lê), o motivo é "Chat ainda não lido" ou "Assinatura ainda não verificada", e o parecer não chega a "Pode aprovar".
- O cadastro vale por 2 dias. Cada linha diz quando ele foi lido, e um contrato que poderia ser aprovado com um cadastro lido há mais tempo que isso fica em "Conferir de novo", com o motivo "Cadastro lido há mais de 2 dias": o corretor pode ter mexido nele. Em "Só falta assinatura" o motivo aparece ao lado, e nos outros pareceres há algo a resolver antes. "Conferir agora" lê o cadastro de novo.
- Quando o último a escrever no chat foi o corretor, a linha diz quando: é a vez do conferente.

O parecer está em sombra: só administradores veem. Quando a varredura das assinaturas da madrugada ou de uma rodada do lançamento termina, e quando o bot confere um contrato, o worker guarda o parecer (`contract_reviews`), e só grava uma linha nova quando ele muda. Com isso a tela põe o bot ao lado do que os conferentes fizeram depois, em "Parecer e conferentes":

- **Aprovados depois**: contratos aprovados desde então, pelo último parecer que o bot tinha de cada um.
- **Com pendência depois**: contratos de que o bot tinha aquele parecer e em que, mais tarde, um conferente pediu algo que não estava no chat naquela hora. Em "Pode aprovar", é o erro que mais custa. O que o próprio bot passou a ver depois (uma auditoria que rodou, um chat que ele não tinha lido) não conta.

A rota é `GET /api/v1/reviews` (`city`, `development` e `verdict`).

### Painel do bot

A aba "Painel" (`/bot`), a primeira da página do bot, junta o que fazer agora e como o bot está indo, na cidade e no empreendimento escolhidos. Ela só usa o que o Terene já guarda (`models/bot-dashboard.js`):

- **Números**: quantos contratos em andamento podem ser aprovados, quantos o bot conferiu hoje, o "Pode aprovar" errado (dos contratos que o bot disse que podiam ser aprovados e que os conferentes já decidiram, em quantos eles pediram algo depois), quantas respostas "Concordo" o bot teve e o custo do modelo com visão no mês. O que o bot conferiu e o custo são de todas as cidades da conta, e a tela diz isso quando há filtro.
- **Pode aprovar, Conferir de novo e Só falta assinatura**: os 5 contratos enviados há mais tempo em cada parecer, com o corretor e o motivo. O botão de cada quadro abre a lista inteira na aba "Parecer".
- **Tem pendência, por corretor** e **O que mais falta**: de quem são os contratos com pendência e o que falta neles. Um pedido do conferente e um achado da auditoria sobre o mesmo assunto contam uma vez só em cada contrato.
- **Não sei**: por que o bot não sabe dizer. "Conferir agora" manda esses contratos para a fila do bot, até 50 de cada vez, depois de um segundo clique: cada um é lido de novo no sistema de origem.
- **Parecer por empreendimento**, **Contratos conferidos por dia** (os últimos 7 dias, a pedido e nas rodadas da auditoria) e a **Fila do bot**, que se atualiza sozinha enquanto houver contrato esperando.

### Bot de conferência

A aba "Conferir" da página do bot (`/bot/conferir`) manda contratos para o bot conferir agora, em vez de esperar a rodada das 3h:

- **Escolher contratos**: os em andamento da última leitura, com os filtros de cidade, empreendimento, status e último parecer, a busca da lista e uma caixa em cada linha. "Conferir agora" manda os marcados, até 50 de cada vez.
- **Fila do bot**: os que esperam, o que está sendo conferido e os conferidos nos últimos 7 dias, cada um com o parecer e os motivos. A fila se atualiza sozinha enquanto houver contrato esperando.
- **Concordo / Discordo**: o que a pessoa acha do parecer, com uma nota opcional de até 300 caracteres sobre o que o bot errou. Uma resposta por pessoa para cada parecer, que ela pode trocar. Não muda nada no contrato nem no sistema de origem: fica guardado ao lado do parecer (`review_feedback`), para medir o bot.
- **Números**: em cima das abas, menos no "Painel", que os tem nos quadros, quantos esperam, quantos o bot conferiu hoje (a pedido e nas rodadas da auditoria), o horário da rodada da madrugada e o modelo com visão do mês, com o custo (`models/vision-cost.js`, que tem o preço de cada modelo; um modelo nesta máquina não custa nada).

O worker confere um contrato de cada vez (`models/bot-review.js`), com um só login no sistema de origem para a fila toda: lê o contrato de novo (a linha da lista, o chat e as assinaturas, qualquer que seja o status, como a rodada da madrugada), audita o cadastro do cliente (com os anexos e o modelo com visão, se estiver ligado) e guarda o parecer. Um contrato aprovado enquanto esperava não ganha parecer. A fila guarda no máximo 100 contratos, e um contrato não entra duas vezes enquanto espera. Se o worker parar no meio, o que estava sendo conferido fica como falha e o resto continua quando ele voltar. Se o login do robô for recusado, ou se 5 contratos seguidos não puderem ser conferidos, a fila para e os que esperavam terminam com o motivo: o bot não insiste com o sistema de origem.

As rotas são `GET` e `POST /api/v1/bot-reviews` (`{ "source_codes": [1234, 1235] }`) e `PUT /api/v1/reviews/<id>/feedback` (`{ "agrees": false, "note": "..." }`), com as permissões `create:bot_review` e `create:review_feedback` dos administradores.

### Atendimento do bot

A aba "Atendimento" da página do bot (`/bot/atendimento`) mostra os contratos que o bot atende como um conferente (`models/bot-attendance.js`; os passos e o que cada um permite em `models/bot-attendance-rules.js`). Cada passo que muda o sistema de origem espera o ok de quem acompanha, na própria aba:

1. **Assumir o contrato**: o "Deixar com o bot", com uma confirmação, é o ok. Um contrato que o próprio bot escolheu espera o ok, ou o "Deixar para os conferentes". O contrato passa para a conta do robô no sistema de origem.
2. **Avisar no chat** que a conferência começou. O bot sugere as mensagens com as palavras de um conferente (`models/bot-messages.js`: curtas e diretas; só a primeira leva a saudação da hora, o primeiro nome do corretor e a quadra e o lote do contrato), e a pessoa pode mudar cada uma antes de mandar (até 1.000 caracteres) ou pular.
3. **Integrar com o ERP**, quando o contrato ainda não foi integrado. O produto que só integra com a conferência aprovada vai depois da aprovação. Nas cidades de `BOT_NO_INTEGRATION_CITIES` (códigos separados por vírgula), onde outra equipe integra, o bot nunca integra nem manda boleto.
4. **Conferir**: a mesma leitura, auditoria e parecer do "Conferir", sem ok, porque não muda nada.
5. Com o parecer "Tem pendência" e um campo que um documento anexado mostra, **corrigir o cadastro**: o que o documento do cliente ou do cônjuge traz não é pedido ao corretor. Vale para o campo em branco e para o campo preenchido diferente do documento (uma letra do nome da mãe, um dígito do RG, o órgão expedidor, o nascimento); o mesmo valor escrito de outro jeito não conta, nem um documento que traz só o começo do que o cadastro tem. O documento é da pessoa pelo CPF, mesmo com o nome escrito de outro jeito no cadastro. O nome da própria pessoa também é conferido: de quem é casado ou viúvo vale o nome da certidão de casamento, porque o documento de identidade pode ser de antes; de quem é divorciado, separado ou vive em união estável, o do documento de identidade mais recente; de quem é solteiro, o que os documentos trazem. Corrigido o nome do próprio cliente, o bot para e espera uma pessoa se o contrato continuar com o nome antigo no sistema de origem. A aba mostra só quais campos e de que documento, nunca o valor. Com o ok, um modelo com visão lê o documento duas vezes, e só entra o que foi lido igual nas duas, num documento da pessoa e num formato de RG, data ou nome, e só os campos que a aba mostrou antes do ok: o que o documento mostrar a mais nessa hora não é gravado e volta na conferência seguinte, para um ok próprio. O cadastro é gravado inteiro, como a tela do sistema de origem faz, com os outros campos como estavam, e lido de novo: se algo além do que o bot gravou mudou, ele para e espera uma pessoa, e nunca grava duas vezes. Depois ele **avisa no chat** o que preencheu e o que corrigiu, e confere de novo; um campo que ele já gravou e continua diferente do documento fica para uma pessoa. Pulado, tudo é pedido ao corretor. Precisa de `DOCUMENT_VISION=on`, de `registration.detail.fill` e de `writes.registration` no perfil; sem eles o passo não aparece.
6. Com o que sobrou, onde o perfil tem a conferência por abas (`writes.sendBack`), **devolver ao corretor com as pendências**: o bot mostra o comentário que vai em cada campo e, com um ok só, recusa as abas desses campos, comenta em cada um (o comentário abre a solicitação de correção no chat), aprova as outras abas, escreve a mensagem e devolve o contrato, que fica Com pendência. A mensagem pede ao corretor que avise ali mesmo quando terminar, sem ter de devolver o contrato. Antes ele lê a conferência: com parecer ou comentário de outra pessoa, não escreve nada. Uma devolução recusada logo na primeira escrita é oferecida de novo; uma que parou no meio fica para a pessoa terminar no sistema de origem, e o bot nunca a repete. Devolvido o contrato, o bot espera o corretor como no passo seguinte. Pulada a devolução, ou sem a seção no perfil, vale o pedido pelo chat:
7. **Pedir a correção ao corretor** no chat, com o que falta, e esperar. Três campos do cônjuge em branco, ou mais, são uma linha só ("preencher todo o cadastro do cônjuge"), no pedido e no comentário da devolução, para a mensagem caber no painel do chat. Quando chega uma notificação do contrato e o corretor fica `BOT_REPLY_QUIET_MINUTES` (5) sem mandar mais nada, o bot confere de novo; se falta o mesmo, continua esperando sem repetir o pedido. Quem já pediu a correção por conta própria usa o "Já pedi": a mensagem do bot não vai, e ele espera a resposta do mesmo jeito (com uma notificação do contrato já recebida, confere de novo na hora). Pulado o pedido, o bot para e espera a pessoa, como com "Não sei" ou "Conferir de novo".
8. Com o parecer "Pode aprovar" ou "Só falta assinatura", **enviar para assinatura**, se o contrato ainda não foi, e **avisar no chat**.
9. **Esperar as assinaturas** do corretor e do comprador. Passados `BOT_SIGNATURE_WAIT_MINUTES` (10) do envio, a aba avisa que o prazo acabou, e o bot continua atento por `BOT_LATE_LISTEN_MINUTES` (4320, três dias).
10. **Aprovar**, com as duas assinaturas e o parecer "Pode aprovar" lido de novo na hora (se as assinaturas demoraram mais de 2 dias, o bot confere o contrato de novo antes), e **avisar no chat**.
11. **Mandar o boleto da corretagem**: o bot lê no ERP a primeira parcela da corretagem e mostra número, valor e vencimento; com o ok, gera o boleto, e com outro ok manda o PDF no chat. Uma parcela que já tem boleto não ganha outro, e uma que mudou desde que foi mostrada não é cobrada. O PDF fica só na memória. Nas cidades de `BOT_NO_BILL_CITIES` (códigos separados por vírgula), onde o ERP emite o boleto sozinho, o bot não procura a parcela nem manda boleto: como ninguém vê esse boleto no sistema de origem, o aviso da aprovação pergunta ao corretor se o cliente já o recebeu, quando o contrato está integrado.

O bot não fica lendo os contratos que esperam: lê a central de notificações da conta do robô, uma consulta para todos, e só lê um contrato quando chega uma notificação dele, quando o prazo acaba ou a cada `BOT_SIGNATURE_LOOK_MINUTES` (60; 0 desliga) sem notificação. A central é lida a cada `BOT_BELL_SECONDS` (300, cinco minutos), três vezes menos quando todos esperam há mais de uma hora, e nunca sem contrato esperando. As duas leituras só acontecem das 7h às 20h de Brasília (`BOT_WATCH_HOURS`, `7-20`); o que chegar à noite é visto de manhã.

**O ritmo.** O bot confere um contrato de cada vez; os que esperam o corretor ou as assinaturas não contam, porque podem demorar um dia. Em cada horário de `BOT_ATTENDANCE_CRON`, em formato cron (horário de Brasília; vazio, desligado), ele escolhe sozinho o contrato que aguarda conferência há mais tempo, lê de novo para ver se ainda aguarda, e pede o ok para assumir. `30 8-17 * * *` é um por hora. `BOT_ATTENDANCE_CITIES` (`10,20`) deixa só algumas cidades. O horário é pulado com um contrato ainda na mão, com a escrita desligada ou com o worker parado. No dia, o bot assume no máximo `BOT_DAILY_LIMIT` contratos (5; vazio tira o limite), escolhidos por ele ou por uma pessoa: a conta aparece na aba e na tela de status. Um contrato que ele já atendeu, ou que alguém deixou para os conferentes, ele não escolhe de novo.

Em qualquer ponto a pessoa pode pedir para conferir de novo, olhar as assinaturas de novo depois do prazo, procurar o boleto de novo, devolver o contrato para a fila ou parar o bot, que deixa o contrato como está. Depois da primeira conferência e antes da aprovação, pode também pedir ao corretor, com as próprias palavras, o que viu e o bot não apontou ("Pedir correção"): a mensagem vai no lugar do passo que esperava, mesmo que fosse o "Aprovar", e o bot espera a resposta e confere de novo. Enquanto o pedido do próprio bot espera o ok, é o texto dele que a pessoa muda. Cada escrita vai uma vez só, nunca repetida (o passo guarda a hora da escrita antes de mandar), e o contrato é lido de novo antes e depois, como nas ações do menu. Um passo que falhou é oferecido de novo, para a pessoa decidir; se alguém mudar o status do contrato no sistema de origem enquanto o bot o tem, ele para.

Para ligar são precisas três coisas, sem o `SOURCE_MENU_WRITES` do menu: `SOURCE_WRITES=on` no worker, as chamadas no perfil (`writes.take`, `writes.release`, `writes.chatMessage` e `writes.integrate`, além das de aprovar e enviar para assinatura; para o boleto, `writes.bill` e o `file` de `writes.chatMessage`, sem os quais o atendimento termina na aprovação; para devolver ao corretor pela conferência, `writes.sendBack`, sem o qual a correção é pedida só pelo chat) e a permissão `create:contract_action`. O perfil precisa também de `notifications`, a central de notificações, e de `signatureList.integrations`, onde a lista de propostas diz se o contrato foi integrado (o formato está em `tests/fake-source.profile.json`). Quem vê o bot sem a permissão vê o atendimento, sem os botões. Sem `SOURCE_WRITES=on`, o primeiro passo termina recusado sem entrar no sistema de origem.

As rotas são `GET` e `POST /api/v1/bot-attendances` (`{ "source_code": 1234 }`), `GET /api/v1/bot-attendances/<id>` e `POST /api/v1/bot-attendances/<id>/decisions` (`{ "decision": "go", "step_id": "...", "text": "..." }`, ou `skip`, `asked`, `review`, `look`, `bill`, `release` e `stop`), com `read:audit` para ler e também `create:contract_action` para mandar.

## Ações

A barra do topo tem, para administradores, o link da tela "Ações" (`/acoes`): o que o Terene pediu para mudar no sistema de origem num dia, numa lista só. Entram as ações do menu do contrato, as de uma distribuição e os passos do bot que escrevem, cada uma com a hora, quem pediu ou deu o ok, o contrato (código, quadra e lote), como estava antes e depois e o resultado. O que falhou ou foi escrito sem confirmação vem primeiro, para conferir no sistema de origem.

Dá para escolher o dia, a cidade, o empreendimento, a origem e o resultado, e "Baixar PDF" imprime o dia. A tela só lê o que o Terene guardou e nunca mostra o cliente nem o texto de uma mensagem do chat. A rota é `GET /api/v1/actions` (`?day=2026-12-01`, com `city`, `development`, `origin`, `kind` e `outcome`), com a permissão `read:audit`.

## Status

A barra do topo tem o link da tela de status (`/status`), que se atualiza sozinha a cada 10 segundos:

- **Worker**: ligado, sem sinal ou desligado. O worker se registra na fila (pg-boss) e dá sinal a cada 30 segundos. Sem sinal há mais de 90 segundos, ele caiu ou a máquina dele desligou ou perdeu a internet. Enquanto ele estiver fora, as leituras e verificações pedidas esperam na fila.
- **Leitura automática**: o horário que o worker agendou (`NIGHTLY_REFRESH_CRON`), ou "Desligada".
- **Rodada do lançamento**: os horários da rodada (`LAUNCH_ROUND_CRON`), ou "Desligada". As leituras e verificações da rodada mostram, embaixo da hora, a cidade que leram.
- **Fila de conferência**: os horários em que o worker atualiza sozinho a fila (`REVIEW_QUEUE_CRON`), ou "Desligada", que é como ela fica sem a variável.
- **Assinaturas hoje** e **Cadastros hoje**: quanto do limite do dia de cada um desses pedidos já foi usado ("240 de 300"), com a parte das varreduras e da auditoria. O ponto vermelho diz que o limite acabou.
- **Banco de dados**: as conexões abertas; a versão, só para administradores.
- **Botão de pânico**, só para administradores (`update:worker`): "Parar o worker" (com um segundo clique, "Parar agora") para na hora tudo o que o Terene pede ao sistema de origem. O worker olha o botão a cada 2 segundos; o que estiver rodando (leitura, chats, assinaturas, auditoria, bot, ações) para antes do próximo pedido e termina com falha, guardando o que já leu; as rodadas agendadas são puladas; o que for pedido depois termina com falha, dizendo que o worker está parado. Enquanto isso, a tela mostra a todos quem parou e quando, e o card do worker diz "Parado". "Ligar o worker" volta ao normal a partir do próximo trabalho, e o bot retoma os contratos que esperavam. O worker continua ligado e dando sinal; para desligá-lo de vez na máquina dele, `systemctl --user stop terene-worker`.
- **Leituras** e **Verificações de assinatura**: as 10 últimas de cada, com a situação (na fila, lendo, concluída ou falhou, com o erro), a duração e os números. Das leituras, os contratos e os chats lidos; das verificações, os contratos, quantos a lista de pedidos resolveu, quantos pedidos foram lidos (e quantos ficaram para amanhã, no limite do dia) e quantos o sistema de origem recusou.

A cada 5 minutos em que pediu alguma coisa ao sistema de origem, o worker escreve no log quantos pedidos fez, por tipo (login, lista, chat, lista e detalhe de assinatura, cadastro, arquivo, cabeçalho de arquivo, ação) e quantos MB de anexos baixou: `[worker] source system, last 300 s: 75 requests (chat 46, signature_detail 20, list 4, sign_in 3, signature_list 2)`. `SOURCE_USAGE_LOG_SECONDS` muda os 5 minutos.

## Produção

O app roda na Vercel, o banco no Neon, e o worker numa máquina sempre ligada, que hoje é a de quem opera o Terene: a Vercel não mantém um processo ligado, e o worker precisa ficar. A tela de status mostra se ele está ligado.

O Neon dá duas conexões. A com pool (o host tem `-pooler`) vai em `DATABASE_URL`, para o app. A direta vai em `DATABASE_URL_UNPOOLED`, para as migrations e a fila do worker, que precisam da mesma conexão do começo ao fim. Sem `DATABASE_URL_UNPOOLED`, tudo usa `DATABASE_URL`, como no desenvolvimento.

Na Vercel (Settings › Environment Variables, ambiente Production):

| Variável                                                                                                          | O quê                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED`                                                                           | As duas conexões do Neon                                                                    |
| `APP_ORIGIN`                                                                                                      | O endereço público do app, sem barra no fim: vai no link do email                           |
| `AUTH_ALLOWED_EMAIL_DOMAINS`                                                                                      | Os domínios aceitos no cadastro                                                             |
| `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_SECURE`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, `EMAIL_FROM` | O serviço de envio (no Resend: `smtp.resend.com`, `465`, `true`, `resend` e a chave de API) |

Deixe as funções na mesma região do banco (Settings › Functions). Na máquina do worker, as duas conexões vão no `.env.production.local`, que só os comandos `*:production` leem; o resto (`SOURCE_*`) continua no `.env.local`. O modelo com visão, se for usado, também se liga ali (`DOCUMENT_VISION=on` e `ANTHROPIC_API_KEY`), para um worker de desenvolvimento nunca mandar arquivo de cliente para fora:

```bash
npm run migrations:up:production                # antes do primeiro uso e a cada migration nova
npm run worker:production                       # fica ligado: lê quando pedirem na tela e às 3h
npm run users:grant:production -- <usuario>     # administrador em produção
```

Quando a rede da máquina do worker muda (uma VPN que reconecta, por exemplo), as conexões abertas com o banco ficam sem resposta para sempre. A fila espera uma consulta por 30 segundos (`QUEUE_QUERY_TIMEOUT_SECONDS`), fecha a conexão e abre outra, e o worker volta a trabalhar em menos de um minuto. Uma rodada marcada para esse intervalo ainda pode se perder, porque o pg-boss não refaz um horário que passou.

## Testes

Só testes de integração, com o Vitest: Postgres de verdade em Docker, Next rodando e chamadas HTTP reais.

```bash
npm test                  # todas as suítes, em quatro faixas
npm test -- status/get    # só os arquivos com esse pedaço no caminho
npm run test:watch        # roda de novo os testes do que mudar
TEST_LANES=1 npm test     # todas, uma de cada vez
```

Os testes usam um banco próprio (`local_test_db`) e o `.env.test`, nunca o `.env.local`. O sistema de origem é um servidor falso (`tests/fake-source.js`) que escuta onde o `SOURCE_URL` aponta: `127.0.0.1:4010` no `.env.test`, ou outra porta pelo ambiente (`SOURCE_URL=http://127.0.0.1:4020 npm test`; as outras faixas usam as portas seguintes).

O `npm test` roda as suítes em quatro faixas ao mesmo tempo (`vitest.config.js`, `tests/lanes.js`), e cada worker do Vitest fica com uma faixa. Antes dos testes, o `tests/global-setup.js` sobe o Postgres e, para cada faixa, o banco (`local_test_db` e `local_test_db_2` a `local_test_db_4`), o `next dev` (portas 3000 a 3003) e o Mailpit (o do `infra/compose.yaml` e os `email-lane-2` a `email-lane-4`); cada arquivo sobe o seu sistema falso. Assim um arquivo nunca limpa o banco de outro. Os arquivos que desligam o Postgres, que as faixas dividem, rodam depois, sozinhos. Num teste, o endereço do app é `orchestrator.origin`, nunca `localhost:3000`, e todo processo que o teste abre já recebe o ambiente da faixa. Os emails vão para o Mailpit, e os testes os leem pela API dele. Pare o `npm run dev` antes do `npm test`: os dois usam a porta 3000.

Nos testes, o worker procura trabalho novo na fila a cada meio segundo (`QUEUE_POLLING_SECONDS=0.5` no `.env.test`, o mínimo do pg-boss), e o teste pergunta pelo resultado a cada 100 ms. Em produção, o worker procura a cada segundo.

### O bot

O bot usa o app como uma pessoa, num navegador de verdade (Chromium, com o Playwright), no mesmo ambiente dos testes. São quatro jornadas:

- **Pessoa nova** (`tests/e2e/new-account.test.js`): cria a conta, ativa pelo link do email e entra. Também troca a senha esquecida e volta, depois do login, para um link que alguém mandou.
- **Administrador** (`tests/e2e/administrator.test.js`): libera uma cidade para uma conta nova na tela de usuários e, depois, o "pode buscar" e o "vê atendentes". A colega vê só aquela cidade, depois o "Ler agora" e, por fim, a coluna do atendente nos contratos.
- **Operadora** (`tests/e2e/operator.test.js`):
  - clica em "Ler agora";
  - abre os contratos com pendência, com o que o chat de cada um diz;
  - busca por corretor, também numa tela de celular;
  - verifica as assinaturas dos aprovados;
  - atualiza um contrato que mudou no sistema de origem;
  - troca de empreendimento na lista suspensa;
  - atualiza só a fila de conferência, e vê quem entrou e quem saiu;
  - abre os três relatórios, baixa a imagem do primeiro e troca de empreendimento neles;
  - confere o worker na tela de status.
- **Aprovadora** (`tests/e2e/approver.test.js`), com a escrita ligada só contra o sistema falso: abre a confirmação e desiste, aprova um contrato assinado, espera uma assinatura que não vem e manda um aprovado para assinatura.

```bash
npx playwright install chromium                  # uma vez: o navegador do bot
npm run test:e2e                                 # todas as jornadas
npm run test:e2e -- tests/e2e/operator.test.js   # uma jornada
npm run test:e2e -- --headed                     # com a janela do navegador aberta
npm run test:e2e -- --ui                         # passo a passo, na interface do Playwright
npx playwright show-report                       # o relatório da última rodada
```

Como o `npm test`, ele sobe o `next dev` na porta 3000, e recusa rodar se outro servidor já estiver nela: pare o `npm run dev` antes. Quando uma jornada falha, o relatório guarda o passo em que ela parou, a tela e o trace.

## Qualidade

- `npm run lint` roda Prettier, ESLint e secretlint; `npm run lint:prettier:fix` formata.
- Commits seguem Conventional Commits: use `npm run commit`.
- No commit, o husky roda o lint-staged e o commitlint. No GitHub Actions, cada verificação é um job separado.
