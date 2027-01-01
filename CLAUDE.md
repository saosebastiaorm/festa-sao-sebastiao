# FPSS 2027 — Backend (Node/Express + Supabase)

Leia também o `CLAUDE.md` do repositório do frontend (`marcosbelgamazzi/fpss-frontend-oficial`): ele tem o
contexto completo do projeto (festa 24/01/2027, Rolim de Moura/RO), cartelas, Pix Sicredi e decisões de negócio.

## Como trabalhar aqui (inclusive em sessões na nuvem)
- Responda ao Marcos sempre em português, curto e simples, sem formatação pesada. Ele é iniciante: passo a passo completo.
- Faça as alterações direto nos arquivos e **faça o commit** ao terminar (mensagem em português, clara).
- Banco: o Marcos roda os SQL de `database/` no Supabase (SQL Editor). Nunca rode SQL em produção; crie o arquivo `database/AAAA-MM-DD-nome.sql` (pode rodar de novo sem estragar) e avise.
- Segredos (`.env`, `certs/`) NÃO estão no repositório e nunca devem aparecer em chat, commit ou log. Sem eles não dá para subir o servidor de verdade: use os testes abaixo (usam banco simulado).
- Deploy: o Render publica a partir do `main`. Depois de publicar, confira se propagou.
- **Publicar sempre (autorização permanente do Marcos, 04/12/2026):** depois de testar, commitar e enviar para o branch de trabalho, publique direto no `main` (frontend → Vercel, backend → Render) **sem perguntar "posso publicar?"**, confira se propagou e avise: "Publicado". Exceção: se a mudança depender de SQL novo, publique mesmo assim só se não quebrar nada sem o SQL; senão, mande o SQL e publique quando o Marcos disser que rodou.
- Frontend e backend são repositórios separados: mudança que mexe nos dois precisa de dois commits/pushes (backend primeiro, depois frontend).

## Estrutura
- `server.js` — rotas principais (arquivo grande). Módulos em `src/` (vendas, sync, blocos, equipes, paroquia, divulgacoes...).
- `database/` — SQL de migração, em ordem de data.

## Modo offline (caixa e retirada) — criado em 11/2026
- `src/sync/sync.js`: `/sync/push` (operações com `op_id` único, idempotentes), `/sync/pull` (cópias de consulta com cursor), painel e configuração. Chave `modo_offline` (tabela `sync_config`) nasce DESLIGADA.
- `src/vendas/sync-vendas.js`: regras de `venda_caixa` e `entrega_retirada` (servidor recalcula preço; conflitos viram revisão, nunca perdem venda).
- `database/2026-11-30-sync-offline.sql`: tabelas `sync_aparelhos`, `sync_operacoes`, `sync_config` e `pedidos.sync_op_id`.
- Regras de ouro: servidor é a fonte da verdade; aparelho só guarda operações; reenviar a mesma operação nunca grava duas vezes; Pix só online.
- Testes (sem internet e sem banco real): `node tests-offline/test-servidor.js` e `node tests-offline/test-vendas-sync.js`. Rode antes de qualquer mudança em sync/vendas.
- **Blocos offline (12/2026)**: `src/blocos/sync-blocos.js` — operação `blocos_acerto` (acerto das comunidades sem internet; o servidor reconfere cada cartela: já acertada igual/diferente vira aviso "revisar", o valor recebido nunca se perde; Pix com QR só online) e cópias `blocos_responsaveis`, `blocos_entregas`, `blocos_cartelas` (incremental por `atualizado_em`, páginas de 1000), `blocos_catalogo`, `blocos_pagas_site`. `/admin/blocos/acertar` aceita `op_id` (mesmo código = não grava 2x). SQL `database/2026-12-01-sync-blocos.sql` (`blocos_acertos.sync_op_id`, `blocos_entregas.atualizado_em` + trigger, `fpss_blocos_acertar_op`, `fpss_blocos_pagas_site`). Teste: `node tests-offline/test-blocos-sync.js`.
- **Fase 2 (12/2026)**: operação `blocos_entrega` (entrega de blocos sem internet, com assinatura; `maxPayload` 700 mil por tipo em `sync.js`; servidor tira as cartelas que já não estão livres → "revisar"; hora real da entrega = hora do aparelho; separar só online). A lógica da entrega é única: `executarEntrega()` em `src/blocos/blocos.js` (rota e fila usam a mesma). `/admin/blocos/entregar` aceita `op_id`. Cópia `cartelas_pagas` (conferência do sorteio sem internet na tela Cartelas; sem CPF/WhatsApp). SQL no mesmo arquivo 2026-12-01: `blocos_recibos.sync_op_id`, `fpss_blocos_entregar_op`, `fpss_cartelas_pagas_conferencia`. Ainda só online: separar blocos, cadastros, Pix com QR.
- Plano completo e status: Project "Site FPSS" no claude.ai (docs `projeto-modo-offline` e `modo-offline-status`).

## Caixa — impressão da ficha (12/2026)
- SQL `database/2026-12-23-caixa-impressao.sql`: `caixa_impressao_config` (impressão por número de caixa), `caixa_sessoes.imprime`, `pedido_impressoes` (cada papel: parte, via, itens, anulada), `caixa_config` (PIN da 2ª via em hash scrypt).
- Rotas em `src/vendas/vendas.js`: `/caixa/venda/:id/impressao` (1ª via livre; outra via só com PIN, 5 erros = 10 min), `/caixa/venda/:id/fichas`, `/caixa/venda/:id/dividir` (troca: anula as fichas em uso e cria A, B... com letras nunca repetidas; soma = o que saiu no caixa), admin `/admin/caixas/impressao`, `/impressao/pin`, `/admin/caixas/:id/impressoes`.
- Caixa que imprime: abre sem fichas de papel e não conta "sem ficha". Sem o SQL tudo funciona como antes. Teste: `node tests-offline/test-caixa-impressao.js`.

## Cartela bônus do vendedor (12/2026)
- SQL `database/2026-12-28-cartela-bonus.sql`: `cartela_bonus_links` (código único, uma vez só) e `cartelas.bonus`.
- Admin (em `src/blocos/blocos.js`, permissão `blocos_acertar`): `POST /admin/blocos/responsaveis/:id/bonus` gera o link; `POST /admin/blocos/bonus/:id/cancelar`; a ficha (`GET /admin/blocos/responsaveis/:id`) devolve `bonus`.
- Público (em `server.js`): `GET /cartelas/bonus/:codigo` e `POST /cartelas/bonus/:codigo/resgatar` — pega o link (update com `usado_em is null`), reserva a digital pela mesma RPC, grava paga com `valor_pago 0`, `bonus true`, `pix_id = BONUS-<código>` e gera a imagem pelo mesmo `gerarEGuardarCartelaDigital`. Erro no meio devolve o link e a cartela. Teste: `node tests-offline/test-cartela-bonus.js`.
- **Bônus FÍSICO** (SQL `database/2026-12-28b-cartela-bonus-fisica.sql`: `cartela_bonus_links.tipo` e `cartela_numero`; `fpss_blocos_cartelas_pagas`/`fpss_blocos_pagas_site` ignoram `cartelas.bonus`, para a cartela bônus não abater como "paga no site" no acerto). Link `tipo = 'fisica'`: o número pode vir do admin ou o vendedor digita no link (`numero_cartela`); o servidor só aceita cartela de bloco entregue para o mesmo `responsavel_id` e ainda `disponivel`; grava paga com R$ 0, `bonus true`, sem Pix e sem imagem. No acerto: bônus físico = "ficou com a cartela bônus" (paga 10); bônus digital = paga as 11.
- **Cortesia** (sem SQL novo): link de cartela de presente para qualquer pessoa = `cartela_bonus_links` com `responsavel_id null` (`responsavel_nome` = para quem). Rotas `GET /admin/blocos/bonus/cortesias` e `POST /admin/blocos/bonus/cortesia` (`para`, `tipo`, `numero` obrigatório se física, `observacao`); física avisa se a cartela está no bloco de alguém (no acerto dessa pessoa ela deve "voltar"). O público recebe `cortesia: true`. Cortesia física sem número é recusada no resgate.

## Conferir cartela no celular (12/2026)
- Rota pública `POST /cartelas/conferir` (limitador próprio 25/15 min): `{cpf, telefone}` → digitais pagas da pessoa (telefone confere pelos 8 últimos dígitos do `whatsapp_comprador`; avisa quantas físicas tem); ou `{numero, cpf4}` → uma cartela pelo número completo ou só os 5 primeiros (chance 1 ou 2) + 4 últimos do CPF do dono. Devolve só id, números, `grade_chance1/2` e primeiro nome. Físicas não têm grade no banco (só as 1.000 digitais). Teste: `node tests-offline/test-conferir.js`.

## Telefone com DDD (01/2027)
- `telefoneComDDD()` em `server.js`: aceita 10 ou 11 números com DDD válido do Brasil (com 11, o 3º é 9; tira "+55"). `/cartelas/pix-fisica`, `/cartelas/pix-digital`, `/criar-pix` (produtos) e o resgate do bônus recusam telefone sem DDD ("Informe o WhatsApp com DDD..."). Cartelas antigas gravadas sem DDD continuam funcionando: o login do cliente acha cartela pelo CPF e o `/cartelas/conferir` compara os 8 últimos dígitos. Teste: `node tests-offline/test-telefone.js`.

## Cartela digital vendida no caixa (garçom) — 01/2027
- `POST /caixa/cartela` (em `src/vendas/vendas.js`, tela Caixa, caixa aberto): `{op_id, nome, cpf, telefone (com DDD), vai_na_festa, quantidade 1–10, forma_pagamento dinheiro|cartao|misto (+valor_recebido/cartao_tipo/pagamentos)}`. Pix recusado (cartela com Pix é no site). Sem SQL novo.
- Separa as digitais com `reservar_cartela_digital` (mesmo lote/preço do site, `valorDaCompra`), cria a venda no caixa com `fpss_criar_pedido_sync` (op_id = não vende 2x; item `CARTELA` sem produto e sem ficha, já entregue) e deixa as cartelas pagas no nome do comprador com `pix_id = CX<id do pedido>-1, -2…`. Erro antes de gravar a venda devolve as cartelas. Imagem pelo mesmo `gerarEGuardarCartelaDigital` (via `gerarImagemBonusSeFalta`).
- `GET /caixa/cartela-preco` (preço do lote digital e quantas livres) e `GET /caixa/cartela/:id` devolve as cartelas da venda (número, pdf_url) para mandar no WhatsApp.
- Dashboard geral: `cartelas.caixa_valor` (cartelas `CX%-%`) — a tela desconta do "Total geral" porque o valor já está no caixa.
- Reembolso da venda NÃO libera as cartelas (fazer na mão, se precisar). Teste: `node tests-offline/test-caixa-cartela.js`.

## Produtos — categoria e "só na festa" (01/2027)
- SQL `database/2027-01-01b-produtos-categoria.sql` (já rodado): `produtos.categoria` (chaves `refeicao, acompanhamentos, bebidas, cervejas, salgados, doces, sorvetes, outros` — `CATEGORIAS_PRODUTO` no server.js; nomes e ordem na tela em `js/categorias-produtos.js` do frontend) e `produtos.so_na_festa` + `venda_inicio`/`venda_fim` (date, horário de Rondônia): o "só na festa" aparece no site, mas só vende pelo site dentro do período (`vendaSiteLiberada()` em vendas.js; sem datas = nunca pelo site; `/criar-pix` recusa fora do período; `GET /produtos` manda `venda_site_liberada`). O caixa vende sempre. Os 75 do cardápio nasceram com 24/01/2027 a 24/01/2027. `GET /produtos`, `/caixa/produtos` e a cópia offline do caixa devolvem `categoria`; `POST /admin/produtos` grava os dois. Teste: `node tests-offline/test-produtos-categoria.js`.

- **Selo "Quantidade limitada"** (SQL `database/2027-01-02-produtos-selo-limitado.sql`, já rodado): `produtos.selo_limitado` (boolean). `POST /admin/produtos` grava; `GET /produtos` devolve. Só muda o aviso no site (não mexe em preço, estoque nem lote).
