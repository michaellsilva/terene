# models/

Regra de negócio. As rotas só leem a requisição, chamam o model e respondem; o worker chama os mesmos models.

## Models sem banco

Estes são só contas e regras: não importam o banco, o conector nem a fila, e por isso as telas usam vários deles também no navegador (o filtro enquanto se digita, o menu de ações, a divisão do "Distribuir"). Não passe a importar nenhum dos três num deles:

`authorization.js`, `audit-rules.js`, `review-rules.js`, `bot-attendance-rules.js`, `bot-messages.js`, `contract-action-rules.js`, `distribution-rules.js`, `contract-search.js` (a busca da lista), `contract-status.js` (os status, na ordem e com as cores da tela), `signature-status.js`, `integration-status.js`, `pendency-kind.js`, `pendency-subject.js`, `reading-position.js`, `stillness.js`, `calendar.js`, `city-counters.js`, `contract-rows.js` e `vision-cost.js`.

Os outros só entram numa tela pelo `getServerSideProps`.

## Contas

- `authorization.js` tem as permissões (features) de cada tipo de conta, o `can`, as cidades que a conta vê (`visibleCities`, `canSeeCity`) e o `filterOutput`, que diz o que cada resposta pode mostrar. Em `users.cities`, nulo é todas as cidades e lista vazia é nenhuma, como começa uma conta nova.
- `user.js` cria e muda contas e permissões, `authentication.js` confere email e senha, `session.js` cuida da sessão, `activation.js` do link de ativação, `password-reset.js` do "esqueci a senha" e `rate-limit.js` do limite de tentativas por email e por endereço.
- No banco fica só o hash do token da sessão e do link de troca de senha, e só o SHA-256 do email e do endereço contados no limite. Os links valem uma vez e por tempo curto.
- O pedido de troca de senha responde igual para um email com conta e sem conta, e a senha nova encerra as sessões e os outros links da conta.
- Mudar o próprio email ou a própria senha pede a senha atual (`authentication.assertCurrentPassword`), que conta no limite do login. A ativação pede a senha do cadastro (`authentication.assertSignUpPassword`), e o reenvio do link tem limite próprio.
- Uma conta que ficou pendente além do prazo sai no cadastro seguinte com o mesmo email ou nome.
- Email só dos domínios de `AUTH_ALLOWED_EMAIL_DOMAINS`, e nem a tela de cadastro nem os erros dizem quais são.
- De outra conta, `GET /api/v1/users/<usuario>` mostra só o nome, menos a quem administra as contas.
- O `next` do login só aceita um caminho do app, lido como o navegador lê (sem tab nem quebra de linha, `\` como `/`).

## Leitura, assinaturas e relatórios

- `reading.js` faz a leitura, cidade por cidade de `SOURCE_CITIES`, grava as linhas pelo `contract-rows.js` e, no fim, chama o `pendency.js`.
- `pendency.js` lê o chat dos contratos com pendência e guarda só o que está em aberto, com nome do cliente, números e emails mascarados. O texto da conversa fica para trás.
- `READING_CHATS=off` tira os chats de toda leitura, e `night` os deixa só na da madrugada. O "Atualizar", o menu e o bot continuam lendo o chat do contrato deles. De dia, um chat lido há menos de `CHAT_KEPT_MINUTES`, sem mudança de status desde então, não é lido de novo.
- `signature.js` faz a varredura das assinaturas dos aprovados: a lista de pedidos e, depois, o detalhe de cada pedido aberto, um de cada vez, até a parte das varreduras no limite do dia. Os que ficam de fora (`waiting_count`) são os primeiros da próxima.
- `stillness.js` diz de quantas em quantas noites a rodada da madrugada olha um contrato parado (`nightsApart`, `isDue`, `stands`). O chat, o detalhe da assinatura e o parecer o usam.
- `integration.js` guarda se cada contrato foi integrado com o ERP, tirado da mesma lista de pedidos, sem pedido a mais. Um "sem integração" visto antes da aprovação conta como não verificado (`integration-status.js`).
- `contract.js` monta as listas de contratos, sem dados do cliente. O `findLatest` dá os da última leitura nas cidades da conta, sem o atendente para quem não tem `read:reviewer`; os relatórios (`report.js`, a partir do lançamento de cada cidade) e a busca vêm dele. O `pendency-kind.js` diz se um contrato com pendência espera cadastro ou documento, só assinatura ou nada.
- `city-counters.js` soma os contadores de chat e de assinatura por cidade, no JSON `cities` da leitura e da varredura: é por ele que os totais contam só as cidades da conta. Uma linha gravada sem esse JSON não mostra os contadores a quem vê só algumas cidades.
- `reading-position.js` dá a hora do "Posição de": a da cidade escolhida, ou a mais antiga das cidades da conta. `launch-round.js` escolhe as cidades da rodada do lançamento, e `calendar.js` tem as contas de dia, no dia de Brasília, e os feriados nacionais.

## Status, parada e limites

- `status.js` dá o estado do banco, para a rota aberta `/api/v1/status`, e o do worker, pelo registro de instâncias do pg-boss.
- `worker-pause.js` é o botão de pânico (`worker_pauses`, uma parada aberta de cada vez): parado, o worker aborta o que roda e o conector recusa todo pedido (`source.halt`).
- `source-limit.js` conta, por dia de Brasília, os pedidos que mais pesam: o detalhe de assinatura (`SIGNATURE_DETAIL_DAILY_LIMIT`) e o cadastro (`REGISTRATION_DAILY_LIMIT`; vazio tira o limite). O `take` recusa o pedido além do limite. O `allowsRound` faz as varreduras e as rodadas da auditoria pararem antes dele, e o resto fica para um contrato de cada vez: "Atualizar", menu e bot.
- `migrator.js` roda as migrations pela conexão direta.

## Fila de conferência, ações e distribuição

- `contract-refresh.js` lê de novo um contrato só: o "Atualizar" da linha e a abertura do menu. O `readNow` faz o mesmo dentro do worker. Cada atualização guarda o que o worker que a fez pode escrever (`writes`): as seções do perfil e, com `SOURCE_MENU_WRITES=on`, a marca `menu`. O menu apaga o resto, e sem a marca apaga tudo, dizendo que as ações do menu estão desligadas; só ele olha a marca, a distribuição não. De um contrato Em conferência ela lê também quem pode receber, e uma recusa dessa lista não derruba a atualização.
- `review-queue.js` é o "Atualizar fila": só os contratos Aguardando e Em conferência, pela busca por status (`contractList.statusSearch`), e os que saíram da fila desde a última leitura, sem chats nem assinaturas. Com `for_distribution`, lê também quem pode receber em cada cidade, os limites de cada pessoa e, das outras cidades, só os contratos em conferência.
- `contract-rows.js` grava as linhas da lista, na leitura e na fila, e guarda com quem estava um contrato que voltou de Em conferência para Aguardando (`returned_from`), só enquanto ele aguarda.
- `attendants.js` guarda quem pode receber contrato em cada cidade: só código, nome, online e se uma distribuição pode mandar para a pessoa. Quem não está conferindo fica em `attendants_not_reviewing`.
- `contract-action-rules.js` diz que mudanças cada contrato aceita, por que uma é recusada, e monta o menu: "Direcionar atendimento" nos Aguardando conferência e nos Em conferência; "Devolver para a fila" nos Em conferência; "Aprovar" nos em andamento e nos aprovados com pendência, só com a assinatura do corretor e do comprador; "Aprovar com pendência" nos em andamento; "Integrar com o ERP" nos aprovados sem integração ativa; "Enviar para assinatura" nos aprovados nunca mandados; "Cancelar assinatura" em qualquer um com pedido. Nos Com pendência, direcionar e devolver aparecem apagados, com o motivo.
- `contract-action.js` pede a ação e, no worker, lê o contrato de novo, confere as regras, escreve uma vez só (`written_at`, nunca repetida) e lê de novo para ver a mudança. Sem `SOURCE_WRITES=on` no worker, toda ação termina recusada sem entrar no sistema de origem; a pedida pelo menu pede também `SOURCE_MENU_WRITES=on`, e a de uma distribuição não.
- Tirar um contrato de quem está com ele (direcionar ou devolver um Em conferência) e integrar de novo um contrato de integração desfeita pedem uma segunda confirmação (`confirmed`). A ação guarda com quem o contrato estava e como estava a integração na tela, e o worker recusa se isso mudou. Mexer em quem está com o contrato pede também `read:reviewer`.
- "Integrar com o ERP" termina bem quando o contrato aparece integrado na leitura seguinte, mesmo sem resposta da escrita; "já existia no ERP" (`already_integrated`) é sucesso. Sem resposta e sem integração, a ação falha dizendo que o envio pode ainda estar em andamento, e nunca é repetida.
- `distribution.js` é o "Distribuir": um "Direcionar atendimento" por contrato. A divisão (`distribution-rules.js`) dá o contrato mais antigo primeiro a quem está na lista da cidade dele, online, conferindo e com menos em conferência, nunca além do limite nem de volta para quem já estava com ele. O servidor refaz a divisão que a tela mostrou e recusa uma segunda distribuição de uma cidade enquanto a primeira anda, e o worker recusa, antes de cada escrita, o contrato de quem deixou de poder receber. A carga de cada pessoa conta os contratos em conferência de todas as cidades, também das que a conta não vê: delas sai só o total.
- `action-log.js` é o histórico da tela "Ações": o que o Terene pediu para mudar no sistema de origem num dia de Brasília, numa lista só (as ações do menu, as de uma distribuição e os passos do bot que escrevem), com o que falhou ou foi escrito sem confirmação primeiro. Só lê as tabelas do Terene, filtra pelas cidades da conta, e nunca devolve o cliente nem o texto do chat; para quem o contrato foi direcionado, só a quem vê os atendentes.

## Auditoria e bot

- `audit.js` faz a auditoria dos cadastros, que só roda pelo botão da tela: dos contratos aprovados no dia em que a rodada foi pedida, até `AUDIT_RUN_LIMIT` por rodada e até a parte dela no limite do dia. Do cadastro só entram marcas, e o veredito fica em `contract_audits`. O cadastro de um contrato em andamento só é lido pelo bot, um de cada vez (`auditContract`).
- `audit-rules.js` transforma as marcas em achados e veredito. Um campo diferente só é achado certo quando o modelo o leu no documento (`different_field` com `document`); o que só parece diferente pelo texto lido na máquina nunca é.
- `review-rules.js` dá o parecer de um contrato em andamento: pode aprovar, só falta assinatura, conferir de novo, tem pendência ou não sei. Um cadastro lido há mais de `REGISTRATION_KEPT_DAYS` dias nunca dá "pode aprovar". Não pesam os pedidos de assinatura, que ficam com as assinaturas, nem os dos poderes do sócio no contrato social.
- `review.js` monta a lista do parecer e o guarda quando muda (`contract_reviews`), para pôr o bot ao lado do que os conferentes fizeram depois. `review-feedback.js` guarda o "Concordo / Discordo", e `pendency-subject.js` diz o assunto e a natureza de cada item aberto num chat.
- `bot-review.js` é a fila dos contratos mandados para o bot conferir (`bot_reviews`): o worker confere um de cada vez, com um só login.
- `bot-dashboard.js` faz as contas do painel, e `vision-cost.js` tem o preço de cada modelo com visão.

### Atendimento do bot

`bot-attendance.js` é o bot atendendo um contrato Aguardando conferência, passo a passo (`bot_attendances`, `bot_attendance_steps`). O `bot-attendance-rules.js` tem os passos, o próximo de cada um, onde o bot para e espera uma pessoa (`holds`) e as decisões de cada momento. O `bot-messages.js` tem as palavras de cada mensagem do chat.

- O contrato é deixado com o bot por uma pessoa ou escolhido por ele a cada horário de `BOT_ATTENDANCE_CRON`: o que espera há mais tempo, com o ok de uma pessoa para assumir.
- No máximo `BOT_DAILY_LIMIT` contratos por dia e um na mão de cada vez. Os que esperam o corretor ou as assinaturas ficam `parked` e não seguram o próximo.
- Cada passo que escreve espera o ok de uma pessoa, escreve uma vez (`written_at`) e lê o contrato antes e depois.
- Antes de escrever depois do ok, o bot lê o chat uma vez: se o corretor escreveu desde a última leitura, nada é escrito e o mesmo passo é oferecido de novo (`result.unheard`), agora com a mensagem à vista da pessoa.
- Enquanto está com o bot, o contrato fica Em conferência: outro status o faz parar em `moved`. A exceção é o contrato cujo corretor já foi cobrado: devolvido a ele Com pendência, ou já Corrigido, o bot continua esperando e confere de novo quando ele responde.
- Onde o perfil tem `writes.sendBack`, a pendência que sobra depois das correções vai pelo passo `send_back`: a conferência guarda onde cada achado é comentado (`result.comments`, montado pelo conector, sem nada do cadastro), e com um ok o bot recusa as abas, comenta, abre as solicitações, aprova o resto, escreve no chat e devolve o contrato. Pulado, vale o pedido pelo chat (`ask_fix`). Falhou com a conferência intocada (`result.untouched`), é oferecido de novo; falhou depois de escrever, ou foi interrompido com `written_at`, o bot para em `send_back_failed` e nunca repete. Contrato que o corretor devolve ainda com pendência fica para uma pessoa (`review`).
- O que o corretor tem de corrigir sai do `bot-messages.js` (`fixesOf` para o chat, `commentsOf` para a conferência por abas): três campos do cônjuge em branco, ou mais, viram um pedido só, e a mensagem pede um aviso no chat, nunca a devolução do contrato.
- O preenchimento do cadastro grava só os campos que a conferência mostrou antes do ok (`fillable`). O que os documentos mostram a mais na hora de gravar fica em `result.left` e volta na conferência seguinte, para um ok próprio.
- Um passo que falhou é oferecido de novo. A exceção é o preenchimento do cadastro que falhou depois de gravar (`result.written`): o bot para em `fill_failed` e nunca grava de novo. Um campo que o bot gravou e a conferência seguinte aponta de novo também o faz parar (`fill_undone`).
- Nenhum valor do cadastro passa pelo model: só os nomes dos campos gravados (`filled`) e o que o modelo com visão gastou.
- Integra com o ERP quando é com ele: contrato não integrado e cidade fora de `BOT_NO_INTEGRATION_CITIES`.
- Não procura a parcela nem manda boleto nas cidades de `BOT_NO_BILL_CITIES`, onde o ERP emite o boleto sozinho, nem nas de `BOT_NO_INTEGRATION_CITIES`. Nas primeiras, o aviso da aprovação de um contrato integrado pergunta ao corretor se o cliente já recebeu o boleto (`asksBill`).
- Quando a pessoa diz que já pediu a correção ao corretor ("Já pedi"), nada é escrito e o bot espera do mesmo jeito.
- O que a pessoa viu e a conferência não apontou vai pelo "Pedir correção" (passo `ask_broker`, com as palavras dela), depois da primeira conferência e antes da aprovação: entra no lugar do que esperava, e o bot espera o corretor e confere de novo, qualquer que fosse o parecer. Um pedido que não foi é oferecido de novo com o mesmo texto.
- Espera as assinaturas lendo só a central de notificações, uma leitura para todos os contratos a cada `BOT_BELL_SECONDS`, dentro do horário de `BOT_WATCH_HOURS`, e aprova com as duas.
- O PDF do boleto nunca é gravado nem vai para log.
