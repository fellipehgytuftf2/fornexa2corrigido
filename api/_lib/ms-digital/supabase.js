// Sincroniza os produtos extraidos com a tabela catalog_products do Supabase
// de producao deste mesmo projeto (FullEstoque) -- ja em uso por vendedores de
// verdade. Os produtos ficam vinculados ao fornecedor "MS Digital" na tabela
// suppliers.
//
// Casamento produto do site <-> linha do banco:
//   1. por 'fornecedor_produto_id' (o id do produto no site da MS Digital),
//      que e estavel mesmo quando eles renomeiam o produto;
//   2. se nao achar, por NOME, e aproveita para gravar o id -- assim cada
//      produto so passa pelo nome uma vez na vida.
//   Antes era so por nome, e renomear um produto criava um DUPLICADO e marcava
//   o original como indisponivel. A MS Digital mexe no catalogo toda semana.
//
// Cuidados importantes (producao, banco real, ja tem dado de gente usando):
//   - NUNCA mexe no campo 'status' de produto que ja existe -- isso e controle
//     do app (ativo/inativo), nao tem relacao com o produto existir no site.
//   - So grava o que a coleta REALMENTE trouxe. Estoque sem numero, preco de
//     custo que o site nao mostra: ficam de fora do PATCH, e o Postgres mantem
//     o valor que ja estava la.
//   - Produto que existia antes e sumiu da coleta de hoje (foi descontinuado
//     no site) NAO e apagado -- so marcado como indisponivel_no_fornecedor.
//   - So escreve linha que mudou de verdade. A rodada inteira cabia mal nos
//     60s do plano Hobby porque reescrevia os ~870 produtos todo dia, mudando
//     ou nao; quando estourava, a Vercel matava a funcao no meio e metade do
//     catalogo ficava velha, sem ninguem saber qual metade.

import { CEP_DO_GALPAO_ANTIGO } from "./loja.js";
import { mapComLimite } from "./concurrency.js";
import { chaveSecreta, urlDoProjeto } from "../chavesSupabase.js";

const NOME_FORNECEDOR = "MS Digital";

/**
 * A chave pela qual dois nomes contam como o mesmo produto.
 *
 * Em 22/09/2026 a MS Digital limpou espaços duplos de dezenas de nomes
 * ("6 Pilhas Baterias  Para" virou "6 Pilhas Baterias Para"). O casamento era
 * pelo nome cru, entao nome diferente virou produto novo: 34 duplicatas numa
 * rodada so, cada uma sem preco de custo e ao lado do original.
 *
 * Normalizar nao substitui o casamento por id — esse continua sendo o certo.
 * Mas o nome ainda e a unica saida quando o produto aparece pela primeira vez,
 * e ai vale ignorar o que nao muda o produto: caixa, acento e espaco sobrando.
 */
function chaveDoNome(nome) {
  return String(nome || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
const CONCORRENCIA_GRAVACAO = 15;

// O que comparamos para decidir se vale gravar. 'updated_at' fica de fora de
// proposito: ele muda sempre e faria toda linha parecer diferente.
const CAMPOS_COMPARADOS = [
  "name",
  "description",
  "category",
  "image_url",
  "images",
  "supplier_price",
  "stock",
  "indisponivel_no_fornecedor",
  "altura_cm",
  "largura_cm",
  "comprimento_cm",
  "peso_g",
];

/**
 * Transforma "20x15x10 cm" nos tres numeros, em centimetros.
 *
 * A MS Digital escreve de varios jeitos: "20x15x10 cm", "20 x 15 x 10cm",
 * "20,5x15x10". O separador pode ser x minusculo, X maiusculo ou o simbolo de
 * multiplicacao. Fora desses formatos, devolve null -- medida meio lida e pior
 * que medida nenhuma, porque vira frete errado no anuncio.
 */
function dimensoesParaNumeros(texto) {
  if (!texto) return null;

  const partes = String(texto)
    .replace(/cm/gi, "")
    .split(/\s*[x×]\s*/i)
    .map((parte) => parseFloat(parte.trim().replace(",", ".")));

  if (partes.length !== 3 || partes.some((n) => !Number.isFinite(n) || n <= 0)) return null;

  // A ordem em que o fornecedor escreve e altura x largura x comprimento.
  return { altura_cm: partes[0], largura_cm: partes[1], comprimento_cm: partes[2] };
}

/**
 * "1.170 kg" vira 1170.
 *
 * O parse normaliza tudo para kg antes de chegar aqui, mas a unidade em gramas
 * tambem e aceita: e assim que a tabela de especificacoes do fornecedor
 * escreve os produtos leves, e um dia o caminho pode mudar.
 */
function pesoParaGramas(texto) {
  if (!texto) return null;

  const m = String(texto).match(/(\d[\d.,]*)\s*(kg|g)\b/i);
  if (!m) return null;

  const numero = parseFloat(m[1].replace(",", "."));
  if (!Number.isFinite(numero) || numero <= 0) return null;

  const gramas = m[2].toLowerCase() === "kg" ? numero * 1000 : numero;

  return Math.round(gramas);
}

function precoParaNumero(precoTexto) {
  if (!precoTexto) return null;
  const numero = parseFloat(precoTexto.replace("R$", "").trim().replace(/\./g, "").replace(",", "."));
  return Number.isNaN(numero) ? null : numero;
}

async function chamarSupabase(url, chave, caminho, opcoes = {}) {
  const resposta = await fetch(`${url}/rest/v1/${caminho}`, {
    ...opcoes,
    headers: {
      apikey: chave,
      Authorization: `Bearer ${chave}`,
      "Content-Type": "application/json",
      ...opcoes.headers,
    },
  });
  const corpoTexto = await resposta.text();
  if (!resposta.ok) {
    throw new Error(`Supabase respondeu ${resposta.status} em ${caminho}: ${corpoTexto.slice(0, 300)}`);
  }
  // POST/PATCH com "Prefer: return=minimal" respondem com corpo vazio (201 ou 204,
  // varia por operacao) -- nunca da pra confiar so no status code pra saber se tem JSON
  if (!corpoTexto) return null;
  return JSON.parse(corpoTexto);
}

/**
 * O preco de CUSTO, e so ele.
 *
 * 'preco_varejo' foi tirado desta conta. Ele vem do catalogo da loja de varejo
 * (msdigitaldrop.com.br/c/varejosp), que e o preco do consumidor final -- a
 * loja de dropship nao mostra preco nenhum sem login. Enquanto o caminho com
 * login nao cabe no tempo da funcao, o fallback publico estava gravando o
 * preco de varejo como se fosse o custo do vendedor: no mesmo produto,
 * R$ 54,23 de varejo no lugar do custo real. O vendedor calculava margem
 * sobre um custo inflado e achava que a venda nao valia a pena.
 *
 * Sem preco de custo confiavel, devolve null -- e quem grava simplesmente nao
 * toca no campo.
 */
function precoDeCusto(produto) {
  return precoParaNumero(produto.preco_dropship || produto.preco);
}

/**
 * Monta os campos que a coleta de hoje tem autoridade para escrever.
 *
 * Regra geral: campo que a coleta nao apurou NAO entra no objeto. O PATCH so
 * mexe no que foi enviado, entao ficar de fora e o mesmo que dizer "nao sei,
 * mantem o que esta ai".
 */
function montarCamposAtuais(produto) {
  const campos = {
    // O nome entra na comparacao porque agora o produto e reconhecido pelo id
    // do site: quando a MS Digital renomeia, a linha certa e encontrada e o
    // nome novo desce junto, em vez de a rodada criar um duplicado.
    name: produto.nome,
    description: produto.descricao || "",
    category: produto.categoria || "Diversos",
    image_url: produto.imagem || "",
    images: produto.imagens && produto.imagens.length ? produto.imagens : produto.imagem ? [produto.imagem] : [],
  };

  const custo = precoDeCusto(produto);
  if (custo !== null) campos.supplier_price = custo;

  // As medidas da embalagem, que o Mercado Livre exige para criar o anuncio.
  // Ja eram apuradas ha meses e descartadas aqui. Seguem a regra da funcao:
  // o que a coleta nao leu nao entra, para o PATCH nao apagar o que ja existe.
  const dimensoes = dimensoesParaNumeros(produto.dimensoes);
  if (dimensoes) Object.assign(campos, dimensoes);

  const pesoEmGramas = pesoParaGramas(produto.peso);
  if (pesoEmGramas !== null) campos.peso_g = pesoEmGramas;

  if (typeof produto.estoque === "number") campos.stock = produto.estoque;

  // Disponibilidade e estoque sao coisas diferentes, e a MS Digital responde
  // as duas na mesma linha da pagina do produto. 'disponivel' null e "a loja
  // nao disse" -- nesse caso nao afirmamos nada, nem que tem nem que falta.
  if (produto.disponivel === true) {
    campos.indisponivel_no_fornecedor = false;
  } else if (produto.disponivel === false) {
    campos.indisponivel_no_fornecedor = true;
    // "Indisponivel no momento" nao vem com numero. Zerar aqui e o ponto todo
    // do conserto: sem isso o produto ficava com a quantidade da ultima vez em
    // que teve estoque, e ainda marcado como disponivel.
    campos.stock = 0;
  }

  return campos;
}

/** Igualdade tolerante ao que o Postgres devolve (null vs "", "12.50" vs 12.5). */
function mesmoValor(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  }
  if (typeof a === "number" || typeof b === "number") {
    if (a === null || a === undefined || b === null || b === undefined) return false;
    return Number(a) === Number(b);
  }
  if (typeof a === "boolean" || typeof b === "boolean") return Boolean(a) === Boolean(b);
  return (a ?? "") === (b ?? "");
}

/** Só o que mudou de verdade, ou null quando a linha ja esta em dia. */
function apenasMudancas(campos, existente) {
  const diferencas = {};
  let mudou = false;

  for (const chave of CAMPOS_COMPARADOS) {
    if (!(chave in campos)) continue;
    if (mesmoValor(campos[chave], existente[chave])) continue;
    diferencas[chave] = campos[chave];
    mudou = true;
  }

  return mudou ? diferencas : null;
}

/**
 * Le os produtos que ja existem sob este fornecedor.
 *
 * Tenta com 'fornecedor_produto_id' e, se a coluna ainda nao existir no banco
 * (migracao 20260921140000 nao rodada), repete sem ela. O deploy do codigo e
 * automatico e a migracao e rodada a mao -- entre um e outro, a sincronizacao
 * continua funcionando, so que casando por nome como antes.
 */
async function lerExistentes(url, chave, supplierId) {
  const comuns =
    "id,name,status,indisponivel_no_fornecedor,description,category,image_url,images,supplier_price,stock,altura_cm,largura_cm,comprimento_cm,peso_g";
  try {
    const linhas = await chamarSupabase(
      url,
      chave,
      `catalog_products?supplier_id=eq.${supplierId}&select=${comuns},fornecedor_produto_id`
    );
    return { linhas, temColunaId: true };
  } catch {
    const linhas = await chamarSupabase(url, chave, `catalog_products?supplier_id=eq.${supplierId}&select=${comuns}`);
    return { linhas, temColunaId: false };
  }
}

/**
 * Deixa registrado o que a rodada fez.
 *
 * Ate agora o resultado da sincronizacao era devolvido em JSON para quem
 * chamou -- e quem chama e o Cron da Vercel, que joga a resposta fora. Ou
 * seja: ninguem tinha como saber se rodou, por qual caminho, quantos produtos
 * mudaram, ou se parou de rodar semanas atras. "O estoque nao atualiza" nao
 * tinha onde ser conferido.
 *
 * Nunca derruba a sincronizacao: se o log falhar, o catalogo ja foi gravado e
 * isso e o que importa.
 */
export async function registrarRodada(mensagem, detalhes, registroId = null) {
  const url = urlDoProjeto();
  const chave = chaveSecreta();
  if (!url || !chave) return;

  try {
    if (registroId) {
      await chamarSupabase(url, chave, `log_integracao_ml?id=eq.${registroId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ mensagem, detalhes }),
      });
      return;
    }

    await chamarSupabase(url, chave, "log_integracao_ml", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ contexto: "ms-digital-sync", mensagem, detalhes }),
    });
  } catch {
    // sem log e ruim, mas nao e motivo para a rodada contar como falha
  }
}

/**
 * Marca que a rodada COMECOU, antes de qualquer trabalho pesado.
 *
 * Porque so registrar no fim nao basta: se a funcao estourar os 60s da Vercel,
 * ela morre antes de chegar la, e o banco fica identico a quem nunca rodou.
 * Foi exatamente essa duvida que travou o diagnostico em 22/09/2026 — "nao ha
 * registro" podia significar "o cron nao disparou" ou "disparou e morreu no
 * meio", e as duas coisas se pareciam.
 *
 * Com a linha gravada aqui, fica claro: sem linha nenhuma, o cron nao veio;
 * linha parada em "comecou", ele veio e nao terminou.
 *
 * Devolve o id para o fim da rodada atualizar a mesma linha, em vez de criar
 * outra.
 */
export async function registrarInicio() {
  const url = urlDoProjeto();
  const chave = chaveSecreta();
  if (!url || !chave) return null;

  try {
    const linhas = await chamarSupabase(url, chave, "log_integracao_ml", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        contexto: "ms-digital-sync",
        mensagem: "Sincronização começou",
        detalhes: { comecou_em: new Date().toISOString() },
      }),
    });
    return linhas?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

/** Mais da metade do catalogo disponivel sumindo de uma vez, e nao so um punhado. */
export function quedaBrusca(sumiriam, disponiveisAntes) {
  return sumiriam >= 30 && sumiriam > disponiveisAntes / 2;
}

/** Aviso no painel de cada admin. Falhar aqui nao derruba a sincronizacao. */
async function avisarQuedaBrusca(url, chave, { sumiriam, disponiveis_antes, lidos }) {
  try {
    const admins = await chamarSupabase(url, chave, "profiles?role=eq.admin&select=id");
    if (!admins?.length) return;
    await chamarSupabase(url, chave, "avisos", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(
        admins.map((admin) => ({
          titulo: "A loja do fornecedor encolheu de repente",
          corpo:
            `A sincronização leu só ${lidos} produtos, e ${sumiriam} dos ${disponiveis_antes} disponíveis sumiriam do catálogo. ` +
            "Nada foi escondido. Confira com a MS Digital se a loja mudou de endereço ou saiu do ar.",
          alvo_user_id: admin.id,
          tipo: "catalogo-queda-brusca",
        }))
      ),
    });
  } catch {
    // o registro da rodada ja guarda marcacao_suspensa
  }
}

export async function salvarNoSupabase(produtos, opcoes = {}) {
  // marcarIndisponiveis so deve ficar false em testes com uma amostra pequena --
  // numa rodada de verdade (com o catalogo inteiro), precisa ficar true (padrao)
  // pra realmente detectar produto que saiu do site.
  const marcarIndisponiveis = opcoes.marcarIndisponiveis !== false;
  const url = urlDoProjeto();
  const chave = chaveSecreta();
  if (!url || !chave) {
    return { gravado: false, motivo: "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY nao configurados ainda" };
  }

  const fornecedores = await chamarSupabase(
    url,
    chave,
    `suppliers?name=eq.${encodeURIComponent(NOME_FORNECEDOR)}&select=id,cep&limit=1`
  );
  if (!fornecedores.length) {
    throw new Error(
      `Fornecedor "${NOME_FORNECEDOR}" nao encontrado na tabela suppliers -- crie o cadastro no app antes de rodar a sincronizacao.`
    );
  }
  const supplierId = fornecedores[0].id;

  // Sem custo, produto novo entra escondido e o escondido continua escondido.
  // Entao segurar a vitrine e so nao levar o preco adiante nesta rodada.
  const segurarVitrine = String(fornecedores[0].cep ?? "").replace(/\D/g, "") === CEP_DO_GALPAO_ANTIGO;
  if (segurarVitrine) {
    produtos = produtos.map((produto) => ({ ...produto, preco: null, preco_dropship: null }));
  }

  const { linhas: existentes, temColunaId } = await lerExistentes(url, chave, supplierId);

  const mapaPorId = new Map();
  const mapaPorNome = new Map();
  for (const linha of existentes) {
    if (linha.fornecedor_produto_id) mapaPorId.set(String(linha.fornecedor_produto_id), linha);
    mapaPorNome.set(chaveDoNome(linha.name), linha);
  }

  const idsEncontradosHoje = new Set();
  const nomesEncontradosHoje = new Set();

  const novos = [];
  const atualizacoes = [];
  let semMudanca = 0;
  let novosSemCusto = 0;

  for (const produto of produtos) {
    if (!produto.nome) continue;

    const produtoId = produto.id != null ? String(produto.id) : null;
    if (produtoId) idsEncontradosHoje.add(produtoId);
    nomesEncontradosHoje.add(chaveDoNome(produto.nome));

    const existente =
      (produtoId && mapaPorId.get(produtoId)) || mapaPorNome.get(chaveDoNome(produto.nome));
    const campos = montarCamposAtuais(produto);

    if (existente) {
      const custo = campos.supplier_price ?? null;

      // Escondido so volta para a vitrine com o custo confirmado nesta rodada.
      // Sem isto, a leitura publica da loja do Rio (sem preco) reabriria produto
      // com o custo antigo de Sao Paulo. O estoque fica de fora junto, porque e
      // ele que reativa o anuncio no Mercado Livre.
      if (custo === null && existente.indisponivel_no_fornecedor && campos.indisponivel_no_fornecedor === false) {
        delete campos.indisponivel_no_fornecedor;
        delete campos.stock;
      }

      // Desativado pelo admin fica desativado, e o estoque nao volta: e ele que
      // reativa os anuncios no Mercado Livre.
      if (existente.status === "inactive" && Number(existente.supplier_price) > 0) {
        delete campos.stock;
        delete campos.indisponivel_no_fornecedor;
      }

      const diferencas = apenasMudancas(campos, existente);

      // Entrou escondido por falta de custo (inativo com custo zero): quando o
      // custo chega, libera. Quem o admin desativou tem custo, e nao entra aqui.
      const liberar =
        existente.status === "inactive" && Number(existente.supplier_price) === 0 && custo !== null && custo > 0;

      // Produto reconhecido pelo nome que ainda nao tem o id gravado: grava
      // agora, para o proximo renomeio nao criar duplicado.
      const precisaGravarId = temColunaId && produtoId && !existente.fornecedor_produto_id;

      if (!diferencas && !precisaGravarId && !liberar) {
        semMudanca += 1;
        continue;
      }

      const payload = { ...(diferencas ?? {}), updated_at: new Date().toISOString() };
      if (precisaGravarId) payload.fornecedor_produto_id = produtoId;
      if (liberar) payload.status = "active";

      atualizacoes.push({ id: existente.id, campos: payload });
      continue;
    }

    // Produto novo. Sem preco de custo, entra INATIVO: aparece na Gestao do
    // Catalogo para o admin precificar e ativar, mas nao vai para a vitrine do
    // vendedor com um custo que ninguem apurou. Antes entrava ativo com o
    // preco de varejo no lugar do custo.
    const custo = precoDeCusto(produto);
    if (custo === null) novosSemCusto += 1;

    const linhaNova = {
      supplier_id: supplierId,
      stock: typeof produto.estoque === "number" ? produto.estoque : 0,
      supplier_price: custo ?? 0,
      status: custo === null ? "inactive" : "active",
      indisponivel_no_fornecedor: produto.disponivel === false,
      updated_at: new Date().toISOString(),
      ...campos,
    };
    if (temColunaId && produtoId) linhaNova.fornecedor_produto_id = produtoId;

    novos.push(linhaNova);
  }

  // O PostgREST so aceita um lote em que todas as linhas tem os mesmos campos, e
  // produto sem medida vem sem eles. Recusava o lote inteiro (21/12/2026, nos
  // primeiros 66 produtos da loja do Rio).
  const todosOsCampos = new Set(novos.flatMap((linha) => Object.keys(linha)));
  for (const linha of novos) {
    for (const campo of todosOsCampos) if (!(campo in linha)) linha[campo] = null;
  }

  let criados = 0;
  if (novos.length) {
    await chamarSupabase(url, chave, "catalog_products", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(novos),
    });
    criados = novos.length;
  }

  let erroAtualizacao = 0;
  await mapComLimite(atualizacoes, CONCORRENCIA_GRAVACAO, async ({ id, campos }) => {
    try {
      await chamarSupabase(url, chave, `catalog_products?id=eq.${id}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(campos),
      });
    } catch {
      erroAtualizacao++;
    }
  });

  // produtos que existiam antes, sob esse fornecedor, e nao apareceram na coleta de
  // hoje -- provavelmente saíram do site. Marca como indisponivel, sem apagar (preserva
  // historico/pedidos que ja referenciam esse produto). So roda numa sincronizacao
  // completa (ver 'marcarIndisponiveis' acima) -- numa amostra parcial, marcaria como
  // indisponivel todo produto que nao esta na amostra, o que seria errado.
  let sumiram = [];
  let erroSumidos = 0;
  let marcacaoSuspensa = null;
  if (marcarIndisponiveis) {
    sumiram = existentes.filter((p) => {
      if (p.indisponivel_no_fornecedor) return false;
      if (p.fornecedor_produto_id && idsEncontradosHoje.has(String(p.fornecedor_produto_id))) return false;
      return !nomesEncontradosHoje.has(chaveDoNome(p.name));
    });

    // Queda brusca nao e produto saindo: e a loja que mudou, caiu ou respondeu
    // pela metade. Em 19/12/2026 a loja foi de 858 para 3 e esta rotina
    // escondeu 460 produtos de uma vez, sem avisar ninguem. Agora ela para,
    // nao marca nada e avisa o admin.
    const disponiveisAntes = existentes.filter((p) => !p.indisponivel_no_fornecedor).length;
    if (quedaBrusca(sumiram.length, disponiveisAntes)) {
      marcacaoSuspensa = { sumiriam: sumiram.length, disponiveis_antes: disponiveisAntes, lidos: produtos.length };
      sumiram = [];
      await avisarQuedaBrusca(url, chave, marcacaoSuspensa);
    }

    await mapComLimite(sumiram, CONCORRENCIA_GRAVACAO, async (p) => {
      try {
        await chamarSupabase(url, chave, `catalog_products?id=eq.${p.id}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          // O estoque zera junto: quem pausa o anuncio no Mercado Livre olha so
          // o estoque. Sem isto o produto sumia do catalogo e o anuncio seguia
          // vendendo o que o fornecedor nao tem.
          body: JSON.stringify({ indisponivel_no_fornecedor: true, stock: 0, updated_at: new Date().toISOString() }),
        });
      } catch {
        erroSumidos++;
      }
    });
  }

  return {
    gravado: true,
    fornecedor_id: supplierId,
    no_banco_antes: existentes.length,
    criados,
    criados_sem_preco_de_custo: novosSemCusto,
    atualizados: atualizacoes.length - erroAtualizacao,
    sem_mudanca: semMudanca,
    marcados_indisponiveis: sumiram.length - erroSumidos,
    ...(marcacaoSuspensa ? { marcacao_suspensa: marcacaoSuspensa } : {}),
    casamento_por_id: temColunaId,
    ...(segurarVitrine ? { vitrine_segurada_ate_trocar_endereco: true } : {}),
    erros: erroAtualizacao + erroSumidos,
  };
}
