# worker/

O `worker/index.js` é o processo da fila (pg-boss): agenda as rodadas, faz os trabalhos que o app põe na fila e é o único que fala com o sistema de origem. A regra de cada trabalho fica em `models/`; as filas e o tempo de cada uma, em `infra/queue.js`.

## Rodadas agendadas

Cada rodada tem uma variável com o horário, em cron e na hora de Brasília. Vazia, a rodada fica desligada:

- `NIGHTLY_REFRESH_CRON`: a leitura da madrugada, de todas as cidades, que pede a varredura das assinaturas quando termina.
- `LAUNCH_ROUND_CRON`: a rodada do lançamento (`models/launch-round.js`), uma leitura e uma varredura só das cidades cujo lançamento (`SOURCE_LAUNCH_DATES`) começou há menos de `LAUNCH_ROUND_DAYS` dias e, entre elas, só as de `LAUNCH_ROUND_CITIES` quando existe.
- `REVIEW_QUEUE_CRON`: a atualização da fila de conferência, pulada nos feriados nacionais (`models/calendar.js`) e enquanto o perfil não tiver `contractList.statusSearch`. É a única desligada também sem a variável: a fila é lida a pedido (botão, distribuição, bot), e não pelo relógio.
- `BOT_ATTENDANCE_CRON`: os horários em que o bot escolhe um contrato (fila `bot-picks`).

O que vale para elas:

- A rodada do lançamento é pulada com uma leitura ou varredura em andamento, e a da fila, com uma leitura ou outra atualização em andamento.
- Parado pelo botão de pânico, o worker pula as rodadas e passa o sinal da parada a cada trabalho (`stopSignal`).
- Nenhuma auditoria de cadastros é automática: a fila `audit-runs` só faz as rodadas pedidas na tela.
- Quando a varredura da madrugada ou a de uma rodada do lançamento termina, o worker guarda o parecer do bot (`review.recordAll`).

## O que cada leitura olha

- Com `registration` no perfil, a leitura e a varredura da madrugada e as da rodada do lançamento (as leituras com `sweepAfter`) olham também o chat e as assinaturas de todos os contratos em andamento (`onTheirWay`), para o parecer do bot e o menu de ações. Uma leitura ou varredura pedida na tela lê só os status `withChat` e `withSignature`.
- Na rodada da madrugada, os contratos parados há dias ficam para a noite deles (`models/stillness.js`).
- Uma leitura parcial passa para ela os contratos das outras cidades como a leitura anterior os deixou (`last_reading_id`), e cada cidade guarda quando foi lida (`models/reading-position.js`).

## Filas

- `contract-actions` faz uma ação de contrato de cada vez. A mais demorada é a integração com o ERP, que espera a resposta por até três minutos.
- `bot-attendances` faz os passos do atendimento do bot. A cada minuto o worker pergunta ao `botAttendance.hasWork`, só no banco, se há o que fazer, e só então acorda a fila, que lê a central de notificações quando é hora.
- `bot-reviews` confere os contratos mandados da página do bot, com o leitor de documentos e o modelo com visão do worker. Ao ligar, o worker marca como falha o que conferia quando parou e acorda a fila se ainda houver contrato esperando.
- Com um pedido de cada vez ao sistema de origem, os trabalhos demoram, e o `infra/queue.js` dá a cada fila tempo para isso (`expireInSeconds`).

## Ao ligar e enquanto roda

- Ao ligar, o worker passa ao conector os limites do dia (`source.limit(sourceLimit.take)`) e tira do banco os horários de rodadas que deixaram de existir (`queue.dropRetiredSchedules`), que o pg-boss guarda.
- Uma consulta da fila sem resposta em `QUEUE_QUERY_TIMEOUT_SECONDS` falha, e a conexão é trocada por outra: uma troca de rede deixa mudas as conexões que estavam abertas.
- A cada `SOURCE_USAGE_LOG_SECONDS` o worker escreve no log quantos pedidos fez ao sistema de origem, por tipo.
