# infra/

Vale também para o perfil do sistema de origem, as variáveis `SOURCE_*` e `DOCUMENT_VISION*` e as migrations.

## Arquivos

- `database.js`: acesso ao Postgres. `getNewClient({ direct: true })` e `directUrl()` dão a conexão direta (`DATABASE_URL_UNPOOLED`), de que as migrations e a fila do worker precisam.
- `controller.js`: tratamento de erro das rotas, middlewares de sessão e permissão das rotas e das telas (`injectAnonymousOrUser`, `canRequest`, `assertCan`, `guardPage`) e o endereço de quem chama (`clientAddress`: o primeiro `x-forwarded-for`, com um IPv6 contado pela rede /64).
- `errors.js` (as classes de erro), `cookies.js` (cookie da sessão), `password.js` (hash de senha), `email.js` (envio), `webserver.js` (endereço do app para os links), `env.js` (carga do `.env` fora do Next) e `queue.js` (as filas do pg-boss e o tempo de cada uma).
- `source.js`: o conector, o único arquivo que fala com o sistema de origem.
- `documents.js`: lê na própria máquina o texto de uma foto ou de um PDF, com OCR e na memória.
- `document-fields.js`: compara os valores do cadastro com o que foi lido nos documentos, sem banco nem rede.
- `vision.js`: mostra um arquivo a um modelo com visão.
- `compose.yaml`, `migrations/` e `scripts/` (`grant-features.js` é o `npm run users:grant`).

Só o `worker/index.js` importa `documents.js` e `vision.js`, para as páginas do app não os carregarem.

## Conector (`source.js`)

- Faz só consultas de uma lista fechada. As escritas são as da seção `writes` do perfil, com uma lista de caminhos só delas, sem repetição automática e desligadas sem `SOURCE_WRITES=on` no worker. `connection.writes` diz quais delas este worker pode fazer.
- `writes.sendBack` é a conferência por abas do sistema de origem, por onde o bot devolve um contrato ao corretor: a leitura do estado (`state`, com os status em que a conferência está aberta), o parecer de cada aba de `tabs`, o comentário num campo, a solicitação de correção que o comentário abre no chat e a devolução. `places` diz em que aba e campo vai cada coisa a corrigir, pelo achado da auditoria (`missing_attachment:<id>`, o id do campo, `spouse:<id>` ou `spouse` para o que é do cônjuge, ou o tipo do achado), e `other`, o resto. Nome de aba e de campo do sistema real fica só no perfil.
- `writes.release` e `writes.integrate` servem ao atendimento do bot e ao menu de ações. O `writes.integrate.existed`, opcional, é o trecho da resposta que diz que o contrato já estava no ERP.
- Manda um pedido de cada vez, de todos os trabalhos do worker, com uma pausa entre o fim de um e o começo do próximo (`SOURCE_PAUSE_MS`), e conta os pedidos por tipo (`takeUsage`).
- Recusa todos os pedidos com o worker parado (`halt`) e os que passam do limite do dia (`limit`, com `SourceLimitError`; a conta é de `models/source-limit.js`).
- Nunca abre um canal ao vivo: a conta do robô apareceria online e poderia receber contratos sozinha. O bot espera as assinaturas lendo a central de notificações, um pedido por batida.
- Devolve marcas, nunca valores. Dado pessoal é descartado na entrada e resposta crua nunca vai para log. Da central de notificações saem só o código, o tipo, o contrato e a hora de cada aviso, nunca o título nem o resumo.

## Perfil e variáveis

- O código e os testes só conhecem o perfil genérico (`tests/fake-source.profile.json`, com códigos de status inventados), validado com `zod`. O perfil real fica em `docs/`, e endereço, conta e cidades no `.env.local`. Nome de cidade, empreendimento ou corretor não entra no código: o da cidade vem da lista.
- Partes do perfil são opcionais. `contractList.fields.statusSince`, `contractList.fields.reviewerCode` e `signatureList.integrations` só mudam o que as telas mostram. Sem `contractList.statusSearch`, a fila de conferência não é atualizada; sem `registration.detail.compare`, `registration.detail.fill` ou `writes`, ficam desligados a comparação com os documentos, o preenchimento do cadastro e as escritas.
- O `.env.local` é o mesmo do worker de produção. Não mude o formato de uma variável que já existe: o que é novo vai numa variável nova e opcional, para um worker com o código anterior continuar lendo o arquivo.
- Pôr `writes` ou `registration.detail.fill` no perfil real, ou `SOURCE_WRITES=on` e `SOURCE_MENU_WRITES=on` no worker, liga a escrita em produção: nenhuma mudança de código faz isso, só a pessoa.
- `SOURCE_CITIES` é `10,20:7+8`: os códigos das cidades e, depois de `:`, os únicos empreendimentos lidos daquela cidade.
- `SOURCE_LAUNCH_DATES` (`10:AAAA-MM-DD,20:AAAA-MM-DD`, opcional) é o dia do lançamento de cada cidade, onde os relatórios começam.
- `SOURCE_IGNORED_BROKERS` (`Nome Um,Nome Dois`, opcional) tem os corretores cujos contratos são ignorados, os de venda de teste ou interna: o conector os lê e descarta, e nem a busca pelo código nem a leitura parcial os trazem. Vale o nome sem acento nem maiúscula, com as palavras juntas e inteiras no nome do corretor.
- `SOURCE_DISTRIBUTION_EXCLUDED` (mesmo formato, opcional) tem os assistentes a quem o "Distribuir" nunca manda contrato. O "Direcionar atendimento" pelo nome continua valendo para eles.

## Cadastro e documentos do cliente

- Do cadastro só saem marcas: campo obrigatório em branco, endereço secundário, contatos de referência, documento não anexado, anexo com o tipo trocado, campo que confere ou não com o documento. O documento da pessoa, o texto lido dos anexos e o endereço deles não saem do `source.js`.
- O que o cadastro tem de ter fica no perfil, em `registration`, e as palavras que reconhecem cada documento também: não no código. O cadastro de uma empresa tem regras próprias (`registration.detail.company`), e nenhuma das de pessoa física vale para ele.
- Quando `registration` muda, a auditoria recomeça (`registrationVersion`). Ficam fora dessa conta as partes que só dizem como ler os anexos (`attachments.file`, `attachments.recognize`) e as da empresa, lida de novo a cada rodada.
- Um anexo só é lido do próprio sistema de origem ou de um servidor de `attachments.file.hosts`, sem o cookie da sessão e até um tamanho máximo. Da data de um arquivo sai só quantos foram enviados depois de um pedido (`sentSince`), nunca a data.
- O contrato não traz o código do cliente: a pessoa é achada pelo nome exato, primeiro entre os clientes do vendedor do contrato. Sem ninguém ou com duas pessoas, o veredito é "não deu para dizer".
- A comparação (`document-fields.js`) devolve só `matches`, `differs` ou `unread` por campo. Um `differs` tirado do texto lido na máquina é para uma pessoa olhar, nunca um achado certo.

### Preencher e corrigir pelo documento

Vale para o `planFill`, usado só no passo `fill` do atendimento do bot, com `registration.detail.fill` no perfil e um modelo que lê.

- Só entra o que o modelo leu igual em duas leituras do mesmo arquivo, e na auditoria um campo diferente só é dito do mesmo jeito. Um campo que dois documentos trazem de dois jeitos fica como está.
- Os documentos são lidos de novo na hora de gravar, e um modelo não lê igual toda vez: com `only`, entra só o campo que a pessoa viu antes do ok (o mesmo campo, da mesma pessoa, em branco ou preenchido como estava). O que os documentos mostram além disso sai em `left`, sem ser gravado.
- Diferente é outro valor, não o mesmo escrito de outro jeito (`documentFields.printsAnother`). Um documento que traz só o começo do que o cadastro tem não corrige nada.
- Um documento com CPF é de quem tem esse CPF, desde que os dois nomes pareçam de uma pessoa só; um sem CPF é de quem tem o nome que ele traz (`documentsOf`).
- O nome que vale depende do estado civil do cadastro (`documentFields.namesNow`): de quem é casado ou viúvo, o que a certidão de casamento diz que a pessoa passou a usar; de quem é divorciado, separado ou vive em união estável, o do documento de identidade mais recente, e nenhum quando falta a data de emissão de um deles; de quem é solteiro, o que todos os documentos trazem; sem estado civil, nenhum.
- O cadastro é achado pelo nome que o contrato mostra: depois de corrigido o nome do cliente, a conferência seguinte só o acha se a lista de contratos acompanhar o cadastro.
- A gravação é do cadastro inteiro (`writes.registration`), remontado do cadastro recém-lido, uma vez só. O corpo tem de sair igual ao que o formulário do sistema de origem manda: no perfil, `blank` diz os valores que contam como vazio, `omit` deixa de fora o valor vazio e `of: "holder"` põe junto de cada pessoa vinculada o que o formulário manda do próprio cliente. Um campo que o corpo pede e o cadastro não tem para tudo antes de qualquer envio, e um cadastro com mais de 4 pessoas vinculadas, ou com uma delas sem documento, não é gravado. Depois o cadastro é lido de novo, e `changed` traz só os nomes dos valores que mudaram.
- O que o documento diz fica na memória da chamada: não vai para o banco, para log nem para fora do `source.js`.

## Modelo com visão (`vision.js`)

- É o único ponto em que um arquivo de cliente sai da máquina. Fica desligado sem `DOCUMENT_VISION=on`, que vai no `.env.production.local` e nunca no `.env.local`, que o desenvolvimento divide com a produção.
- Manda só o arquivo, sem nome nem dado do cadastro, e nunca põe arquivo nem resposta em log.
- Para dizer o tipo de um documento, responde com uma lista fechada, guardada em `document_kinds` pelo SHA-256 do arquivo, para cada arquivo sair da máquina uma vez só. Só é mostrado o arquivo do próprio cliente, nunca do cônjuge nem do representante, e só enquanto falta dizer algum documento.
- O que o arquivo traz de cada pessoa (`read`) é dado pessoal: fica na memória do conector e não é guardado no banco nem vai para log.
- Depois de três arquivos seguidos sem resposta, o modelo fica de lado até o fim da rodada.
- Com `DOCUMENT_VISION_PROVIDER=ollama` o modelo é local (só endereço da própria máquina) e fica em sombra: a resposta entra só em `facts.documents_suggested`, nunca nos achados, e não responde ao `read`. Um valor desconhecido nessa variável desliga o modelo, nunca cai no serviço de fora.
- Nenhum teste fala com o serviço de verdade: sobem o `tests/fake-vision.js` e o `tests/fake-ollama.js`.

## Migrations

- Uma migration já aplicada nunca é apagada: o `node-pg-migrate` recusa rodar sem o arquivo dela. Por isso a `create-sheet-syncs` e a tabela `sheet_syncs` continuam, sem código que as use.
- Essa tabela é da planilha da 2ª conferência. Se a sincronização voltar, ela só acrescenta linhas no fim da planilha, só as que a simulação mostrou, e nunca muda, apaga ou reordena uma linha existente.
- A última migration não pode tirar nada que o login lê: veja `tests/AGENTS.md`.
