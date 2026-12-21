// ============================================================================
// FullEstoque — ml-publish-product
// ============================================================================
// Objetivo: publicar um anúncio DE VERDADE no Mercado Livre via API oficial,
// a partir dos dados de um produto do catálogo + margem definida pelo
// vendedor. Substitui o antigo fluxo, que só simulava a publicação com uma
// barra de progresso e salvava o produto direto no Supabase sem nunca
// chamar a API do Mercado Livre.
//
// Fluxo:
//   1. Valida o JWT do usuário (igual ml-oauth-start)
//   2. Busca a conexão ML do vendedor (precisa estar status = 'connected')
//   3. Descobre automaticamente a categoria do Mercado Livre a partir do
//      título do anúncio (endpoint de domain_discovery)
//   4. Descobre o(s) tipo(s) de anúncio disponíveis pra essa categoria
//      nessa conta, e usa o primeiro disponível
//   4.5 Busca os atributos obrigatórios da categoria e tenta preenchê-los
//      automaticamente — inclusive atributos do tipo lista (ex: "Tipo de
//      produto"), que exigem um value_id válido dentro das opções
//      permitidas pela categoria, não texto livre
//   5. Cria o item via POST /items
//   6. Envia a descrição via POST /items/{id}/description (endpoint
//      separado — a API do ML não aceita descrição no payload de criação)
//   7. Salva o resultado em user_products (ml_item_id, status, published_at)
//
// Espera um body JSON com os dados já calculados pelo front-end:
// {
//   catalog_product_id, supplier_id, name, image_url,
//   supplier_price, sale_price, margin,
//   announcement_title, announcement_description,
//   announcement_category, announcement_price, announcement_image_url
// }
// ============================================================================

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { chaveSecreta, urlDoProjeto } from "../_shared/chaves.ts";
import { obterAccessToken } from "../_shared/tokenMercadoLivre.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

/**
 * Deixa a descrição no formato que o Mercado Livre chama de texto puro.
 *
 * Ele recusa com "The description must be in plain text" quando encontra
 * marcação. Como a descrição do catálogo pode ter vindo do site do fornecedor,
 * onde HTML é comum, a limpeza acontece aqui em vez de confiar na origem.
 */
function limparParaTextoPuro(texto: string): string {
  return texto
    // <br> e </p> viram quebra de linha antes de as tags sumirem, senão o
    // texto ficaria todo grudado numa linha só.
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    // Entidades mais comuns. O resto vira espaço em vez de ficar como "&nbsp;".
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#\d+;/g, " ")
    // Caracteres de controle passam despercebidos e quebram validação.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    // Invisiveis (largura zero, BOM) tambem quebram a validacao e tambem
    // passam despercebidos -- achado em auditoria: a descricao de um produto
    // real ("Suporte Celular Veicular...") tinha um zero-width space logo
    // depois do "Peso: 0,17", no meio do texto, sem marcacao por perto. O
    // Mercado Livre aponta a posicao exata do caractere ruim no erro
    // (plain_text[132]) -- foi assim que apareceu.
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 50000);
}

/**
 * Monta a lista de fotos do anúncio: a principal primeiro, depois as
 * adicionais, sem repetir e sem entradas vazias.
 *
 * O Mercado Livre aceita no máximo 10 por anúncio; acima disso recusa a
 * publicação inteira, então cortamos aqui em vez de perder o anúncio.
 */
function montarFotos(body: PublishBody): { source: string }[] {
  const urls = [body.announcement_image_url, ...(body.announcement_image_urls ?? [])]
    .map((url) => (url || "").trim())
    .filter((url) => url.length > 0);

  const semRepetir = [...new Set(urls)].slice(0, 10);

  return semRepetir.map((source) => ({ source }));
}

/**
 * Procura no nome do produto uma medida na unidade que a categoria aceita.
 *
 * Atributo de medida — "Capacidade em volume", "Peso", "Comprimento" — é o que
 * mais barra publicação, e chutar valor ali seria enganar o comprador. Mas na
 * maioria dos casos a medida está escrita no próprio nome: "Copo Térmico 473ml
 * Com Tampa". Ler dali não é chute; é o que o fornecedor informou.
 *
 * Exige que o número esteja COLADO na unidade ("473ml", "473 ml") e que só
 * exista um valor possível. Duas medidas diferentes no mesmo nome — "Kit 2
 * copos 300ml e 500ml" — devolvem nada, e o vendedor decide.
 */
function medidaNoTexto(
  texto: string,
  unidadesPermitidas: { id?: string; name?: string }[]
): string | null {
  const unidades = unidadesPermitidas
    .map((unidade) => String(unidade?.name ?? unidade?.id ?? "").trim())
    .filter((unidade) => unidade.length > 0);

  if (unidades.length === 0) return null;

  const achados = new Set<string>();

  for (const unidade of unidades) {
    // Unidade como palavra inteira: "ml" não pode casar dentro de "mlb".
    const escapada = unidade.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const padrao = new RegExp("(\\d+(?:[.,]\\d+)?)\\s*" + escapada + "\\b", "gi");

    for (const casado of texto.matchAll(padrao)) {
      achados.add(`${casado[1].replace(",", ".")} ${unidade}`);
    }
  }

  return achados.size === 1 ? [...achados][0] : null;
}

/** Cidade e estado vêm ora como texto, ora como `{ id, name }`. */
function nomeDe(valor: unknown): string | null {
  if (typeof valor === "string") return valor || null;
  if (valor && typeof valor === "object") {
    const nome = (valor as Record<string, unknown>).name;
    return typeof nome === "string" ? nome : null;
  }
  return null;
}

/** "São José dos Pinhais" e "sao jose dos pinhais" são a mesma cidade. */
function mesmaCidade(uma: string, outra: string): boolean {
  const simplificar = (texto: string) =>
    texto
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .trim()
      .toLowerCase();

  return simplificar(uma) === simplificar(outra);
}

/**
 * Decide se este vendedor pode publicar produto deste fornecedor.
 *
 * Duas perguntas, nesta ordem, porque uma vale mais que a outra:
 *
 * 1. O ENVIO JÁ DISSE? Quem já vendeu tem um envio, e o envio revela de onde o
 *    pacote saiu de verdade. É prova, e dispensa qualquer declaração — para os
 *    dois lados: confirma quem está certo e barra quem está errado.
 *
 * 2. O VENDEDOR DECLAROU? Quem nunca vendeu não tem envio, e aí não há como
 *    provar nada. Resta exigir que ele diga que configurou — o que não é prova,
 *    mas o obriga a saber que a configuração existe, e fica registrado.
 *
 * Devolve `null` quando pode publicar.
 */
async function conferirRemetente(
  supabase: SupabaseClient,
  { vendedorId, supplierId, accessToken }: {
    vendedorId: string;
    supplierId: string;
    accessToken: string;
  }
): Promise<{ status: number; corpo: Record<string, unknown> } | null> {
  const { data: fornecedor } = await supabase
    .from("suppliers")
    .select("id, name, company_name, cep, logradouro, numero, bairro, complemento, city, state, endereco_mudou_em, cidade_anterior")
    .eq("id", supplierId)
    .maybeSingle();

  // Fornecedor sem endereço cadastrado não dá para cobrar de ninguém: não há o
  // que o vendedor configurar. A falta é do outro lado, e travar a publicação
  // por isso puniria quem não pode resolver.
  //
  // Exige CEP *e* cidade, e não uma coisa ou outra: a cidade é o que a trava
  // compara, e o CEP é o que a declaração confere. Só cidade, sem CEP, deixava
  // o vendedor preso numa tela que ele não conseguia concluir.
  if (!fornecedor?.city || !fornecedor?.cep) return null;

  // 1. O envio já disse?
  const { data: pedido } = await supabase
    .from("orders")
    .select("ml_shipment_id, created_at")
    .eq("user_id", vendedorId)
    .not("ml_shipment_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  let cidadeDeOrigem: string | null = null;
  let estadoDeOrigem: string | null = null;

  // A data do envio importa tanto quanto a origem dele. Ver mais abaixo, onde
  // a declaração posterior destrava o vendedor.
  let quandoOEnvioSaiu: Date | null = pedido?.created_at
    ? new Date(pedido.created_at as string)
    : null;

  if (pedido?.ml_shipment_id) {
    try {
      const resposta = await fetch(
        `https://api.mercadolibre.com/shipments/${encodeURIComponent(pedido.ml_shipment_id)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      if (resposta.ok) {
        const envio = await resposta.json();
        const remetente = (envio?.sender_address ?? {}) as Record<string, unknown>;
        cidadeDeOrigem = nomeDe(remetente?.city);
        estadoDeOrigem = nomeDe(remetente?.state);

        if (envio?.date_created) {
          quandoOEnvioSaiu = new Date(envio.date_created as string);
        }
      }
    } catch (erro) {
      // Sem prova, cai na declaração. Falha de leitura não pode travar
      // publicação — nem liberar quem já foi desmentido.
      console.error("Falha ao ler o envio para conferir o remetente:", erro);
    }
  }

  const origemEmTexto = [cidadeDeOrigem, estadoDeOrigem].filter(Boolean).join("/");

  // Em partes, e não só na linha montada: o formulário do Mercado Livre pede
  // CEP, rua, número e bairro em caixas separadas, e recortar texto no meio é
  // onde o vendedor erra o remetente.
  const partesDoEndereco = {
    cep: fornecedor.cep ?? null,
    logradouro: fornecedor.logradouro ?? null,
    numero: fornecedor.numero ?? null,
    complemento: fornecedor.complemento ?? null,
    bairro: fornecedor.bairro ?? null,
    cidade: fornecedor.city ?? null,
    estado: fornecedor.state ?? null,
  };
  const enderecoDoFornecedor = [
    [fornecedor.logradouro, fornecedor.numero].filter(Boolean).join(", "),
    fornecedor.complemento,
    fornecedor.bairro,
    [fornecedor.city, fornecedor.state].filter(Boolean).join("/"),
    fornecedor.cep,
  ]
    .filter(Boolean)
    .join(" — ");

  const { data: declaracao } = await supabase
    .from("origem_declarada")
    .select("user_id, supplier_id, cep, declarada_em")
    .eq("user_id", vendedorId)
    .maybeSingle();

  // O galpão mudou e ele ainda não confirmou o endereço novo.
  //
  // Vem antes de olhar o envio, e não grava nada: o último envio dele saiu do
  // galpão antigo porque era o certo na época. Marcar isso como desmentido
  // travaria até o pagamento dos pedidos que já estão em andamento.
  const soNumeros = (texto: unknown) => String(texto ?? "").replace(/\D/g, "");
  const declarouOCepAtual =
    declaracao?.supplier_id === supplierId && soNumeros(declaracao?.cep) === soNumeros(fornecedor.cep);

  if (fornecedor.endereco_mudou_em && !declarouOCepAtual) {
    return {
      status: 428,
      corpo: {
        error:
          `O fornecedor mudou para ${fornecedor.city}/${fornecedor.state}. Troque o endereço ` +
          "de origem no Mercado Livre e confirme o CEP novo antes de publicar.",
        precisa_declarar_origem: true,
        mudou_de: fornecedor.cidade_anterior ?? "outra cidade",
        endereco_em_partes: partesDoEndereco,
        supplier_id: fornecedor.id,
        fornecedor: fornecedor.company_name || fornecedor.name,
        endereco_do_fornecedor: enderecoDoFornecedor,
        cep_do_fornecedor: fornecedor.cep,
      },
    };
  }

  const declarouDepoisDoEnvio = Boolean(
    declaracao?.declarada_em &&
      quandoOEnvioSaiu &&
      new Date(declaracao.declarada_em as string) > quandoOEnvioSaiu
  );

  if (cidadeDeOrigem) {
    if (mesmaCidade(cidadeDeOrigem, fornecedor.city)) {
      // Prova a favor. Registra, para nunca mais perguntar.
      await supabase
        .from("origem_declarada")
        .upsert(
          {
            user_id: vendedorId,
            supplier_id: supplierId,
            cep: String(fornecedor.cep ?? "").replace(/\D/g, ""),
            confirmada_em: new Date().toISOString(),
            desmentida_em: null,
            origem_no_envio: null,
          },
          { onConflict: "user_id" }
        );

      return null;
    }

    // Prova contra — mas só do passado, e é aí que mora a armadilha.
    //
    // O envio é um retrato congelado: o Mercado Livre grava a origem no
    // momento da venda e ela nunca muda. Se o bloqueio olhasse só isso, o
    // vendedor que arrumasse o endereço continuaria barrado para sempre — o
    // envio velho diria "saiu do lugar errado" eternamente, e só uma venda
    // nova o inocentaria. Venda que ele não consegue fazer sem publicar.
    //
    // Então declarar DEPOIS daquele envio destrava. Não é confiar na palavra
    // dele: é dar a chance de a próxima venda dizer se é verdade. Se não for,
    // o envio novo desmente e ele volta para cá.
    if (declarouDepoisDoEnvio) return null;

    await supabase
      .from("origem_declarada")
      .upsert(
        {
          user_id: vendedorId,
          supplier_id: supplierId,
          cep: String(fornecedor.cep ?? "").replace(/\D/g, ""),
          confirmada_em: null,
          desmentida_em: new Date().toISOString(),
          origem_no_envio: origemEmTexto,
        },
        { onConflict: "user_id" }
      );

    // Recusa, mas com saída: a mesma tela de sempre, agora dizendo de onde os
    // envios dele estão saindo. Beco sem saída não corrige endereço nenhum.
    return {
      status: 428,
      corpo: {
        error:
          `Seus envios estão saindo de ${origemEmTexto}, e não do galpão do ` +
          `fornecedor (${fornecedor.city}/${fornecedor.state}).`,
        precisa_declarar_origem: true,
        origem_errada: true,
        origem_no_envio: origemEmTexto,
        endereco_em_partes: partesDoEndereco,
        supplier_id: fornecedor.id,
        fornecedor: fornecedor.company_name || fornecedor.name,
        endereco_do_fornecedor: enderecoDoFornecedor,
        cep_do_fornecedor: fornecedor.cep,
      },
    };
  }

  if (declaracao) return null;

  return {
    status: 428,
    corpo: {
      error:
        "Antes de publicar, cadastre o endereço do fornecedor como remetente no " +
        "Mercado Livre. Sem isso suas encomendas saem declarando seu endereço, e " +
        "as devoluções voltam para você.",
      precisa_declarar_origem: true,
      supplier_id: fornecedor.id,
      fornecedor: fornecedor.company_name || fornecedor.name,
      endereco_do_fornecedor: enderecoDoFornecedor,
      endereco_em_partes: partesDoEndereco,
      cep_do_fornecedor: fornecedor.cep,
    },
  };
}

interface PublishBody {
  catalog_product_id?: string;
  supplier_id: string;
  name: string;
  image_url: string;
  supplier_price: number;
  sale_price: number;
  margin: number;
  announcement_title: string;
  announcement_description: string;
  announcement_category?: string;
  announcement_price: number;
  announcement_image_url: string;
  /**
   * Fotos adicionais, na ordem. A principal continua em
   * announcement_image_url e não se repete aqui. Opcional: anúncio antigo e
   * produto com uma foto só seguem funcionando sem este campo.
   */
  announcement_image_urls?: string[];
  /** Unidades declaradas no anúncio. Ausente = 10, o padrão da tela. */
  announcement_quantity?: number;
  /**
   * O tipo de anúncio, quando o vendedor escolheu um.
   *
   * Ausente é o caminho normal: a função prefere o grátis sozinha. Vem
   * preenchido só na segunda tentativa, depois de o Mercado Livre recusar o
   * grátis e o vendedor aceitar publicar como pago — ver
   * `precisa_escolher_tipo_de_anuncio` mais abaixo.
   */
  listing_type_id?: string;
  /**
   * Valores que o próprio vendedor informou para atributos obrigatórios que a
   * FullEstoque não sabe preencher (idade mínima, quantidade de peças...), por id
   * do atributo: { MIN_RECOMMENDED_AGE: "3 anos" }. Chega na segunda tentativa,
   * depois de a função devolver `atributos_faltando` e a tela perguntar.
   */
  atributos_informados?: Record<string, string>;
}

/**
 * A idade mínima escrita na descrição do fornecedor.
 *
 * "Idade recomendada: a partir de 6 anos", "indicado para +8 anos",
 * "Idade: 3+". Só aceita quando há uma idade só — duas idades diferentes no
 * texto (ex.: "3 anos" e "8 anos") é dúvida, e dúvida volta para o vendedor.
 */
function idadeNoTexto(texto: string): string | null {
  const achadas = new Set<number>();
  const padroes = [
    /(?:idade|a partir de|acima de|maiores de|indicad[oa] para|recomendad[oa] para)[^\d\n]{0,25}\+?\s*(\d{1,2})\s*\+?\s*anos/gi,
    /(?:idade|a partir de|acima de|maiores de)[^\d\n]{0,25}(\d{1,2})\s*\+/gi,
    /\+\s*(\d{1,2})\s*anos/gi,
  ];

  for (const padrao of padroes) {
    for (const casado of texto.matchAll(padrao)) {
      const idade = Number(casado[1]);
      if (idade >= 0 && idade <= 18) achadas.add(idade);
    }
  }

  return achadas.size === 1 ? `${[...achadas][0]} anos` : null;
}

/**
 * O nome que o vendedor entende para cada tipo de anúncio.
 *
 * O Mercado Livre devolve `name` junto do id, mas nem sempre — e quando
 * devolve, vem em espanhol em parte das contas. Com id conhecido, o nome sai
 * daqui; com id novo, cai no próprio id, que é melhor do que nada.
 */
const NOME_DO_TIPO: Record<string, string> = {
  free: "Grátis",
  bronze: "Bronze",
  silver: "Prata",
  gold: "Ouro",
  gold_special: "Clássico",
  gold_pro: "Premium",
};

function nomeDoTipoDeAnuncio(tipo: { id: string; name?: string }): string {
  return NOME_DO_TIPO[tipo.id] ?? tipo.name ?? tipo.id;
}

// Traduz erros conhecidos e recorrentes da API do Mercado Livre em mensagens
// amigáveis para o vendedor, já indicando o que fazer. Cobre casos que
// acontecem na conta do vendedor (não são bugs do FullEstoque) e que, sem essa
// tradução, apareceriam como um erro genérico e confuso.
function traduzirErroMercadoLivre(itemData: any): string | null {
  const message = itemData?.message ?? "";
  const cause = Array.isArray(itemData?.cause) ? itemData.cause : [];
  const causeCodes = cause.map((c: any) => c?.code ?? "").join(" ");
  const causeMessages = cause.map((c: any) => c?.message ?? "").join(" ");

  if (message === "seller.unable_to_list" || causeCodes.includes("rejected_by_regulations")) {
    return "Sua conta do Mercado Livre ainda não está habilitada para vender. Costuma ser pendência de cadastro: endereço fiscal incompleto, documento não validado ou dados do Mercado Pago faltando. Abra 'Minha conta' no Mercado Livre e resolva o que ele apontar — pessoa física com CPF pode vender, então nem sempre é caso de abrir CNPJ.";
  }

  if (/seller_package/.test(causeCodes) || /seller_package/.test(causeMessages) || /seller_package/.test(message)) {
    return "Este produto ainda não tem as medidas da embalagem (altura, largura, comprimento e peso), e o Mercado Livre não cria o anúncio sem elas. Elas vêm do fornecedor na sincronização do catálogo, que roda duas vezes por dia — se o produto é novo, tente de novo depois da próxima rodada. Se continuar, avise o suporte do FullEstoque com o nome do produto: significa que o fornecedor não publicou a medida.";
  }

  if (causeCodes.includes("address_pending")) {
    return "Falta confirmar o endereço fiscal da sua conta do Mercado Livre. Acesse 'Seu perfil' nas configurações da conta para revisar.";
  }

  if (causeCodes.includes("item.attributes.missing_required")) {
    return "Essa categoria do Mercado Livre exige informações adicionais do produto (como marca ou modelo) que ainda não conseguimos preencher automaticamente.";
  }

  if (causeCodes.includes("item.title.invalid_length") || causeCodes.includes("item.title")) {
    return "O título do anúncio não atende às regras do Mercado Livre (muito curto, muito longo ou com caracteres inválidos). Revise o título do produto.";
  }

  if (causeCodes.includes("item.price")) {
    return "O preço informado não é aceito pelo Mercado Livre para esta categoria. Revise o valor de venda.";
  }

  // Vem sem `cause`, só com `error` no corpo — por isso é testado pela mensagem
  // e pelo campo de erro, e não pelos códigos de causa.
  const erro = String(itemData?.error ?? "");

  if (
    erro.includes("listing_type.temporarily_unavailable") ||
    message.toLowerCase().includes("listing type is temporarily unavailable")
  ) {
    return (
      'O Mercado Livre respondeu que o anúncio grátis está indisponível no momento e pediu para tentar de novo. ' +
      'Aguarde alguns minutos e publique outra vez. ' +
      'Se o erro insistir, é provável que a cota de anúncios grátis da sua conta tenha acabado — nesse caso só dá para publicar como anúncio pago, que tem comissão por venda.'
    );
  }

  // O nome do campo faltando vem no texto da causa, nao em `message` — la
  // chega so "body.required_fields".
  if (causeCodes.includes("body.required_fields") && causeMessages.includes("family_name")) {
    return "O Mercado Livre mudou como esta categoria recebe o nome do anúncio e recusou as duas formas conhecidas. Avise o suporte do FullEstoque com o texto técnico abaixo.";
  }

  if (causeCodes.includes("item.available_quantity")) {
    return "O Mercado Livre não aceitou a quantidade de unidades deste anúncio. Anúncio grátis aceita apenas 1 unidade.";
  }

  return null;
}

/**
 * A recusa foi sobre o NOME do anúncio?
 *
 * É o que decide se vale repetir a publicação na outra forma. Qualquer outro
 * motivo — preço, foto, atributo, conta sem permissão — daria o mesmo erro
 * das duas maneiras.
 */
function recusouPeloNome(itemData: any): boolean {
  const cause = Array.isArray(itemData?.cause) ? itemData.cause : [];

  const texto = [
    itemData?.message ?? "",
    itemData?.error ?? "",
    ...cause.map((c: any) => `${c?.code ?? ""} ${c?.message ?? ""}`),
  ]
    .join(" ")
    .toLowerCase();

  // "family_name" e "family name" aparecem escritos das duas formas pela
  // própria API, conforme o erro.
  return (
    texto.includes("family_name") ||
    texto.includes("family name") ||
    texto.includes("[title]")
  );
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabase = createClient(
    urlDoProjeto()!,
    chaveSecreta()!
  );

  try {
    // 1. Validar o usuário logado
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Token de autenticação ausente" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const jwt = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabase.auth.getUser(jwt);

    if (userError || !userData?.user) {
      return new Response(
        JSON.stringify({ error: "Usuário não autenticado ou token inválido" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const vendedorId = userData.user.id;
    const body: PublishBody = await req.json();

    if (!body.announcement_title || !body.announcement_price || !body.announcement_image_url) {
      return new Response(
        JSON.stringify({ error: "Dados obrigatórios do anúncio ausentes (título, preço ou imagem)" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 1.1 O preço de custo e o fornecedor vêm do catálogo, nunca do body.
    //
    // Achado em auditoria: esta função gravava `body.supplier_price` e
    // `body.supplier_id` direto do que o front-end mandasse, sem checar nada
    // no servidor. Como o repasse ao fornecedor é `soma(orders.supplier_price)`
    // (ver migração repasse_com_identificador), um vendedor mal-intencionado
    // podia publicar com supplier_price=0,01 e pagar centavos por produto que
    // custa de verdade R$100 — ou, com um supplier_id de outro vendedor,
    // "roubar" o contato daquele fornecedor sem ele nunca ter combinado nada.
    //
    // A defesa é buscar os dois no catálogo, pelo id que o produto realmente
    // é, e ignorar o que o body disser sobre eles.
    if (!body.catalog_product_id) {
      return new Response(
        JSON.stringify({ error: "Produto do catálogo não informado." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { data: catalogProduct, error: catalogProductError } = await supabase
      .from("catalog_products")
      .select("id, supplier_id, supplier_price, altura_cm, largura_cm, comprimento_cm, peso_g")
      .eq("id", body.catalog_product_id)
      .maybeSingle();

    if (catalogProductError || !catalogProduct || !catalogProduct.supplier_id) {
      return new Response(
        JSON.stringify({ error: "Produto do catálogo não encontrado." }),
        { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supplierId = catalogProduct.supplier_id as string;
    const supplierPriceReal = Number(catalogProduct.supplier_price ?? 0);

    // 1.5 Verifica se este usuário é admin (coluna role já existente em
    // profiles). Só para role === 'admin', o título do anúncio recebe um
    // prefixo de aviso de teste — clientes reais do FullEstoque (role 'user')
    // nunca são afetados por isso.
    const { data: profileData, error: profileError } = await supabase
      .from("profiles")
      .select("role, whatsapp")
      .eq("id", vendedorId)
      .maybeSingle();

    if (profileError) {
      // Não bloqueia a publicação por causa disso, mas registra pra
      // investigar — mesmo padrão de bug já visto antes no projeto (falta
      // de GRANT para service_role causando falha silenciosa em leituras).
      console.error("Falha ao consultar profiles para checagem de admin:", profileError);
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Falha ao consultar profiles (checagem de admin)",
        detalhes: { vendedorId, profileError },
      });
    }

    const isTestAdmin = profileData?.role === "admin";
    const TEST_TITLE_PREFIX = "[TESTE - NÃO COMPRAR] ";

    // 1.6 WhatsApp é obrigatório para publicar.
    //
    //     Todo pedido deste anúncio vai parar na bancada de um fornecedor que
    //     não conhece o vendedor. Quando a devolução chega e falta o código de
    //     autorização, quando o pacote volta sem dono, quando o Flex empaca por
    //     cadastro — em todas, alguém precisa falar com ele em minutos.
    //
    //     Sem telefone, a única saída é esperar o vendedor abrir o FullEstoque. Em
    //     30/09/2026 isso custou um produto inteiro: o motorista veio duas
    //     vezes e foi embora.
    //
    //     A exigência fica aqui, e não no cadastro: quem só olha o catálogo não
    //     precisa dar telefone a ninguém. Quem vai vender, precisa.
    const whatsapp = String(profileData?.whatsapp ?? "").replace(/\D/g, "");

    if (whatsapp.length < 10) {
      return new Response(
        JSON.stringify({
          error:
            "Cadastre seu WhatsApp antes de publicar. Ele é como o fornecedor " +
            "fala com você quando um pedido seu trava — devolução esperando " +
            "código, pacote voltando, envio parado. Vá em Configurações, " +
            "preencha o WhatsApp e publique de novo.",
          whatsapp_faltando: true,
        }),
        { status: 428, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 2. Buscar a conexão ML do vendedor
    const { data: connection, error: connectionError } = await supabase
      .from("ml_connections")
      .select("*")
      .eq("user_id", vendedorId)
      // Sem filtro por status, de proposito.
      //
      // Filtrar por 'connected' aqui tornava QUALQUER queda permanente: uma
      // falha de rede marcava a conexao como caida, e a partir dai esta
      // consulta nao achava mais a linha — nem para tentar renovar. O refresh
      // token continuava valido meses no banco e ninguem o usava.
      //
      // Era isso que obrigava o vendedor a reconectar toda hora: nao era a
      // conexao que morria, era o sistema que desistia dela e nunca mais
      // tentava.
      //
      // Quem decide se o token serve e `obterAccessToken`, logo abaixo. Ele
      // renova quando da, e devolve o status para 'connected' sozinho.
      .maybeSingle();

    if (connectionError || !connection) {
      return new Response(
        JSON.stringify({ error: "Nenhuma conexão ativa com o Mercado Livre. Conecte sua conta em Integrações." }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const mlUserId = connection.external_account_id as string;

    const token = await obterAccessToken(supabase, connection);

    if (!token.ok) {
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Conexão do vendedor precisa ser refeita",
        detalhes: { motivo: token.motivo },
      });

      return new Response(
        JSON.stringify({ error: "Sua conexão com o Mercado Livre expirou. Reconecte em Integrações." }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const accessToken = token.accessToken;

    // 2.5 Checagem proativa: confirma se a conta está habilitada a vender
    // ANTES de gastar chamadas com descoberta de categoria/tipo de anúncio.
    // Evita desperdiçar tempo e retorna uma mensagem clara e acionável
    // (em vez do erro genérico "seller.unable_to_list" que a API devolveria
    // só na hora de criar o item).
    const sellerStatusResponse = await fetch(
      `https://api.mercadolibre.com/users/${mlUserId}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const sellerStatusData = await sellerStatusResponse.json();

    if (sellerStatusResponse.ok && sellerStatusData?.status?.sell?.allow === false) {
      const codes: string[] = sellerStatusData?.status?.sell?.codes ?? [];
      console.error("Conta não habilitada para vender:", codes);
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Conta não habilitada para vender no Mercado Livre",
        detalhes: sellerStatusData?.status,
      });

      // Uma pendência de cada vez confunde: a conta costuma ter mais de uma,
      // e resolver só a primeira não destrava nada. A mensagem lista todas e
      // manda o vendedor para a tela de Integrações, onde elas aparecem com
      // o que fazer e onde fazer.
      const tarefas: string[] = [];

      if (codes.includes("address_pending")) {
        tarefas.push("completar o endereço da conta, com CEP, número e complemento");
      }

      if (codes.includes("rejected_by_regulations")) {
        tarefas.push(
          "resolver o que o Mercado Livre aponta em 'Minha conta' — costuma ser documento não validado ou verificação de identidade pendente"
        );
      }

      const mensagem =
        tarefas.length > 0
          ? "O Mercado Livre ainda não liberou esta conta para vender. Falta " +
            tarefas.join("; e ") +
            ". Pessoa física com CPF pode vender: só abra CNPJ se o próprio Mercado Livre pedir. Em Integrações, no FullEstoque, a lista completa aparece com o passo a passo."
          : "O Mercado Livre ainda não liberou esta conta para vender. Abra Integrações no FullEstoque para ver a lista do que falta resolver na sua conta.";

      return new Response(
        JSON.stringify({ error: mensagem, ml_status_codes: codes }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 2.6 O remetente está configurado?
    //
    // A etiqueta sai com o endereço cadastrado na conta do vendedor, e em
    // dropshipping ele precisa ser o do fornecedor — senão a devolução volta
    // para a casa de quem não tem o que fazer com ela.
    //
    // A cobrança é aqui, e não na etiqueta, porque na etiqueta é tarde: o
    // Mercado Livre congela o endereço do envio no momento da venda, e o
    // pedido já está pago com o prazo de cancelamento correndo. Aqui o
    // vendedor está mexendo na loja, com a conta do Mercado Livre aberta.
    const bloqueio = await conferirRemetente(supabase, {
      vendedorId,
      supplierId,
      accessToken,
    });

    if (bloqueio) {
      return new Response(JSON.stringify(bloqueio.corpo), {
        status: bloqueio.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // 2.7 A etiqueta sai em térmica?
    //
    // Em A4 o fornecedor recebe uma folha com a etiqueta num pedaço e a
    // Declaração no outro, e corta com tesoura e cola com fita em toda venda
    // deste vendedor. Ele não descobre sozinho que a causa está na conta de
    // outra pessoa, e o vendedor não sente o custo — quem sente é quem despacha.
    //
    // Trava na publicação porque é o único momento anterior à venda em que dá
    // para pedir. Depois, cada pedido novo é mais uma folha cortada.
    //
    // `thermal_printer` não está na documentação; foi achado por sonda. `null`
    // é quem nunca configurou. Conta em térmica traz texto, como "ZPL2" — por
    // isso qualquer valor preenchido conta, e não `=== true`.
    try {
      const preferencias = await fetch(
        `https://api.mercadolibre.com/users/${mlUserId}/shipping_preferences`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      if (preferencias.ok) {
        const dados = await preferencias.json();
        const termica = Boolean(dados?.thermal_printer);

        // Sonda temporária: a documentação do Mercado Livre não lista o que
        // esta resposta traz — `thermal_printer` foi achado assim. A pergunta
        // agora é se ela diz que a conta tem Flex ligado, o que hoje só se
        // descobre quando a venda já chegou marcada como `self_service`.
        await supabase.from("log_integracao_ml").insert({
          contexto: "sonda-preferencias-de-envio",
          mensagem: `Campos: ${Object.keys(dados ?? {}).join(", ")}`,
          detalhes: {
            user_id: vendedorId,
            resposta: JSON.stringify(dados ?? {}).slice(0, 4000),
          },
        });

        // Aproveita a leitura para manter o painel do admin em dia — é a mesma
        // pergunta, e assim ela se responde sozinha a cada publicação.
        await supabase
          .from("ml_connections")
          .update({
            impressao_termica: termica,
            impressao_vista_em: new Date().toISOString(),
          })
          .eq("user_id", vendedorId);

        if (!termica && !isTestAdmin) {
          return new Response(
            JSON.stringify({
              error:
                "Sua conta do Mercado Livre está imprimindo etiqueta em A4. " +
                "Assim seu fornecedor recebe uma folha e precisa cortar com " +
                "tesoura e colar com fita em cada pedido seu. Troque em Vendas → " +
                "Preferências de venda → Configurações de impressão de etiqueta, " +
                "escolhendo impressora térmica, e publique de novo.",
              impressao_em_a4: true,
            }),
            { status: 428, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }
    } catch (erro) {
      // Falha de leitura não trava publicação: seria parar venda por causa de
      // um soluço da API, e o problema que isto evita é um incômodo, não um
      // pedido perdido.
      console.error("Não foi possível conferir a impressão:", erro);
    }

    // 3. Descobrir a categoria automaticamente
    //
    // A busca usa o NOME do produto, não o título do anúncio. O título é
    // cortado em 60 caracteres, que é o limite do Mercado Livre, e o corte cai
    // no meio de uma palavra — "...100 Mm Nf P" não casa com categoria
    // nenhuma. O nome vem inteiro e é o que descreve o produto de verdade.
    const termoDeBusca = (body.name || body.announcement_title || "").trim();

    const buscarCategoria = (termo: string) =>
      fetch(
        `https://api.mercadolibre.com/sites/MLB/domain_discovery/search?q=${encodeURIComponent(
          termo
        )}&limit=1`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

    let domainResponse = await buscarCategoria(termoDeBusca);
    let domainData = await domainResponse.json();
    let categoryId = domainData?.[0]?.category_id;

    // Segunda tentativa com as primeiras palavras: nome muito específico às
    // vezes não casa, enquanto "Caixa De Passagem De Agua" casa.
    if (!categoryId) {
      const termoCurto = termoDeBusca.split(/\s+/).slice(0, 5).join(" ");

      if (termoCurto && termoCurto !== termoDeBusca) {
        domainResponse = await buscarCategoria(termoCurto);
        domainData = await domainResponse.json();
        categoryId = domainData?.[0]?.category_id;
      }
    }

    /** O que cada caminho respondeu, para a falha nunca mais ser muda. */
    const tentativasDeCategoria: Array<Record<string, unknown>> = [];


    /**
     * Terceira tentativa: a categoria do MESMO produto, já publicado.
     *
     * Esta é a que não depende de o Mercado Livre manter endereço de busca
     * no ar. O catálogo é compartilhado: quando um vendedor publica o Furador
     * de Coco, fica gravado o número do anúncio dele. Outro vendedor
     * publicando o mesmo produto precisa da mesma categoria — basta ler a do
     * anúncio que já existe.
     *
     * Em 22/10 isso virou a saída principal: `domain_discovery` passou a
     * responder vazio, e busca e árvore de categorias passaram a responder
     * 403 para a aplicação. O que sobrou de pé foi `/items/{id}`, que é
     * justamente o que esta tentativa usa.
     */
    if (!categoryId && body.catalog_product_id) {
      const { data: irmaos } = await supabase
        .from('user_products')
        .select('ml_item_id')
        .eq('catalog_product_id', body.catalog_product_id)
        .not('ml_item_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(3);

      for (const irmao of irmaos ?? []) {
        const resposta = await fetch(
          `https://api.mercadolibre.com/items/${irmao.ml_item_id}`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );

        const texto = await resposta.text();

        tentativasDeCategoria.push({
          caminho: `items/${irmao.ml_item_id}`,
          http: resposta.status,
          corpo: texto.slice(0, 200),
        });

        if (!resposta.ok) continue;

        try {
          const anuncio = JSON.parse(texto);

          if (typeof anuncio?.category_id === 'string' && anuncio.category_id) {
            categoryId = anuncio.category_id;

            // O que foi aprendido aqui serve ao próximo produto da mesma
            // categoria do catálogo, inclusive um que ninguém publicou.
            if (body.announcement_category) {
              await supabase.rpc('aprender_categoria_do_ml', {
                p_categoria: body.announcement_category,
                p_ml_category_id: categoryId,
              });
            }

            await supabase.from('log_integracao_ml').insert({
              contexto: 'ml-publish-product',
              mensagem: 'Categoria veio de anúncio já publicado do mesmo produto',
              detalhes: {
                termo_buscado: termoDeBusca,
                categoria: categoryId,
                anuncio_base: irmao.ml_item_id,
              },
            });

            break;
          }
        } catch {
          // Resposta ilegível: tenta o próximo irmão.
        }
      }
    }

    /**
     * Quarta tentativa: a outra forma do mesmo endereço.
     *
     * `/sites/MLB/domain_discovery/search` responde 200 e devolve `[]` desde
     * 22/10. A forma `/domain_discovery/search?site_id=MLB` responde 403 sem
     * token — ou seja, existe e é outra porta para a mesma pergunta. Vale
     * tentar antes de recorrer à concorrência.
     */


    if (!categoryId) {
      const resposta = await fetch(
        `https://api.mercadolibre.com/domain_discovery/search?site_id=MLB&q=${encodeURIComponent(
          termoDeBusca
        )}&limit=1`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      const texto = await resposta.text();

      tentativasDeCategoria.push({
        caminho: 'domain_discovery?site_id',
        http: resposta.status,
        corpo: texto.slice(0, 300),
      });

      try {
        const lido = JSON.parse(texto);
        categoryId = Array.isArray(lido) ? lido?.[0]?.category_id : undefined;
      } catch {
        // Resposta ilegível: segue para a próxima tentativa.
      }
    }

    /**
     * Quarta tentativa: a categoria dos anúncios parecidos.
     *
     * Em 22/10/2026 o `domain_discovery` passou a responder `[]` para tudo —
     * inclusive para "celular", com e sem token. Não foi o nome do produto:
     * todos os vendedores pararam de publicar no mesmo dia.
     *
     * A busca comum do Mercado Livre continua de pé e devolve `category_id`
     * em cada resultado. A categoria mais repetida entre os primeiros
     * anúncios de "luva anti corte" é a categoria de luva anti corte — é o
     * mesmo raciocínio que o vendedor faria olhando a concorrência.
     */
    if (!categoryId) {
      const buscaResposta = await fetch(
        `https://api.mercadolibre.com/sites/MLB/search?q=${encodeURIComponent(
          termoDeBusca
        )}&limit=20`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );

      const textoDaBusca = await buscaResposta.text();

      tentativasDeCategoria.push({
        caminho: 'sites/MLB/search',
        http: buscaResposta.status,
        corpo: textoDaBusca.slice(0, 300),
      });

      if (buscaResposta.ok) {
        const busca = (() => {
          try {
            return JSON.parse(textoDaBusca);
          } catch {
            return null;
          }
        })();

        const encontrados = Array.isArray(busca?.results) ? busca.results : [];

        const votos = new Map<string, number>();

        for (const anuncio of encontrados) {
          const categoria = anuncio?.category_id;
          if (typeof categoria === "string" && categoria) {
            votos.set(categoria, (votos.get(categoria) ?? 0) + 1);
          }
        }

        const vencedora = [...votos.entries()].sort((a, b) => b[1] - a[1])[0];

        if (vencedora) {
          categoryId = vencedora[0];

          await supabase.from("log_integracao_ml").insert({
            contexto: "ml-publish-product",
            mensagem: "Categoria veio da busca, não do domain_discovery",
            detalhes: {
              termo_buscado: termoDeBusca,
              categoria: categoryId,
              votos: vencedora[1],
              anuncios_olhados: encontrados.length,
            },
          });
        }
      }
    }

    /**
     * Última tentativa: a categoria aprendida para esta categoria do catálogo.
     *
     * Serve ao produto que ninguém publicou ainda — o caso que as tentativas
     * anteriores não cobrem, e que é justamente o produto novo. "Utilidades P
     * Lar" vira a categoria do Mercado Livre que os outros produtos de
     * Utilidades usaram.
     *
     * É aproximado: dentro de uma categoria do catálogo cabe panela e cabe
     * vassoura, que lá são categorias diferentes. O vendedor ajusta no Mercado
     * Livre se quiser — e aproximado publicando é melhor que exato sem
     * publicar.
     */
    if (!categoryId && body.announcement_category) {
      const { data: aprendida } = await supabase
        .from('categorias_do_ml')
        .select('ml_category_id, anuncios')
        .eq('categoria', body.announcement_category)
        .maybeSingle();

      if (aprendida?.ml_category_id) {
        categoryId = aprendida.ml_category_id;

        await supabase.from('log_integracao_ml').insert({
          contexto: 'ml-publish-product',
          mensagem: 'Categoria veio do aprendizado por categoria do catálogo',
          detalhes: {
            termo_buscado: termoDeBusca,
            categoria_do_catalogo: body.announcement_category,
            categoria: categoryId,
            anuncios_que_sustentam: aprendida.anuncios,
          },
        });
      }
    }

    if (!categoryId) {
      console.error("Falha ao identificar categoria do Mercado Livre:", domainData);
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Falha ao identificar categoria do Mercado Livre",
        // O que CADA caminho respondeu. Sem isso a falha volta a ser muda, e
        // foi o silêncio que fez a primeira correção parecer não ter saído.
        detalhes: {
          resposta: domainData,
          termo_buscado: termoDeBusca,
          tentativas: tentativasDeCategoria,
        },
      });
      return new Response(
        JSON.stringify({
          error:
            "Não foi possível identificar automaticamente a categoria do Mercado Livre para este produto. Tente ajustar o nome do produto no catálogo para algo mais comum, como \"Caixa de Passagem PVC\".",
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 3.5 Conferir as regras da categoria ANTES de tentar criar o item.
    //
    // Cada categoria do Mercado Livre publica preço mínimo, preço máximo e se
    // aceita anúncio. Sem esta checagem o erro só aparecia na criação, como
    // "item.price.invalid", e chegava ao vendedor como "o Mercado Livre
    // recusou a criação do anúncio" — sem dizer que o problema era o preço nem
    // qual o limite.
    //
    // O endpoint é público e não gasta o token do vendedor.
    const categoriaResponse = await fetch(
      `https://api.mercadolibre.com/categories/${categoryId}`
    );

    const categoriaData = await categoriaResponse.json().catch(() => null);
    const regras = categoriaData?.settings ?? {};

    if (categoriaResponse.ok && regras.listing_allowed === false) {
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Categoria não aceita anúncios",
        detalhes: { categoryId, nome: categoriaData?.name, regras },
      });

      return new Response(
        JSON.stringify({
          error:
            `A categoria "${categoriaData?.name ?? categoryId}" que o Mercado Livre escolheu para este produto não aceita anúncios novos. Ajuste o nome do produto no catálogo para algo mais específico, para que ele caia numa categoria mais precisa.`,
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const precoPretendido = Math.round((body.announcement_price ?? 0) * 100) / 100;
    const minimo = Number(regras.minimum_price ?? 0);
    const maximo = regras.maximum_price === null ? null : Number(regras.maximum_price);

    const emReais = (valor: number) =>
      valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

    if (categoriaResponse.ok && minimo > 0 && precoPretendido < minimo) {
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Preço abaixo do mínimo da categoria",
        detalhes: { categoryId, nome: categoriaData?.name, minimo, precoPretendido },
      });

      return new Response(
        JSON.stringify({
          error:
            `O Mercado Livre exige preço mínimo de ${emReais(minimo)} na categoria "${categoriaData?.name ?? categoryId}", e seu anúncio está em ${emReais(precoPretendido)}. Aumente a margem até passar desse valor.`,
          preco_minimo: minimo,
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (categoriaResponse.ok && maximo !== null && maximo > 0 && precoPretendido > maximo) {
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Preço acima do máximo da categoria",
        detalhes: { categoryId, nome: categoriaData?.name, maximo, precoPretendido },
      });

      return new Response(
        JSON.stringify({
          error:
            `O Mercado Livre não aceita preço acima de ${emReais(maximo)} na categoria "${categoriaData?.name ?? categoryId}", e seu anúncio está em ${emReais(precoPretendido)}. Reduza a margem.`,
          preco_maximo: maximo,
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 4. Descobrir o tipo de anúncio disponível pra essa categoria/conta
    const listingTypesResponse = await fetch(
      `https://api.mercadolibre.com/users/${mlUserId}/available_listing_types?category_id=${categoryId}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    const listingTypesData = await listingTypesResponse.json();
    // A API do Mercado Livre devolve os tipos disponíveis no campo "available"
    // (não "listing_type_options" como eu tinha assumido inicialmente).
    // Preferimos "free" se estiver disponível (sem custo pro vendedor);
    // senão usamos o primeiro tipo pago da lista.
    const availableTypes: { id: string; name?: string }[] =
      listingTypesData?.available ?? [];

    // O tipo que o vendedor escolheu, quando ele escolheu — e só se a conta
    // dele realmente tem esse tipo nesta categoria. Aceitar qualquer string
    // vinda do front deixaria a publicação morrer na API do Mercado Livre.
    const tipoEscolhido = body.listing_type_id
      ? availableTypes.find((t) => t.id === body.listing_type_id)?.id
      : undefined;

    const freeType = availableTypes.find((t) => t.id === "free");
    const listingTypeId = tipoEscolhido ?? freeType?.id ?? availableTypes?.[0]?.id;

    // Os pagos, para oferecer ao vendedor quando o grátis for recusado.
    const tiposPagos = availableTypes
      .filter((t) => t.id !== "free")
      .map((t) => ({ id: t.id, nome: nomeDoTipoDeAnuncio(t) }));

    if (!listingTypesResponse.ok || !listingTypeId) {
      console.error("Falha ao identificar tipo de anúncio disponível:", listingTypesData);
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Falha ao identificar tipo de anúncio disponível",
        detalhes: listingTypesData,
      });
      return new Response(
        JSON.stringify({
          error: "Não foi possível identificar um tipo de anúncio disponível para essa categoria na sua conta.",
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 4.5 Buscar atributos obrigatórios da categoria e preencher os que
    // sabemos resolver automaticamente.
    //
    // Existem dois tipos de atributo relevantes aqui:
    //   - Texto livre (value_type: "string" ou similar), como Marca/Modelo:
    //     aceitam qualquer valor em `value_name`.
    //   - Lista fechada (value_type: "list"), como "Tipo de produto":
    //     o Mercado Livre só aceita um `value_id` dentre as opções que a
    //     própria categoria permite — não aceita texto livre. Por isso
    //     buscamos as opções (`attr.values`) e tentamos achar uma opção
    //     "genérica" (Outro/Genérico/Não especificado); se não achar,
    //     caímos na primeira opção disponível como fallback.
    //
    // Isso resolve o erro "Essa categoria do Mercado Livre também exige
    // preencher: Tipo de produto" — antes, atributos de lista fora do mapa
    // fixo caíam direto em "não resolvido" e bloqueavam a publicação.
    const categoryAttributesResponse = await fetch(
      `https://api.mercadolibre.com/categories/${categoryId}/attributes`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const categoryAttributesData = await categoryAttributesResponse.json();

    const itemAttributes: { id: string; value_name?: string; value_id?: string }[] = [];
    const unresolvedRequiredAttributes: string[] = [];

    /**
     * Os mesmos atributos, com o que a tela precisa para perguntar ao
     * vendedor: tipo do valor e unidades aceitas. Antes a publicação parava
     * com "avise o suporte" — 333 tentativas só por "Idade mínima
     * recomendada" até 27/11/2026. Agora o vendedor informa e publica.
     */
    const atributosFaltando: Array<{
      id: string;
      nome: string;
      tipo: string;
      unidades: string[];
      /** Valor já sugerido na caixa (medidas típicas da categoria). */
      sugestao?: string;
    }> = [];

    const informados = body.atributos_informados ?? {};

    // Valores padrão para atributos de texto livre com id conhecido.
    const defaultTextAttributeValues: Record<string, string> = {
      BRAND: "Genérica",
      MODEL: "Não especificado",
    };

    /**
     * Texto genérico para atributo obrigatório de texto livre desconhecido.
     *
     * Antes, atributo de texto livre fora do mapa acima caía direto em "não
     * resolvido" e bloqueava a publicação inteira — foi assim que "Número de
     * peça" travou o catálogo da MS Digital.
     *
     * Bloquear não protege ninguém: o Mercado Livre aceita texto livre nesses
     * campos, e um "Não especificado" é exatamente o que o vendedor digitaria
     * ali. O que ele NÃO faria é inventar número, e por isso os atributos
     * numéricos continuam bloqueando logo abaixo.
     */
    const TEXTO_GENERICO = "Não especificado";

    // Tipos que aceitam qualquer texto. Fora desta lista ficam number,
    // number_unit e boolean, onde um valor chutado vira dado errado no
    // anúncio em vez de campo em branco.
    const tiposDeTextoLivre = new Set(["string", "list"]);

    // Palavras que indicam uma opção "genérica" dentro de uma lista de
    // valores permitidos (ex: nas opções de "Tipo de produto", "Gênero").
    const genericValuePattern = /gen[eé]ric|outro|n[aã]o especificado|other|unissex/i;

    if (categoryAttributesResponse.ok && Array.isArray(categoryAttributesData)) {
      for (const attr of categoryAttributesData) {
        const isRequired = attr?.tags?.required === true;
        if (!isRequired) continue;

        // Caso 0: o vendedor já informou este valor na tela.
        const informado = String(informados[attr.id] ?? "").trim();
        if (informado) {
          itemAttributes.push({ id: attr.id, value_name: informado.slice(0, 255) });
          continue;
        }

        // Caso 1: atributo de texto livre com valor padrão já conhecido
        const defaultText = defaultTextAttributeValues[attr.id];
        if (defaultText) {
          itemAttributes.push({ id: attr.id, value_name: defaultText });
          continue;
        }

        // Caso 2: atributo com uma lista fechada de opções — precisa de
        // value_id, não texto livre. Detectamos isso pela PRESENÇA do array
        // `values`, não pelo campo `value_type`: o Mercado Livre pode
        // devolver `value_type: "string"` mesmo quando o atributo só aceita
        // um value_id de uma lista fechada (foi o caso real encontrado em
        // "Tipo de produto" na categoria de desempenadeiras).
        if (Array.isArray(attr.values) && attr.values.length > 0) {
          const genericOption = attr.values.find((v: any) => genericValuePattern.test(v?.name ?? ""));
          const chosen = genericOption ?? attr.values[0]; // fallback: primeira opção disponível

          itemAttributes.push({ id: attr.id, value_id: chosen.id, value_name: chosen.name });
          continue;
        }

        // Caso 3: texto livre sem valor conhecido — preenche genérico.
        if (tiposDeTextoLivre.has(String(attr?.value_type ?? "string"))) {
          itemAttributes.push({ id: attr.id, value_name: TEXTO_GENERICO });
          continue;
        }

        // Caso 4: medida cujo valor está escrito no nome do produto.
        //
        // "Copo Térmico 473ml Com Tampa" responde "Capacidade em volume"
        // sozinho. Isto não é chutar: é ler o que o fornecedor informou, na
        // unidade que a própria categoria declara aceitar.
        if (Array.isArray(attr?.allowed_units) && attr.allowed_units.length > 0) {
          const medida = medidaNoTexto(
            `${body.name ?? ""} ${body.announcement_title ?? ""}`,
            attr.allowed_units
          );

          if (medida) {
            itemAttributes.push({ id: attr.id, value_name: medida });
            continue;
          }
        }

        // Caso 4b: idade mínima escrita na descrição do fornecedor.
        if (attr.id === "MIN_RECOMMENDED_AGE") {
          const idade = idadeNoTexto(
            `${body.name ?? ""} ${body.announcement_title ?? ""}\n${body.announcement_description ?? ""}`
          );

          if (idade) {
            itemAttributes.push({ id: attr.id, value_name: idade });
            continue;
          }
        }

        // Caso 5: número, medida ou sim/não que não deu para descobrir. Aqui
        // chutar é pior do que parar: um peso ou uma voltagem errada no
        // anúncio engana o comprador. Quem sabe é o vendedor, que tem o
        // produto ou a ficha do fornecedor — a tela pergunta a ele.
        unresolvedRequiredAttributes.push(attr.name ?? attr.id);
        atributosFaltando.push({
          id: String(attr.id),
          nome: String(attr.name ?? attr.id),
          tipo: String(attr.value_type ?? "string"),
          unidades: Array.isArray(attr.allowed_units)
            ? attr.allowed_units
                .map((unidade: { id?: string; name?: string }) => String(unidade?.name ?? unidade?.id ?? ""))
                .filter((unidade: string) => unidade.length > 0)
            : [],
        });
      }
    }

    /**
     * As medidas da embalagem.
     *
     * Em 05/11 o Mercado Livre passou a recusar a criação do anúncio sem elas:
     *   [item.attribute.missing.seller_package_dimensions] The attributes
     *   [seller_package_height, seller_package_width, seller_package_length,
     *    seller_package_weight] are all required
     *
     * Elas não aparecem em /categories/{id}/attributes, que é de onde sai a
     * lista de obrigatórios acima — são atributos de envio, cobrados só na
     * hora de criar o item. Por isso entram aqui, à parte.
     *
     * Vêm do catálogo, apuradas na sincronização do fornecedor. As quatro ou
     * nenhuma: o Mercado Livre exige o conjunto, e mandar três faz a recusa
     * continuar igual.
     */
    const alturaDaEmbalagem = Number(catalogProduct.altura_cm ?? 0);
    const larguraDaEmbalagem = Number(catalogProduct.largura_cm ?? 0);
    const comprimentoDaEmbalagem = Number(catalogProduct.comprimento_cm ?? 0);
    const pesoDaEmbalagem = Number(catalogProduct.peso_g ?? 0);

    const temAsQuatroMedidas =
      alturaDaEmbalagem > 0 &&
      larguraDaEmbalagem > 0 &&
      comprimentoDaEmbalagem > 0 &&
      pesoDaEmbalagem > 0;

    if (temAsQuatroMedidas) {
      itemAttributes.push(
        { id: "SELLER_PACKAGE_HEIGHT", value_name: `${alturaDaEmbalagem} cm` },
        { id: "SELLER_PACKAGE_WIDTH", value_name: `${larguraDaEmbalagem} cm` },
        { id: "SELLER_PACKAGE_LENGTH", value_name: `${comprimentoDaEmbalagem} cm` },
        { id: "SELLER_PACKAGE_WEIGHT", value_name: `${pesoDaEmbalagem} g` }
      );
    } else {
      /**
       * O fornecedor não publicou a medida (74 produtos em 28/11/2026, como o
       * "Robô Inteligente Infantil", que nem página pública tem na MS
       * Digital). Antes isso virava erro vermelho sem saída. Agora vira as
       * quatro perguntas da caixa amarela, já preenchidas com as medidas
       * típicas da categoria que o próprio Mercado Livre usa — o vendedor
       * confere e publica com um clique.
       */
      const medidasPedidas = [
        { id: "SELLER_PACKAGE_HEIGHT", nome: "Altura da embalagem", unidade: "cm", chave: "height" },
        { id: "SELLER_PACKAGE_WIDTH", nome: "Largura da embalagem", unidade: "cm", chave: "width" },
        { id: "SELLER_PACKAGE_LENGTH", nome: "Comprimento da embalagem", unidade: "cm", chave: "length" },
        { id: "SELLER_PACKAGE_WEIGHT", nome: "Peso com a embalagem", unidade: "g", chave: "weight" },
      ];

      const informadasPeloVendedor = medidasPedidas.map((medida) => {
        const numero = parseFloat(String(informados[medida.id] ?? "").replace(",", "."));
        return Number.isFinite(numero) && numero > 0 ? numero : null;
      });

      if (informadasPeloVendedor.every((numero) => numero !== null)) {
        medidasPedidas.forEach((medida, i) => {
          itemAttributes.push({ id: medida.id, value_name: `${informadasPeloVendedor[i]} ${medida.unidade}` });
        });
      } else {
        let tipicas: Record<string, unknown> = {};
        try {
          const resposta = await fetch(
            `https://api.mercadolibre.com/categories/${categoryId}/shipping_preferences`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (resposta.ok) tipicas = (await resposta.json())?.dimensions ?? {};
        } catch {
          // Sem sugestão, a caixa só aparece vazia.
        }

        for (const medida of medidasPedidas) {
          const tipica = Number(tipicas[medida.chave]);
          unresolvedRequiredAttributes.push(medida.nome);
          atributosFaltando.push({
            id: medida.id,
            nome: medida.nome,
            tipo: "number_unit",
            unidades: [medida.unidade],
            ...(Number.isFinite(tipica) && tipica > 0 ? { sugestao: String(Math.round(tipica)) } : {}),
          });
        }
      }
    }

    if (unresolvedRequiredAttributes.length > 0) {
      console.error(
        "Categoria exige atributos que não sabemos preencher automaticamente:",
        unresolvedRequiredAttributes
      );

      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Categoria exige atributos obrigatórios não suportados automaticamente",
        detalhes: { categoryId, unresolvedRequiredAttributes },
      });
      return new Response(
        JSON.stringify({
          error: `O Mercado Livre pede um dado deste produto que a FullEstoque não tem: ${unresolvedRequiredAttributes.join(", ")}. Confira na embalagem ou com o fornecedor e informe para publicar.`,
          atributos_faltando: atributosFaltando,
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 5. Criar o item no Mercado Livre
    // Título com prefixo de teste aplicado somente para role 'admin' —
    // clientes reais do FullEstoque publicam com o título normal, sem prefixo.
    const tituloFinal = isTestAdmin
      ? `${TEST_TITLE_PREFIX}${body.announcement_title}`.slice(0, 60)
      : body.announcement_title.slice(0, 60); // ML limita título a 60 caracteres

    // O Mercado Livre aceita no máximo 2 casas decimais para o Real (BRL).
    // Preços calculados por margem/porcentagem no front-end podem gerar
    // valores como 10.925 — arredondamos aqui como proteção final antes
    // de enviar, mesmo que o ideal seja também corrigir isso na origem.
    const precoFinal = Math.round(body.announcement_price * 100) / 100;

    // Quantidade do anúncio.
    //
    // O ANÚNCIO GRÁTIS ACEITA UMA UNIDADE E SÓ. O Mercado Livre recusa a
    // publicação inteira com 400 e a mensagem:
    //
    //   "Available quantity max. value is 1 for category MLB1893,
    //    condition new and listing type free"
    //
    // Como a função prefere o tipo grátis sempre que ele existe — para não
    // cobrar do vendedor —, na prática quase todo anúncio daqui cai nesse
    // limite. Subir a quantidade sem olhar o tipo derrubou a publicação de
    // todos os produtos.
    //
    // Em anúncio pago o limite não existe, e aí vale usar mais de uma unidade:
    // com 1, o anúncio pausa por falta de estoque na primeira venda e some da
    // busca até alguém repor na mão. Nada disso tem a ver com o estoque do
    // fornecedor, que o FullEstoque não conhece — é só por quantas vendas o
    // anúncio se sustenta.
    const ehAnuncioGratis = listingTypeId === "free";

    const quantidadeDoAnuncio = ehAnuncioGratis
      ? 1
      : Math.min(999, Math.max(1, Math.floor(Number(body.announcement_quantity) || 10)));

    // O corpo do anúncio, sem o nome.
    //
    // O nome é a parte que muda conforme o modelo de publicação da categoria,
    // e por isso entra depois — ver a lista de tentativas logo abaixo.
    const itemBase = {
      category_id: categoryId,
      price: precoFinal,
      currency_id: "BRL",
      available_quantity: quantidadeDoAnuncio,
      buying_mode: "buy_it_now",
      listing_type_id: listingTypeId,
      condition: "new",
      pictures: montarFotos(body),
      attributes: itemAttributes,
    };

    /**
     * O Mercado Livre tem dois modelos de publicação convivendo, e a mesma
     * conta cai num ou noutro conforme a categoria.
     *
     * MODELO NOVO ("User Product"): o nome vem em `family_name`, e mandar
     * `title` junto é recusado —
     *   "The fields [title] are invalid for requested call."
     *
     * MODELO ANTIGO: o nome vem em `title`, e `family_name` não existe —
     *   "The body does not contains some or none of the following
     *    properties [family_name]" quando falta,
     *   "The field family name is invalid" quando sobra.
     *
     * Não existe jeito de perguntar de fora em qual modelo a categoria está.
     * A documentação diz que `title` ainda é aceito por compatibilidade, e
     * na prática não é — foi assim que a publicação dos clientes parou.
     *
     * Então tenta os dois, nesta ordem, e para no primeiro que o Mercado
     * Livre aceitar. O modelo novo vem primeiro porque é para onde as
     * categorias estão migrando.
     */
    const tentativas: { nome: string; corpo: Record<string, unknown> }[] = [
      { nome: "family_name", corpo: { family_name: tituloFinal, ...itemBase } },
      { nome: "title", corpo: { title: tituloFinal, ...itemBase } },
    ];

    const criarItem = (corpo: Record<string, unknown>) =>
      fetch("https://api.mercadolibre.com/items", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(corpo),
      });

    let createItemResponse!: Response;
    let itemData: any;

    for (const tentativa of tentativas) {
      createItemResponse = await criarItem(tentativa.corpo);
      itemData = await createItemResponse.json();

      if (createItemResponse.ok) {
        break;
      }

      // Só vale insistir quando a recusa foi sobre o nome. Preço, foto,
      // atributo ou conta bloqueada dão o mesmo erro nas duas formas — repetir
      // seria só uma publicação a mais para o Mercado Livre recusar de novo.
      if (!recusouPeloNome(itemData)) {
        break;
      }

      console.warn(
        `Mercado Livre recusou o anúncio por ${tentativa.nome}; tentando a outra forma.`
      );
    }

    if (!createItemResponse.ok) {
      console.error("Falha ao criar item no Mercado Livre:", itemData);
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: "Falha ao criar item no Mercado Livre",
        detalhes: itemData,
      });
      const mensagemAmigavel = traduzirErroMercadoLivre(itemData);

      /**
       * O anúncio grátis recusado não é mais fim de linha.
       *
       * O Mercado Livre lista "free" como disponível PARA A CATEGORIA mesmo
       * quando a cota de anúncios grátis DAQUELA CONTA já acabou. A criação
       * então falha com `listing_type.temporarily_unavailable` — foram 759
       * das últimas 1000 recusas, todo dia, e o vendedor só via um pedido
       * para "tentar de novo" que nunca ia dar certo.
       *
       * Aqui ele passa a receber a saída junto com o problema: os tipos pagos
       * que a conta dele tem nesta categoria. Quem escolhe é ele, porque
       * anúncio pago cobra comissão por venda — o FullEstoque não troca sozinho.
       */
      const erroDoTipo = String(itemData?.error ?? "");
      const gratisIndisponivel =
        listingTypeId === "free" &&
        (erroDoTipo.includes("listing_type.temporarily_unavailable") ||
          String(itemData?.message ?? "")
            .toLowerCase()
            .includes("listing type is temporarily unavailable"));

      if (gratisIndisponivel && tiposPagos.length > 0) {
        return new Response(
          JSON.stringify({
            error:
              "Sua cota de anúncios grátis acabou nesta categoria. Dá para publicar como anúncio pago, que tem comissão por venda.",
            precisa_escolher_tipo_de_anuncio: true,
            tipos_pagos: tiposPagos,
          }),
          { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      // Corrigido: itemData.cause pode vir como array VAZIO ([]), que não é
      // null/undefined — então "??" não pulava para itemData.message como
      // deveria, escondendo a mensagem de erro real. Agora checamos se o
      // array realmente tem conteúdo antes de usá-lo.
      const causaComConteudo = Array.isArray(itemData?.cause) && itemData.cause.length > 0
        ? itemData.cause
        : (itemData?.message ?? itemData);

      return new Response(
        JSON.stringify({
          error: mensagemAmigavel ?? "O Mercado Livre recusou a criação do anúncio.",
          detalhes: causaComConteudo,
        }),
        { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const mlItemId = itemData.id as string;

    // 6. Enviar a descrição (endpoint separado na API do Mercado Livre)
    if (body.announcement_description) {
      const descricao = limparParaTextoPuro(body.announcement_description);

      // O Mercado Livre recusa POST quando o anúncio já nasce com uma
      // descrição, e nesse caso o caminho é PUT. Como não dá para saber de
      // fora qual é o caso, tenta POST e cai para PUT.
      //
      // api_version=2 em ambos: sem ele o erro vem genérico, e foi
      // justamente isso que dificultou descobrir a causa da primeira vez.
      const enviarDescricao = (metodo: "POST" | "PUT") =>
        fetch(
          `https://api.mercadolibre.com/items/${mlItemId}/description?api_version=2`,
          {
            method: metodo,
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ plain_text: descricao }),
          }
        );

      let descriptionResponse = await enviarDescricao("POST");
      let metodoUsado = "POST";

      if (!descriptionResponse.ok) {
        descriptionResponse = await enviarDescricao("PUT");
        metodoUsado = "PUT";
      }

      if (!descriptionResponse.ok) {
        // Não é crítico o bastante pra reverter o anúncio já criado — só
        // registramos o problema para investigar depois.
        const descriptionError = await descriptionResponse.json().catch(() => null);
        await supabase.from("log_integracao_ml").insert({
          contexto: "ml-publish-product",
          mensagem: `Anúncio ${mlItemId} criado, mas falhou ao salvar descrição`,
          detalhes: {
            erro: descriptionError,
            metodo_final: metodoUsado,
            tamanho_enviado: descricao.length,
            // Os primeiros caracteres ajudam a identificar conteúdo recusado
            // sem despejar a descrição inteira no log.
            inicio_do_texto: descricao.slice(0, 120),
          },
        });
      }
    }

    // 7. Salvar o produto publicado em user_products
    const { data: savedProduct, error: saveError } = await supabase
      .from("user_products")
      .insert({
        user_id: vendedorId,
        catalog_product_id: body.catalog_product_id ?? null,
        supplier_id: supplierId,
        name: body.name,
        image_url: body.image_url,
        supplier_price: supplierPriceReal,
        sale_price: body.sale_price,
        margin: body.margin,
        status: "active",
        marketplace: "Mercado Livre",
        announcement_title: tituloFinal,
        announcement_description: body.announcement_description,
        announcement_category: body.announcement_category ?? categoryId,
        announcement_price: precoFinal,
        announcement_image_url: body.announcement_image_url,
        published_at: new Date().toISOString(),
        ml_item_id: mlItemId,

        // O endereço do anúncio vinha na resposta e era jogado fora. Sem ele,
        // o vendedor via o anúncio em Meus Produtos e não tinha como abri-lo.
        permalink: itemData.permalink ?? null,
      })
      .select("*")
      .single();

    if (saveError) {
      // O anúncio JÁ FOI criado no Mercado Livre nesse ponto — não dá mais
      // pra "cancelar" silenciosamente. Registramos bem o erro pra permitir
      // reconciliar manualmente depois, mas avisamos o vendedor do estado
      // real (anúncio no ar, mas não sincronizado no FullEstoque ainda).
      await supabase.from("log_integracao_ml").insert({
        contexto: "ml-publish-product",
        mensagem: `Anúncio ${mlItemId} criado no ML, mas falhou ao salvar em user_products`,
        detalhes: saveError,
      });
      return new Response(
        JSON.stringify({
          error: "O anúncio foi publicado no Mercado Livre, mas houve uma falha ao salvar no FullEstoque. Contate o suporte informando o item " + mlItemId,
          ml_item_id: mlItemId,
          permalink: itemData.permalink,
        }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        ml_item_id: mlItemId,
        permalink: itemData.permalink,
        product: savedProduct,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("Erro em ml-publish-product:", err);
    return new Response(
      JSON.stringify({ error: "Erro interno ao publicar anúncio" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
