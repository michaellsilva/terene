# pages/, components/ e styles/

## Rotas (`pages/api/v1/<recurso>/index.js`)

- Toda rota tem `router.use(controller.injectAnonymousOrUser)`, `controller.canRequest("<feature>")` em cada método e `router.handler(controller.errorHandlers)`. Ela só lê a requisição, chama o model e responde.
- Quando a regra depende do recurso (a conta de outra pessoa), a rota chama também `controller.assertCan`.
- Resposta com dado de conta, sessão ou leitura passa por `authorization.filterOutput`.
- Um trabalho da fila é pedido no recurso e acompanhado em `<recurso>/[id]`: leituras, varreduras, atualizações, rodadas da auditoria, ações, distribuições e atendimentos do bot.
- Permissões que não vêm do tipo de conta:
  - `create:contract_action` (ações de contrato, distribuição e decisões do atendimento do bot) não é de nenhum tipo de conta. É dada pelo nome: `npm run users:grant -- <usuario> --feature create:contract_action`.
  - As rotas da auditoria e do bot (`audit-runs`, `audits`, `reviews`, `bot-reviews`) e a do histórico de ações (`actions`) são só dos administradores. As do atendimento do bot (`bot-attendances`) leem com `read:audit` e mandam com `create:contract_action` também.
  - `attendants/[code]` (`update:attendant`) e `worker-pause` (`update:worker`) também são dos administradores.
  - `review-queue-refreshes` com `for_distribution` pede também `create:contract_action`.

## Telas

- Toda tela logada exporta `getServerSideProps = controller.guardPage(feature, loadProps, emptyProps)`: sem sessão vai para o login, sem a permissão mostra o `components/forbidden-page.js`. Antes do `main`, todas têm a barra fixa do `components/top-bar.js`, com as partes do app que a conta pode abrir.
- As de contrato filtram pelas cidades da conta (`loadProps(context, user)`), mostram o `components/no-cities.js` a quem não vê nenhuma e só mostram os botões que consultam o sistema de origem a quem pode buscar. O menu de ações é de quem tem `create:contract_action`; o "Distribuir" e os itens que mexem em quem está com o contrato ("Direcionar atendimento", "Devolver para a fila"), de quem também vê os atendentes. Um item que o worker não pode escrever aparece apagado, com o motivo, e a segunda confirmação de um item é uma caixa na janela de confirmação.
- A página do bot e a de ações são dos administradores (`read:audit`).
- A cidade e o empreendimento escolhidos passam de uma tela e de uma aba para a outra pelo endereço.
- A ativação da conta acontece no navegador, e abrir o link de troca de senha não o gasta: um leitor de email que só abre o link não pode gastá-lo.
- No passo de corrigir o cadastro, a aba do atendimento do bot diz só quais campos e de quem (`botMessages.fieldWords`), nunca um valor.
- Os endereços antigos (`/parecer`, `/auditoria`, `/relatorio`, `/pendencias`, `/assinaturas` e `/bot` com os filtros de "Conferir") levam à aba de hoje pelos `redirects` do `next.config.js`.

| Tela                                                                                         | Onde                                                          |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Início: resumo por empreendimento e "Ler agora"                                              | `pages/index.js`                                              |
| Contratos por status: busca, filtros, "Atualizar", menu de ações e "Distribuir"              | `pages/contratos.js`                                          |
| Relatórios, uma aba por endereço                                                             | `pages/relatorios/`                                           |
| Bot de conferência, uma aba por endereço (Painel, Conferir, Parecer, Auditoria, Atendimento) | `pages/bot/`                                                  |
| Ações: o que foi pedido ao sistema de origem no dia, por origem e resultado                  | `pages/acoes.js`                                              |
| Usuários e status, com o botão de pânico                                                     | `pages/usuarios.js`, `pages/status.js`                        |
| Entrar, criar conta, ativar e trocar a senha (as únicas abertas)                             | `pages/login.js`, `pages/cadastro/`, `pages/recuperar-senha/` |

## Peças comuns (`components/` e `styles/`)

- Páginas em abas usam o `page-tabs.js`: título com a hora da leitura embaixo ("Posição de …"), as listas de cidade e empreendimento ao lado e, no papel, o título do que é impresso no lugar das abas. Os relatórios e o bot têm o seu cabeçalho de abas em `report-parts.js` (`ReportTabs`) e `bot-tabs.js`.
- Filtros: `place-pickers.js` (cidade e empreendimento) e `picker.js` (lista suspensa, para escolhas demais para uma fileira), `chip-row.js` (fileira de filtros) e `search-box.js` (a busca, com o `HeaderTools`, que põe listas e busca ao lado do título).
- Listas de contratos: `contract-groups.js` (agrupados por empreendimento) e `pendency-cell.js` (a célula da pendência). Cartões e barras: `report-parts.js` (`Cards`) e `dashboard-card.js`. `distribution.js` é a janela do "Distribuir", `bot-queue.js` a fila do bot e `broker-sheets.js` a folha de cada corretor nos PDFs.
- `format.js` tem o `formatName`, que escreve nomes de pessoas como "Nome Sobrenome", e `colors.js` o `fillUnderWhite`, que escurece uma cor até o branco ter contraste de 4,5:1.
- Tabela vira cartão na tela estreita só com CSS, e no celular só a tabela rola de lado: os testes do navegador conferem (`expectToFitPhone`).
- "Baixar PDF" imprime a página (o `@media print` esconde filtros e botões). "Baixar imagem" chama `pages/api/v1/report-images/[report]`, que desenha o PNG com o `next/og` (`components/report-images.js`, só no servidor); a fonte vai para a hospedagem pelo `outputFileTracingIncludes` do `next.config.js`.
- `styles/layout.module.css` é o que as telas dividem; cada tela ou peça tem o seu `*.module.css`.
