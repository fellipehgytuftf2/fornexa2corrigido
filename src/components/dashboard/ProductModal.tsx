import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Calculator,
  Image,
  FileText,
  AlertCircle,
  Link2,
  Truck,
  Sparkles,
  Eye,
  Rocket,
  RotateCcw,
  Upload,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { Product } from '../../types';
import { supabase } from '../../lib/supabase';
import PublishFlowOverlay from './PublishFlowOverlay';
import DeclararOrigem from './DeclararOrigem';
import { type PartesDoEndereco } from './EnderecoParaCopiar';
import { useTravaScrollDeFundo } from '../../lib/useTravaScrollDeFundo';
import {
  LIMITE_FRETE_GRATIS,
  LIMITE_PRODUTO_BARATO,
  calcularVenda,
  precoParaMargemDesejada,
  sugestaoDoDegrau79,
  type OpcoesDaConta,
} from '../../lib/taxasDoMercadoLivre';

/** Um atributo obrigatório da categoria que só o vendedor sabe preencher. */
interface AtributoFaltando {
  id: string;
  nome: string;
  /** number_unit, number, boolean ou string, como o Mercado Livre declara. */
  tipo: string;
  unidades: string[];
  /** Valor já sugerido (medidas típicas da categoria no Mercado Livre). */
  sugestao?: string;
}

/** Onde o imposto escolhido fica guardado entre um anúncio e outro. */
const CHAVE_DO_IMPOSTO = 'fornexa_imposto_pct';

interface ProductModalProps {
  product: Product;
  onClose: () => void;
}

interface MlConnection {
  id: string;
  user_id: string;
  status: 'disconnected' | 'prepared' | 'connected';
}

/**
 * Como o preço de venda é decidido.
 *
 * "lucro" é o caminho recomendado: o vendedor diz quanto quer que sobre e o
 * preço sai calculado. Os outros dois existem porque quem já trabalha com
 * margem tem o número na cabeça e não quer converter.
 */

/** Limite do Mercado Livre: acima disso o título é cortado no anúncio. */
const MAX_TITULO = 60;

/** O Mercado Livre recusa a publicação inteira se vierem mais de 10 fotos. */
const MAX_FOTOS = 10;


/**
 * Título sugerido, já dentro do limite do Mercado Livre.
 *
 * O complemento "Original com Pronta Entrega e Garantia" só entra se couber.
 * Antes ele era sempre acrescentado, e nomes de produto longos nasciam com o
 * contador em vermelho — o vendedor tinha que apagar texto antes de publicar.
 *
 * Passando do limite mesmo assim, corta no último espaço em vez de no meio da
 * palavra: título cortado no meio atrapalha a busca por categoria e fica feio
 * no anúncio.
 */
function montarTitulo(nome: string): string {
  const base = (nome || '').trim();
  const complemento = ' Original com Pronta Entrega e Garantia';

  if (base.length + complemento.length <= MAX_TITULO) {
    return base + complemento;
  }

  if (base.length <= MAX_TITULO) {
    return base;
  }

  const cortado = base.slice(0, MAX_TITULO);
  const ultimoEspaco = cortado.lastIndexOf(' ');

  return ultimoEspaco > 30 ? cortado.slice(0, ultimoEspaco) : cortado;
}

/**
 * Transforma a recusa crua do Mercado Livre em texto legível.
 *
 * A API responde de três jeitos conforme o erro: um array de causas com
 * `code` e `message`, uma frase solta, ou um objeto inteiro. Aqui os três
 * viram texto — a prioridade é nunca deixar a causa sumir, mesmo feia.
 */
function descreverDetalhe(detalhe: unknown): string {
  if (!detalhe) {
    return '';
  }

  if (typeof detalhe === 'string') {
    return detalhe;
  }

  if (Array.isArray(detalhe)) {
    const linhas = detalhe
      .map((causa) => {
        if (typeof causa === 'string') {
          return causa;
        }

        const item = causa as { code?: string; message?: string };
        const codigo = item?.code ? `[${item.code}] ` : '';

        return item?.message ? `${codigo}${item.message}` : JSON.stringify(causa);
      })
      .filter(Boolean);

    return linhas.join('\n');
  }

  try {
    return JSON.stringify(detalhe, null, 2);
  } catch {
    return String(detalhe);
  }
}

export default function ProductModal({ product, onClose }: ProductModalProps) {
  // O modal existe só enquanto está aberto, então a trava vale sempre.
  useTravaScrollDeFundo(true);


  /**
   * Título e fotos do anúncio, editáveis. Começam no que veio do catálogo e o
   * vendedor ajusta antes de publicar — o que sai daqui é o que vai para o
   * Mercado Livre.
   */
  const [titulo, setTitulo] = useState(() => montarTitulo(product.name));
  const [fotos, setFotos] = useState<string[]>(() =>
    [product.image, ...(product.images ?? [])].filter(Boolean)
  );
  const [enviandoFoto, setEnviandoFoto] = useState(false);

  /**
   * A descrição, editável. Nula enquanto o vendedor não mexe: aí vale o texto
   * sugerido logo abaixo, que acompanha o produto. Mexeu, vale o dele.
   */
  const [descricaoEditada, setDescricaoEditada] = useState<string | null>(null);
  /** O cartão que rola. Usado para levar a pessoa de volta ao topo quando a
   *  publicação é recusada e o motivo aparece lá em cima. */
  const cartaoDoModal = useRef<HTMLDivElement>(null);

  const [erroFoto, setErroFoto] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [flowStage, setFlowStage] = useState<'idle' | 'preview' | 'publishing' | 'success'>('idle');

  const [mercadoLivreConnected, setMercadoLivreConnected] = useState(false);
  const [loadingMercadoLivre, setLoadingMercadoLivre] = useState(true);
  const [mercadoLivreError, setMercadoLivreError] = useState('');

  const [publishError, setPublishError] = useState('');

  /**
   * A recusa crua do Mercado Livre, do jeito que ela chegou.
   *
   * A tradução acima cobre os erros que já vimos. Quando aparece um que
   * ninguem previu, a tela dizia so "O Mercado Livre recusou a criação do
   * anúncio" e a causa real morria no servidor — o cliente ficava travado e
   * do lado de cá não havia como saber o motivo sem ir no banco.
   *
   * Agora o motivo aparece embaixo da mensagem. É texto técnico, e está
   * marcado como tal na tela.
   */
  const [publishErrorDetalhe, setPublishErrorDetalhe] = useState('');

  /**
   * Dados que a categoria do Mercado Livre exige e a FullEstoque não tem (idade
   * mínima, quantidade de peças, medidas...). A publicação devolve a lista e
   * a tela pergunta ao vendedor, em vez de mandar ele chamar o suporte.
   */
  const [atributosFaltando, setAtributosFaltando] = useState<AtributoFaltando[]>([]);
  /** O que a FullEstoque preencheu sozinha (idade 3 anos), para ir junto no botão. */
  const [atributosAutomaticosGuardados, setAtributosAutomaticosGuardados] = useState<Record<string, string>>({});
  const [valoresDosAtributos, setValoresDosAtributos] = useState<
    Record<string, { numero: string; unidade: string; texto: string }>
  >({});

  const valorDoAtributo = (atributo: AtributoFaltando): string => {
    const valor = valoresDosAtributos[atributo.id];
    if (!valor) return '';
    if (atributo.tipo === 'number_unit') {
      const numero = valor.numero.trim().replace(',', '.');
      return numero ? `${numero} ${valor.unidade || atributo.unidades[0] || ''}`.trim() : '';
    }
    if (atributo.tipo === 'number') return valor.numero.trim().replace(',', '.');
    return valor.texto.trim();
  };

  const todosAtributosPreenchidos =
    atributosFaltando.length > 0 && atributosFaltando.every((atributo) => valorDoAtributo(atributo) !== '');

  /**
   * Os tipos de anúncio pagos, quando o grátis é recusado.
   *
   * O Mercado Livre anuncia "free" como disponível para a categoria mesmo
   * depois de a cota grátis da conta acabar, e só recusa na hora de criar.
   * Era aí que o vendedor ficava sem saída: a mensagem mandava tentar de
   * novo, e tentar de novo dava o mesmo erro. Agora a recusa vem com as
   * opções pagas da conta dele, e quem escolhe é ele — anúncio pago tem
   * comissão por venda.
   */
  const [tiposPagos, setTiposPagos] = useState<{ id: string; nome: string }[]>([]);

  /**
   * O passo do remetente, quando a publicação para por causa dele.
   *
   * Não é um erro que se lê e se fecha: é uma coisa a fazer. Por isso vira uma
   * tela própria, com o endereço e o caminho no Mercado Livre, em vez de uma
   * frase vermelha pedindo que o vendedor descubra sozinho o que fazer.
   */
  const [precisaDeclararOrigem, setPrecisaDeclararOrigem] = useState<{
    supplierId: string;
    fornecedor: string;
    endereco: PartesDoEndereco;
    cepDoFornecedor: string | null;
    origemNoEnvio: string | null;
    mudouDe: string | null;
  } | null>(null);
  const [publishedPermalink, setPublishedPermalink] = useState('');

  useEffect(() => {
    const loadMercadoLivreStatus = async () => {
      setLoadingMercadoLivre(true);
      setMercadoLivreError('');

      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();

      if (userError || !user) {
        setLoadingMercadoLivre(false);
        setMercadoLivreConnected(false);
        setMercadoLivreError('Sessão não encontrada. Faça login novamente.');
        return;
      }

      const { data, error } = await supabase
        .from('ml_connections')
        .select('id, user_id, status')
        .eq('user_id', user.id)
        .maybeSingle<MlConnection>();

      setLoadingMercadoLivre(false);

      if (error) {
        setMercadoLivreConnected(false);
        setMercadoLivreError('Não foi possível verificar a integração do Mercado Livre.');
        return;
      }

      // IMPORTANTE: só 'connected' representa uma conexão real, obtida pelo
      // fluxo OAuth de verdade (com access_token/refresh_token válidos).
      // 'prepared' era um status de placeholder que a tela de Integrações
      // usava antes de estar ligada ao OAuth de verdade — não deve mais
      // liberar a publicação de anúncios.
      const isReady = data?.status === 'connected';

      setMercadoLivreConnected(isReady);
    };

    loadMercadoLivreStatus();
  }, []);

  const supplierPrice = Number(product.supplierPrice || 0);

  /**
   * A embalagem do fornecedor, por pedido.
   *
   * Entra no custo porque é dinheiro que o vendedor deve de verdade: sai no
   * PIX do repasse. Deixá-la de fora fazia a tela prometer uma margem que o
   * extrato não confirmava.
   */
  const taxaEmbalagem = Number(product.supplierPackagingFee || 0);
  const custoDoFornecedor = supplierPrice + taxaEmbalagem;

  /**
   * A calculadora funciona como a de quem vende todo dia: três números na
   * mesma linha — preço, imposto e lucro (%) — e mexer em um ajusta o outro.
   *
   * `motor` diz qual dos dois manda. Digitou o lucro, o preço sai calculado
   * ("preço para 30% de lucro"); digitou o preço, o lucro aparece. O lucro é
   * sobre o PREÇO DE VENDA, depois de comissão, envio e imposto — é o que
   * sobra de fato de cada venda.
   */
  const [motor, setMotor] = useState<'lucro' | 'preco'>('lucro');
  const [lucroTexto, setLucroTexto] = useState('30');
  const [precoTexto, setPrecoTexto] = useState('');
  const [tipoAnuncio, setTipoAnuncio] = useState<'classico' | 'premium'>('classico');
  const [verConta, setVerConta] = useState(false);

  /** Frete grátis RÁPIDO abaixo de R$ 79: opcional e caro. Começa desligado. */
  const [freteRapido, setFreteRapido] = useState(false);

  /** Imposto sobre a venda, em %. Lembrado entre anúncios. */
  const [impostoTexto, setImpostoTexto] = useState<string>(() => {
    try {
      return localStorage.getItem(CHAVE_DO_IMPOSTO) ?? '4';
    } catch {
      return '4';
    }
  });
  const impostoPct = Math.min(50, Math.max(0, Number(impostoTexto.replace(',', '.')) || 0));

  useEffect(() => {
    try {
      localStorage.setItem(CHAVE_DO_IMPOSTO, impostoTexto);
    } catch {
      /* sem armazenamento, só não lembra */
    }
  }, [impostoTexto]);

  /** Medidas da embalagem: entram no custo de envio e aparecem na tela. */
  const [embalagem, setEmbalagem] = useState<{
    pesoG: number | null;
    altura: number | null;
    largura: number | null;
    comprimento: number | null;
  }>({ pesoG: null, altura: null, largura: null, comprimento: null });
  const pesoG = embalagem.pesoG;

  useEffect(() => {
    if (!product.id) return;
    supabase
      .from('catalog_products')
      .select('peso_g, altura_cm, largura_cm, comprimento_cm')
      .eq('id', product.id)
      .maybeSingle()
      .then(({ data }) =>
        setEmbalagem({
          pesoG: data?.peso_g ? Number(data.peso_g) : null,
          altura: data?.altura_cm ? Number(data.altura_cm) : null,
          largura: data?.largura_cm ? Number(data.largura_cm) : null,
          comprimento: data?.comprimento_cm ? Number(data.comprimento_cm) : null,
        })
      );
  }, [product.id]);

  /**
   * A comissão exata, perguntada ao Mercado Livre (`ml-taxa-do-anuncio`), para
   * os dois tipos de anúncio. Guarda o preço consultado: a porcentagem é da
   * categoria e vale para os outros preços também.
   */
  const [taxas, setTaxas] = useState<{ preco: number; classico: number | null; premium: number | null } | null>(null);

  /** O custo de envio exato do Mercado Livre (`ml-custo-de-envio`). */
  const [envioReal, setEnvioReal] = useState<{
    preco: number;
    custo: number;
    rapido: number | null;
    reputacao: string | null;
  } | null>(null);

  const taxaPct = (() => {
    const valor = tipoAnuncio === 'premium' ? taxas?.premium : taxas?.classico;
    return taxas && valor != null && taxas.preco > 0 ? valor / taxas.preco : undefined;
  })();

  const opcoesBase: OpcoesDaConta = {
    tipo: tipoAnuncio,
    pesoG,
    freteRapido,
    impostoPct,
    taxaPct,
    freteReferencia: envioReal
      ? { preco: envioReal.preco, valor: freteRapido && envioReal.rapido != null ? envioReal.rapido : envioReal.custo }
      : undefined,
  };

  const lucroAlvo = Math.max(0, Number(lucroTexto.replace(',', '.')) || 0);

  const precoPeloLucro = useMemo(
    () => precoParaMargemDesejada(custoDoFornecedor, lucroAlvo, opcoesBase),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [custoDoFornecedor, lucroAlvo, tipoAnuncio, pesoG, freteRapido, impostoPct, taxaPct, envioReal]
  );

  const precoDigitado = Number(precoTexto.replace(/\./g, '').replace(',', '.')) || 0;
  const precoDeVenda = motor === 'lucro' ? precoPeloLucro ?? 0 : precoDigitado;

  const freteObrigatorio = precoDeVenda >= LIMITE_FRETE_GRATIS;
  const usaFreteRapido = !freteObrigatorio && freteRapido;

  useEffect(() => {
    if (!(precoDeVenda > 0)) return;

    // Espera a pessoa parar de digitar: sem isso seria uma chamada por tecla.
    const relogio = setTimeout(async () => {
      const preco = Number(precoDeVenda.toFixed(2));

      const [taxa, envio] = await Promise.all([
        supabase.functions.invoke('ml-taxa-do-anuncio', { body: { preco } }),
        product.id
          ? supabase.functions.invoke('ml-custo-de-envio', {
              body: {
                preco,
                catalog_product_id: product.id,
                tipo: tipoAnuncio === 'premium' ? 'gold_pro' : 'gold_special',
              },
            })
          : Promise.resolve({ data: null }),
      ]);

      const tipos = (taxa.data as { tipos?: { listing_type_id: string; taxa: number }[] } | null)?.tipos;
      if (tipos?.length) {
        setTaxas({
          preco,
          classico: tipos.find((t) => t.listing_type_id === 'gold_special')?.taxa ?? null,
          premium: tipos.find((t) => t.listing_type_id === 'gold_pro')?.taxa ?? null,
        });
      }

      const resposta = envio.data as {
        custo_envio?: number;
        custo_frete_gratis_rapido?: number | null;
        reputacao?: string | null;
      } | null;

      if (typeof resposta?.custo_envio === 'number') {
        setEnvioReal({
          preco,
          custo: resposta.custo_envio,
          rapido: resposta.custo_frete_gratis_rapido ?? null,
          reputacao: resposta.reputacao ?? null,
        });
      }
    }, 450);

    return () => clearTimeout(relogio);
  }, [precoDeVenda, product.id, tipoAnuncio]);


  const opcoesDaConta: OpcoesDaConta = { ...opcoesBase, freteRapido: usaFreteRapido };

  const contaDaVenda = calcularVenda(precoDeVenda, custoDoFornecedor, opcoesDaConta);

  // Lucro zero ou negativo não publica. Antes era um "publicar mesmo assim?"
  // e 283 de 486 vendas desde março fecharam no prejuízo.
  const vendeNoPrejuizo = !(precoDeVenda > 0) || contaDaVenda.lucro <= 0;

  const degrau = sugestaoDoDegrau79(precoDeVenda, custoDoFornecedor, opcoesDaConta);

  const reputacaoRuim = envioReal?.reputacao === 'orange' || envioReal?.reputacao === 'red';

  /** Fixa um preço exato (botão do degrau dos R$ 79). */
  const irParaOPreco = (preco: number) => {
    setMotor('preco');
    setPrecoTexto(preco.toFixed(2).replace('.', ','));
  };

  /** Volta para o lucro sugerido. */
  const usarLucroSugerido = () => {
    setMotor('lucro');
    setLucroTexto('30');
  };



  const hasLinkedSupplier = Boolean(product.supplierId);

  const formatCurrency = (value: number) => {
    return `R$ ${Number(value || 0).toFixed(2).replace('.', ',')}`;
  };

  /**
   * Envia as fotos escolhidas para o Storage e devolve as URLs públicas.
   * Mesmo bucket que o Admin usa para as imagens do catálogo.
   */
  const adicionarFotos = async (arquivos: File[]) => {
    setEnviandoFoto(true);
    setErroFoto('');

    const espaco = MAX_FOTOS - fotos.length;
    const aceitos = arquivos.slice(0, espaco);
    const novas: string[] = [];

    for (const arquivo of aceitos) {
      const extensao = arquivo.name.split('.').pop() || 'jpg';
      const nome = `anuncio/${crypto.randomUUID()}.${extensao}`;

      const { error } = await supabase.storage
        .from('product-images')
        .upload(nome, arquivo, { cacheControl: '3600', upsert: false });

      if (error) {
        setEnviandoFoto(false);
        setErroFoto(
          /row-level security|violates|permission/i.test(error.message)
            ? 'Sua conta ainda não tem permissão para enviar fotos. Avise o suporte do FullEstoque — é ajuste do nosso lado, não da sua conta.'
            : `Não foi possível enviar a foto: ${error.message}`
        );
        return;
      }

      const { data } = supabase.storage.from('product-images').getPublicUrl(nome);
      novas.push(data.publicUrl);
    }

    setFotos((atuais) => [...atuais, ...novas]);
    setEnviandoFoto(false);

    if (arquivos.length > espaco) {
      setErroFoto(`O anúncio aceita até ${MAX_FOTOS} fotos. As excedentes foram ignoradas.`);
    }
  };

  const removerFoto = (url: string) => {
    setFotos((atuais) => atuais.filter((foto) => foto !== url));
    setErroFoto('');
  };

  /**
   * ATENÇÃO ao editar: este texto é publicado no anúncio, visível a qualquer
   * comprador ou concorrente.
   *
   * Já trouxe nome, empresa, cidade e WhatsApp do fornecedor, além do preço de
   * custo, da margem e do lucro. Na prática entregava a quem abrisse o anúncio
   * o contato para comprar direto na fonte e o número exato para cobrir a
   * oferta. Nada disso volta aqui.
   *
   * Regra: só entra o que ajuda quem vai comprar.
   *
   * O prazo do fornecedor ("2-3") também saiu: escrito na descrição, deixava o
   * comprador na dúvida, quando muitas vezes o pacote sai no mesmo dia. O
   * prazo de entrega de verdade o Mercado Livre já mostra no anúncio.
   *
   * A descrição do Mercado Livre é só texto (sem negrito nem cor), então o
   * destaque vem de maiúsculas e de uma chamada na primeira linha.
   */
  const generatedDescription = `
>>> ENVIO IMEDIATO <<<

${product.description}

Sobre este produto:
- Produto: ${product.name}
- Categoria: ${product.category}
- ENVIO IMEDIATO
- Produto novo, com garantia e pronta entrega

Compre com segurança: enviamos com código de rastreio e acompanhamento até a entrega.`;

  const descricao = descricaoEditada ?? generatedDescription.trim();

  const canSaveProduct =
    mercadoLivreConnected && hasLinkedSupplier && !loadingMercadoLivre;

  const handlePublish = async (
    listingTypeId?: string,
    /** Valores preenchidos sozinhos (ex.: idade padrão), além dos digitados. */
    atributosAutomaticos?: Record<string, string>
  ) => {
    if (!canSaveProduct || !product.supplierId) {
      return;
    }

    setPublishing(true);
    setPublishError('');
    setPublishErrorDetalhe('');
    setTiposPagos([]);

    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
      setPublishing(false);
      setPublishError('Sessão não encontrada. Faça login novamente.');
      return;
    }

    const { data: publishResult, error: publishInvokeError } = await supabase.functions.invoke<{
      success?: boolean;
      error?: string;
      ml_item_id?: string;
      permalink?: string;
    }>('ml-publish-product', {
      body: {
        catalog_product_id: product.id ?? null,
        supplier_id: product.supplierId,
        name: product.name,
        image_url: fotos[0] || product.image,
        supplier_price: supplierPrice,
        sale_price: precoDeVenda,
        // O que se grava como margem é o que sobra de verdade, não o
        // acréscimo sobre o custo: era esse número que fazia o Financeiro
        // mostrar lucro onde havia prejuízo.
        margin: contaDaVenda.lucro,
        // O que vai para o anúncio é o que o vendedor revisou na tela, não o
        // texto gerado: ele pode ter ajustado título e fotos.
        announcement_title: titulo.trim().slice(0, MAX_TITULO),
        // A descrição também: o que vai é o texto que ele revisou.
        announcement_description: descricao.trim(),
        announcement_category: product.category,
        announcement_price: precoDeVenda,
        announcement_image_url: fotos[0] || product.image,
        announcement_image_urls: fotos.slice(1),
        // Só vai preenchido na segunda tentativa, depois de o vendedor
        // escolher publicar como pago.
        // O tipo que o vendedor escolheu na calculadora. Antes, "Clássico" ia
        // vazio e a publicação preferia o anúncio Grátis quando a conta
        // tinha — pouca exposição e uma conta diferente da que ele viu.
        listing_type_id: listingTypeId ?? (tipoAnuncio === 'premium' ? 'gold_pro' : 'gold_special'),
        // O que o vendedor informou para os atributos que a FullEstoque não tem.
        atributos_informados: {
          ...Object.fromEntries(
            atributosFaltando
              .map((atributo) => [atributo.id, valorDoAtributo(atributo)] as const)
              .filter(([, valor]) => valor !== '')
          ),
          ...atributosAutomaticos,
        },
      },
    });

    if (publishInvokeError || !publishResult?.success) {
      setPublishing(false);

      // IMPORTANTE: quando a Edge Function retorna um status diferente de
      // 2xx (ex: 422), o supabase-js sinaliza isso como "error" e NÃO
      // preenche "data" com o corpo da resposta — mesmo que a função tenha
      // devolvido um JSON com uma mensagem específica. Por isso, nesse
      // caso, precisamos ler o corpo da resposta manualmente a partir de
      // publishInvokeError.context (um objeto Response).
      let mensagemEspecifica: string | undefined = publishResult?.error;
      let detalheCru: unknown;
      let corpoDoErro: Record<string, unknown> | undefined;

      const errorContext = (
        publishInvokeError as {
          context?: { json?: () => Promise<{ error?: string; detalhes?: unknown }> };
        } | null
      )?.context;

      if (!mensagemEspecifica && errorContext?.json) {
        try {
          const errorBody = await errorContext.json();
          mensagemEspecifica = errorBody?.error;
          detalheCru = errorBody?.detalhes;
          corpoDoErro = errorBody as Record<string, unknown>;
        } catch {
          // Se não der pra ler o corpo (ex: não é JSON), seguimos com a
          // mensagem genérica abaixo.
        }
      }

      // Falta configurar o remetente. Isso não é mensagem de erro, é um passo:
      // abre a tela que ensina, e a publicação continua depois dela.
      if (corpoDoErro?.precisa_declarar_origem) {
        setFlowStage('idle');
        setPrecisaDeclararOrigem({
          supplierId: String(corpoDoErro.supplier_id ?? product.supplierId),
          fornecedor: String(corpoDoErro.fornecedor ?? 'seu fornecedor'),
          endereco: (corpoDoErro.endereco_em_partes ?? {}) as PartesDoEndereco,
          cepDoFornecedor: (corpoDoErro.cep_do_fornecedor as string) ?? null,
          origemNoEnvio: (corpoDoErro.origem_no_envio as string) ?? null,
          mudouDe: (corpoDoErro.mudou_de as string) ?? null,
        });
        return;
      }

      // A categoria pede um dado que só o vendedor sabe: a tela pergunta.
      if (Array.isArray(corpoDoErro?.atributos_faltando) && corpoDoErro.atributos_faltando.length > 0) {
        const recebida = corpoDoErro.atributos_faltando as AtributoFaltando[];

        /**
         * Idade mínima: 3 anos, sem perguntar.
         *
         * É o "Recomendado a partir dos 3 anos" das embalagens de brinquedo,
         * e era o que mais travava publicação (333 tentativas). Decisão do
         * dono da FullEstoque em 27/11/2026: preencher sozinho. Se a descrição
         * do fornecedor traz outra idade, a função de publicar já usa a dela
         * antes de chegar aqui.
         */
        const automaticos: Record<string, string> = {};
        for (const atributo of recebida) {
          if (atributo.id === 'MIN_RECOMMENDED_AGE') {
            const anos = atributo.unidades.find((unidade) => /ano/i.test(unidade)) ?? atributo.unidades[0] ?? 'anos';
            automaticos[atributo.id] = `3 ${anos}`;
          }
        }

        const lista = recebida.filter((atributo) => !(atributo.id in automaticos));

        // Só faltava o que a FullEstoque preenche sozinha: publica de novo na hora,
        // sem mostrar caixa nenhuma. Uma vez só — se voltar, a caixa aparece.
        if (lista.length === 0 && !atributosAutomaticos) {
          await handlePublish(listingTypeId, automaticos);
          return;
        }

        setFlowStage('idle');
        setAtributosAutomaticosGuardados(automaticos);
        setAtributosFaltando(lista);
        setValoresDosAtributos((atuais) => {
          const novos = { ...atuais };
          for (const atributo of lista) {
            novos[atributo.id] ??= { numero: atributo.sugestao ?? '', unidade: atributo.unidades[0] ?? '', texto: '' };
          }
          return novos;
        });
        setPublishError('');
        setPublishErrorDetalhe('');
        window.scrollTo?.({ top: 0 });
        return;
      }

      // A cota de anúncio grátis acabou. Não é erro para ler e fechar: é uma
      // escolha, e as opções vêm junto na resposta.
      if (corpoDoErro?.precisa_escolher_tipo_de_anuncio) {
        setFlowStage('idle');
        setTiposPagos(
          (corpoDoErro.tipos_pagos as { id: string; nome: string }[] | undefined) ?? []
        );
      }

      setPublishError(
        mensagemEspecifica ??
          'Não foi possível publicar o anúncio no Mercado Livre. Tente novamente.'
      );

      setPublishErrorDetalhe(descreverDetalhe(detalheCru));
      return;
    }

    setPublishing(false);
    setAtributosFaltando([]);
    setPublishedPermalink(publishResult.permalink ?? '');

    // Abaixo de R$ 79 o anúncio fica com o frete grátis rápido do jeito que a
    // calculadora mostrou: desligado, salvo se o vendedor ligou. Sem isso ele
    // herdava a preferência da conta e pagava R$ 12,95 ou mais por venda.
    // Não segura a tela: se falhar, o anúncio já está no ar e fica registrado.
    if (publishResult.ml_item_id && precoDeVenda < LIMITE_FRETE_GRATIS) {
      void supabase.functions.invoke('ml-frete-rapido', {
        body: { item_id: publishResult.ml_item_id, ligado: usaFreteRapido },
      });
    }
  };

  /**
   * Publicar no vermelho exige confirmar.
   *
   * Em 09/10 medimos 135 vendas reais: a comissão nunca foi os 12% que a tela
   * supunha, e o frete existe mesmo abaixo de R$ 79 — onde a tela dizia zero.
   * Com a conta certa, 7 de cada 8 vendas da faixa de R$ 15 a 25 deram
   * prejuízo, de R$ 4 a R$ 32 cada.
   *
   * Ninguém escolheu isso: o preço foi definido olhando um lucro que não
   * existia. O aviso em vermelho já aparece ao lado da conta; a confirmação
   * existe para que publicar no prejuízo seja decisão, e não distração.
   */
  const handlePublishClick = () => {
    if (vendeNoPrejuizo) return;

    // Publicar publica. A prévia virou um botão à parte, logo abaixo: ela era
    // uma parada obrigatória no meio do caminho, e obrigar quem já sabe o que
    // está publicando a confirmar duas vezes só atrasa.
    setFlowStage('publishing');
    handlePublish();
  };

  const confirmarPublicacao = () => {
    if (vendeNoPrejuizo) return;
    setFlowStage('publishing');
    handlePublish();
  };

  const handlePublishingDone = () => {
    if (publishError) {
      setFlowStage('idle');

      // A recusa volta para o formulário, e o formulário continua rolado onde
      // a pessoa estava quando clicou em publicar: lá embaixo, no botão. O
      // motivo da recusa aparece em vermelho no topo do cartão — ou seja,
      // fora da tela. Dava a impressão de que a publicação sumiu sem dizer
      // nada.
      //
      // O salto é instantâneo, e não suave: a faixa vermelha é a primeira
      // coisa que tem que ser lida, não uma viagem para assistir.
      requestAnimationFrame(() => {
        cartaoDoModal.current?.scrollTo({ top: 0 });
      });

      return;
    }

    setFlowStage('success');
  };

  const loadingRequiredData = loadingMercadoLivre;

  // O modal e desenhado direto no corpo do documento, fora da arvore da
  // pagina.
  //
  // Dentro da pagina ele disputava camada com o cabecalho e com o menu, e
  // perdia de formas dificeis de prever: `backdrop-filter`, `sticky` e
  // `transform` criam contextos de empilhamento proprios, e o navegador
  // compoe alguns deles acima do modal mesmo com z-index menor. O resultado
  // era uma faixa do cabecalho aparecendo nitida por cima do fundo
  // escurecido — e cada tentativa de consertar por z-index descobria outro
  // elemento fazendo o mesmo.
  //
  // Preso ao corpo, o modal nao tem nenhum ancestral capaz de competir com
  // ele. A classe inteira de problema deixa de existir.
  return createPortal(
    <>
      {/* O modal fica parado e o conteúdo rola por dentro dele.

          A altura é calc(100vh - 2rem), e não um valor em vh solto: o
          envoltório tem p-4 de folga, então pedir 92vh dava 92vh mais 32px e
          estourava a tela em janela baixa — o cartão era cortado em cima e
          embaixo ao mesmo tempo, sumindo o X e o botão de publicar juntos.
          Descontando a folga, ele nunca passa do que cabe. */}
      <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
        <div
          ref={cartaoDoModal}
          className="bg-white dark:bg-navy-800 rounded-2xl w-full max-w-6xl max-h-[calc(100vh-2rem)] overflow-y-auto shadow-2xl animate-fade-in"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between p-5 border-b border-gray-200 dark:border-navy-700 sticky top-0 bg-white dark:bg-navy-800 z-10">
            <div>
              <h2 className="text-lg font-semibold text-navy-900 dark:text-white">
                Preparar anúncio automático
              </h2>

              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                Escolha o preço ou o lucro e publique.
              </p>
            </div>

            <button
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-navy-700 transition-colors"
            >
              <X className="w-5 h-5 text-gray-500 dark:text-slate-400" />
            </button>
          </div>

          <div className="p-5 space-y-6">
            {loadingMercadoLivre && (
              <div className="bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 rounded-xl p-4 flex items-center gap-3">
                <div className="w-5 h-5 border-2 border-gray-300 border-t-black dark:border-navy-600 dark:border-t-white rounded-full animate-spin" />

                <p className="text-sm text-gray-600 dark:text-slate-400">
                  Verificando integração com Mercado Livre no Supabase...
                </p>
              </div>
            )}

            {!loadingMercadoLivre && !mercadoLivreConnected && (
              <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-xl p-4 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-yellow-700 dark:text-yellow-400 mt-0.5" />

                <div className="flex-1">
                  <p className="text-yellow-700 dark:text-yellow-400 text-sm font-medium">
                    Prepare a conexão com o Mercado Livre antes de salvar o anúncio
                  </p>

                  <p className="text-yellow-700 dark:text-yellow-400 text-sm mt-1">
                    Para seguir o fluxo correto do FullEstoque, primeiro vá até Integrações e prepare a conexão do Mercado Livre.
                  </p>
                </div>
              </div>
            )}

            {mercadoLivreError && (
              <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-700 dark:text-red-400 mt-0.5" />

                <p className="text-red-700 dark:text-red-400 text-sm font-medium">
                  {mercadoLivreError}
                </p>
              </div>
            )}

            {atributosFaltando.length > 0 && (
              <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4">
                <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                  O Mercado Livre pede {atributosFaltando.length === 1 ? 'um dado' : 'alguns dados'} deste produto
                </p>
                <p className="mt-1 text-xs text-amber-800/80 dark:text-amber-200/80">
                  Confira na embalagem, na descrição ou com o fornecedor. Informação errada no anúncio engana o comprador.
                </p>
                {atributosFaltando.some((atributo) => atributo.id.startsWith('SELLER_PACKAGE_')) && (
                  <p className="mt-1 text-xs text-amber-800/80 dark:text-amber-200/80">
                    O fornecedor não informou as medidas da embalagem. Já deixamos as medidas típicas desta categoria no
                    Mercado Livre — ajuste se a caixa for maior ou mais pesada, porque o frete é cobrado por elas.
                  </p>
                )}

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {atributosFaltando.map((atributo) => {
                    const valor = valoresDosAtributos[atributo.id] ?? { numero: '', unidade: '', texto: '' };
                    const mudar = (parte: Partial<typeof valor>) =>
                      setValoresDosAtributos((atuais) => ({ ...atuais, [atributo.id]: { ...valor, ...parte } }));
                    const ehNumero = atributo.tipo === 'number' || atributo.tipo === 'number_unit';

                    return (
                      <label key={atributo.id} className="block">
                        <span className="block text-xs font-medium text-amber-900 dark:text-amber-200 mb-1">
                          {atributo.nome}
                        </span>
                        <span className="flex gap-2">
                          {ehNumero ? (
                            <input
                              inputMode="decimal"
                              value={valor.numero}
                              onChange={(evento) => mudar({ numero: evento.target.value.replace(/[^\d.,]/g, '').slice(0, 8) })}
                              placeholder="0"
                              className="min-w-0 flex-1 h-10 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-navy-900 px-3 text-sm text-navy-900 dark:text-white outline-none focus:ring-2 focus:ring-amber-400/40"
                            />
                          ) : atributo.tipo === 'boolean' ? (
                            <select
                              value={valor.texto}
                              onChange={(evento) => mudar({ texto: evento.target.value })}
                              className="min-w-0 flex-1 h-10 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-navy-900 px-3 text-sm text-navy-900 dark:text-white"
                            >
                              <option value="">Escolha</option>
                              <option value="Sim">Sim</option>
                              <option value="Não">Não</option>
                            </select>
                          ) : (
                            <input
                              value={valor.texto}
                              onChange={(evento) => mudar({ texto: evento.target.value.slice(0, 120) })}
                              className="min-w-0 flex-1 h-10 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-navy-900 px-3 text-sm text-navy-900 dark:text-white outline-none focus:ring-2 focus:ring-amber-400/40"
                            />
                          )}
                          {atributo.tipo === 'number_unit' && atributo.unidades.length > 0 && (
                            <select
                              value={valor.unidade || atributo.unidades[0]}
                              onChange={(evento) => mudar({ unidade: evento.target.value })}
                              className="h-10 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-navy-900 px-2 text-sm text-navy-900 dark:text-white"
                            >
                              {atributo.unidades.map((unidade) => (
                                <option key={unidade} value={unidade}>
                                  {unidade}
                                </option>
                              ))}
                            </select>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setFlowStage('publishing');
                    handlePublish(undefined, atributosAutomaticosGuardados);
                  }}
                  disabled={publishing || !todosAtributosPreenchidos}
                  className="mt-4 px-4 py-2 rounded-lg bg-black hover:bg-gray-900 text-white text-sm font-semibold transition-colors disabled:opacity-50"
                >
                  {publishing ? 'Publicando…' : 'Publicar com esses dados'}
                </button>
              </div>
            )}

            {publishError && (
              <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-700 dark:text-red-400 mt-0.5" />

                <div className="flex-1 min-w-0">
                  <p className="text-red-700 dark:text-red-400 text-sm font-medium">
                    {publishError}
                  </p>

                  {tiposPagos.length > 0 && (
                    <div className="mt-3">
                      <p className="text-red-700/80 dark:text-red-400/80 text-xs mb-2">
                        Publicar como anúncio pago (a comissão só é cobrada
                        quando vender):
                      </p>

                      <div className="flex flex-wrap gap-2">
                        {tiposPagos.map((tipo) => (
                          <button
                            key={tipo.id}
                            type="button"
                            onClick={() => {
                              setFlowStage('publishing');
                              handlePublish(tipo.id);
                            }}
                            disabled={publishing}
                            className="px-4 py-2 rounded-lg bg-black hover:bg-gray-900 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                          >
                            {tipo.nome}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {publishErrorDetalhe && (
                    <div className="mt-3">
                      <p className="text-red-700/70 dark:text-red-400/70 text-xs mb-1">
                        Resposta do Mercado Livre (envie este texto ao suporte):
                      </p>

                      <pre className="text-red-800 dark:text-red-300 text-xs bg-red-100/60 dark:bg-red-950/40 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-words">
                        {publishErrorDetalhe}
                      </pre>
                    </div>
                  )}
                </div>
              </div>
            )}

            {mercadoLivreConnected && !hasLinkedSupplier && (
              <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-700 dark:text-red-400 mt-0.5" />

                <div className="flex-1">
                  <p className="text-red-700 dark:text-red-400 text-sm font-medium">
                    Produto sem fornecedor vinculado
                  </p>

                  <p className="text-red-700 dark:text-red-400 text-sm mt-1">
                    Este produto precisa ter um supplier_id na tabela catalog_products para ser salvo corretamente em Meus Anúncios.
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-[1fr_360px] gap-6">
              <div className="space-y-6">
                <div className="bg-white dark:bg-navy-800 border border-gray-200 dark:border-navy-700 rounded-xl overflow-hidden">
                  {/* O nome do produto e a categoria. A prévia que existia
                      acima repetia isto, mais a descrição — tudo aparecendo de
                      novo, editável, poucos centímetros abaixo. */}
                  <div className="px-5 py-4 border-b border-gray-200 dark:border-navy-700 flex items-start gap-2">
                    <Sparkles className="w-5 h-5 text-gray-700 dark:text-white shrink-0 mt-0.5" />

                    <div>
                      <h3 className="text-navy-900 dark:text-white font-semibold leading-snug">
                        {product.name}
                      </h3>

                      <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                        {product.category}
                      </p>
                    </div>
                  </div>

                  <div className="p-5 space-y-4">
                    <div className="flex items-start gap-3">
                      <Image className="w-5 h-5 text-gray-500 dark:text-slate-400 mt-0.5 shrink-0" />

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <p className="text-sm font-medium text-navy-900 dark:text-white">
                            Fotos do anúncio
                          </p>

                          <p className="text-xs text-gray-500 dark:text-slate-400">
                            {fotos.length} de {MAX_FOTOS} · a primeira é a capa
                          </p>
                        </div>

                        <div className="flex flex-wrap gap-3 mt-3">
                          {fotos.map((foto, indice) => (
                            <div key={foto} className="relative group">
                              <img
                                src={foto}
                                alt=""
                                className="w-20 h-20 object-cover rounded-lg border border-gray-200 dark:border-navy-600"
                              />

                              {indice === 0 && (
                                <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/70 text-white text-[10px] font-medium">
                                  Capa
                                </span>
                              )}

                              {fotos.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => removerFoto(foto)}
                                  aria-label="Remover foto"
                                  className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center shadow"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ))}

                          {fotos.length < MAX_FOTOS && (
                            <label
                              className={`w-20 h-20 rounded-lg border-2 border-dashed border-gray-300 dark:border-navy-600 flex flex-col items-center justify-center gap-1 cursor-pointer hover:border-gray-400 dark:hover:border-navy-500 transition-colors ${
                                enviandoFoto ? 'opacity-60 pointer-events-none' : ''
                              }`}
                            >
                              {enviandoFoto ? (
                                <span className="w-5 h-5 border-2 border-gray-300 border-t-gray-600 rounded-full animate-spin" />
                              ) : (
                                <>
                                  <Upload className="w-5 h-5 text-gray-400" />
                                  <span className="text-[10px] text-gray-500 dark:text-slate-400">
                                    Adicionar
                                  </span>
                                </>
                              )}

                              <input
                                type="file"
                                accept="image/*"
                                multiple
                                className="hidden"
                                disabled={enviandoFoto}
                                onChange={(event) => {
                                  const arquivos = Array.from(event.target.files || []);
                                  if (arquivos.length) {
                                    adicionarFotos(arquivos);
                                  }
                                  event.target.value = '';
                                }}
                              />
                            </label>
                          )}
                        </div>

                        {erroFoto && (
                          <p className="text-xs text-red-600 dark:text-red-400 mt-2">
                            {erroFoto}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-start gap-3">
                      <FileText className="w-5 h-5 text-gray-500 dark:text-slate-400 mt-0.5 shrink-0" />

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <label
                            htmlFor="titulo-do-anuncio"
                            className="text-sm font-medium text-navy-900 dark:text-white"
                          >
                            Título do anúncio
                          </label>

                          <span
                            className={`text-xs ${
                              titulo.length > MAX_TITULO
                                ? 'text-red-600 dark:text-red-400 font-medium'
                                : 'text-gray-500 dark:text-slate-400'
                            }`}
                          >
                            {titulo.length}/{MAX_TITULO}
                          </span>
                        </div>

                        <textarea
                          id="titulo-do-anuncio"
                          value={titulo}
                          onChange={(event) => setTitulo(event.target.value)}
                          rows={2}
                          className="w-full mt-2 px-3 py-2 rounded-lg bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 text-sm text-navy-900 dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
                        />

                        <p className="text-xs text-gray-500 dark:text-slate-400 mt-1.5">
                          O Mercado Livre corta títulos acima de {MAX_TITULO} caracteres.
                        </p>
                      </div>
                    </div>

                    <div className="flex items-start gap-3">
                      <FileText className="w-5 h-5 text-gray-500 dark:text-slate-400 mt-0.5 shrink-0" />

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <label
                            htmlFor="descricao-do-anuncio"
                            className="text-sm font-medium text-navy-900 dark:text-white"
                          >
                            Descrição do anúncio
                          </label>

                          {descricaoEditada !== null && (
                            <button
                              type="button"
                              onClick={() => setDescricaoEditada(null)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 dark:text-slate-400 hover:text-navy-900 dark:hover:text-white"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Voltar ao texto sugerido
                            </button>
                          )}
                        </div>

                        <textarea
                          id="descricao-do-anuncio"
                          value={descricao}
                          onChange={(event) => setDescricaoEditada(event.target.value)}
                          rows={8}
                          className="w-full mt-2 px-3 py-2 rounded-lg bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 text-sm leading-relaxed text-navy-900 dark:text-white resize-y focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
                        />

                        <div className="flex flex-wrap justify-between gap-2 text-xs text-gray-500 dark:text-slate-400 mt-1.5">
                          <span>Só texto: o Mercado Livre recusa links, telefone e e-mail.</span>
                          <span className="tabular-nums">{descricao.length} caracteres</span>
                        </div>
                      </div>
                    </div>

                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-5 border border-gray-200 dark:border-navy-600 sticky top-24">
                  <div className="flex items-center gap-2 mb-5">
                    <Calculator className="w-5 h-5 text-gray-700 dark:text-white" />

                    <span className="text-navy-900 dark:text-white font-medium">
                      Calculadora de venda
                    </span>
                  </div>

                  <div className="space-y-4">
                    {/* Como na calculadora de quem vende todo dia: preço,
                        imposto e lucro lado a lado. Mexer em um ajusta o
                        outro. */}
                    <div className="bg-white dark:bg-navy-800 rounded-xl p-4 border border-gray-200 dark:border-navy-600 space-y-3">
                        <CampoDaCalculadora id="calc-preco" rotulo="Preço de venda" prefixo="R$">
                          <input
                            id="calc-preco"
                            inputMode="decimal"
                            value={motor === 'preco' ? precoTexto : precoDeVenda > 0 ? precoDeVenda.toFixed(2).replace('.', ',') : ''}
                            onChange={(evento) => {
                              setMotor('preco');
                              setPrecoTexto(evento.target.value.replace(/[^\d.,]/g, '').slice(0, 10));
                            }}
                            className={`${classeDoCampoDaCalculadora} h-11 text-lg`}
                          />
                        </CampoDaCalculadora>

                      <div className="grid grid-cols-2 gap-2">

                        <CampoDaCalculadora id="calc-imposto" rotulo="Imposto (%)">
                          <input
                            id="calc-imposto"
                            inputMode="decimal"
                            value={impostoTexto}
                            onChange={(evento) => setImpostoTexto(evento.target.value.replace(/[^\d.,]/g, '').slice(0, 5))}
                            className={classeDoCampoDaCalculadora}
                          />
                        </CampoDaCalculadora>

                        <CampoDaCalculadora id="calc-lucro" rotulo="Lucro (%)" sufixo="%">
                          <input
                            id="calc-lucro"
                            inputMode="decimal"
                            value={motor === 'lucro' ? lucroTexto : precoDeVenda > 0 ? contaDaVenda.margemReal.toFixed(1).replace('.', ',') : ''}
                            onChange={(evento) => {
                              setMotor('lucro');
                              setLucroTexto(evento.target.value.replace(/[^\d.,]/g, '').slice(0, 5));
                            }}
                            className={classeDoCampoDaCalculadora}
                          />
                        </CampoDaCalculadora>
                      </div>

                      {/* A barrinha de sempre, agora mexendo no lucro: arrastar
                          ajusta o preço na hora. */}
                      <div>
                        <input
                          type="range"
                          min={0}
                          max={60}
                          step={1}
                          value={Math.round(
                            Math.min(60, Math.max(0, motor === 'lucro' ? lucroAlvo : contaDaVenda.margemReal))
                          )}
                          onChange={(evento) => {
                            setMotor('lucro');
                            setLucroTexto(evento.target.value);
                          }}
                          className="fornexa-slider w-full"
                          aria-label="Lucro sobre o preço de venda"
                        />
                        <div className="flex justify-between text-[11px] text-gray-400 dark:text-slate-500 mt-1">
                          <span>0%</span>
                          <span>30%</span>
                          <span>60%</span>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <CampoDaCalculadora id="calc-tipo" rotulo="Tipo de anúncio">
                          <select
                            id="calc-tipo"
                            value={tipoAnuncio}
                            onChange={(evento) => setTipoAnuncio(evento.target.value as 'classico' | 'premium')}
                            className={`${classeDoCampoDaCalculadora} text-xs`}
                          >
                            <option value="classico">Clássico</option>
                            <option value="premium">Premium</option>
                          </select>
                        </CampoDaCalculadora>

                        <CampoDaCalculadora id="calc-frete" rotulo="Frete">
                          <select
                            id="calc-frete"
                            value={freteObrigatorio ? 'obrigatorio' : freteRapido ? 'rapido' : 'padrao'}
                            onChange={(evento) => setFreteRapido(evento.target.value === 'rapido')}
                            disabled={freteObrigatorio}
                            className={`${classeDoCampoDaCalculadora} text-xs`}
                          >
                            {freteObrigatorio ? (
                              <option value="obrigatorio">Grátis</option>
                            ) : (
                              <>
                                <option value="padrao">Comprador paga</option>
                                <option value="rapido">Grátis rápido</option>
                              </>
                            )}
                          </select>
                        </CampoDaCalculadora>
                      </div>

                      {/* Um número só em destaque: quanto sobra por venda. A conta
                          linha a linha fica guardada atrás de "Ver a conta". */}
                      {motor === 'lucro' && !precoPeloLucro ? (
                        <p className="text-xs font-semibold text-red-600 dark:text-red-400">
                          Esse lucro não fecha com as taxas. Tente um número menor.
                        </p>
                      ) : (
                        <div
                          className={`rounded-lg px-3 py-3 flex items-center justify-between gap-3 ${
                            contaDaVenda.lucro <= 0
                              ? 'bg-red-50 dark:bg-red-900/20'
                              : 'bg-green-50 dark:bg-green-900/20'
                          }`}
                        >
                          <span className="text-xs text-gray-600 dark:text-slate-300">
                            Você ganha por venda
                          </span>
                          <span
                            className={`text-xl font-bold tabular-nums whitespace-nowrap ${
                              contaDaVenda.lucro <= 0
                                ? 'text-red-600 dark:text-red-400'
                                : 'text-green-600 dark:text-green-400'
                            }`}
                          >
                            {formatCurrency(contaDaVenda.lucro)}
                          </span>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={() => setVerConta((aberta) => !aberta)}
                        aria-expanded={verConta}
                        className="w-full text-center text-xs font-medium text-gray-500 dark:text-slate-400 hover:text-navy-900 dark:hover:text-white"
                      >
                        {verConta ? 'Esconder a conta ▴' : 'Ver a conta ▾'}
                      </button>

                      {verConta && (
                        <dl className="rounded-lg border border-gray-200 dark:border-navy-600 divide-y divide-gray-200 dark:divide-navy-600 text-xs">
                          <LinhaDaConta rotulo="Produto + embalagem" valor={formatCurrency(custoDoFornecedor)} />
                          <LinhaDaConta
                            rotulo={`Tarifa do ML${precoDeVenda > 0 ? ` (${((contaDaVenda.comissao / precoDeVenda) * 100).toFixed(1).replace('.', ',')}%)` : ''}`}
                            valor={`− ${formatCurrency(contaDaVenda.comissao)}`}
                            negativo
                          />
                          <LinhaDaConta rotulo="Envio do ML" valor={`− ${formatCurrency(contaDaVenda.frete)}`} negativo />
                          <LinhaDaConta rotulo="Imposto" valor={`− ${formatCurrency(contaDaVenda.imposto)}`} negativo />
                        </dl>
                      )}
                    </div>

                    {reputacaoRuim && (
                      <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-3">
                        <p className="text-xs text-red-700 dark:text-red-300 leading-relaxed">
                          Reputação {envioReal?.reputacao === 'red' ? 'vermelha' : 'laranja'}: o envio sai quase o dobro.
                        </p>
                      </div>
                    )}

                    {degrau && (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3">
                        <p className="text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                          A R$ 78,90 você ganha mais: {formatCurrency(degrau.lucroSugerido)} por venda.
                        </p>
                        <button
                          type="button"
                          onClick={() => irParaOPreco(78.9)}
                          className="mt-2 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-black hover:bg-amber-400"
                        >
                          Usar R$ 78,90
                        </button>
                      </div>
                    )}

                    {precoDeVenda > 0 && precoDeVenda < LIMITE_PRODUTO_BARATO && (
                      <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3">
                        <p className="text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                          Abaixo de R$ 19 quase sempre dá prejuízo. Venda em kit.
                        </p>
                      </div>
                    )}

                    {vendeNoPrejuizo && (
                      <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-4">
                        <p className="text-sm font-semibold text-red-700 dark:text-red-300">
                          Neste preço você perde dinheiro.
                        </p>
                        <button
                          type="button"
                          onClick={usarLucroSugerido}
                          className="mt-2 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500"
                        >
                          Usar 30% de lucro
                        </button>
                      </div>
                    )}


                    <div className="flex flex-col gap-3 pt-2">
                      {!mercadoLivreConnected ? (
                        <Link
                          to="/dashboard/integrations"
                          className="w-full px-4 py-3 rounded-lg bg-black hover:bg-gray-900 text-white font-medium transition-colors flex items-center justify-center gap-2"
                        >
                          <Link2 className="w-4 h-4" />
                          Ir para Integrações
                        </Link>
                      ) : !hasLinkedSupplier ? (
                        <Link
                          to="/admin/fornecedores"
                          className="w-full px-4 py-3 rounded-lg bg-black hover:bg-gray-900 text-white font-medium transition-colors flex items-center justify-center gap-2"
                        >
                          <Truck className="w-4 h-4" />
                          Vincular fornecedor
                        </Link>
                      ) : (
                        <button
                          onClick={handlePublishClick}
                          disabled={publishing || loadingRequiredData || vendeNoPrejuizo}
                          className="w-full px-4 py-3 rounded-lg bg-gold hover:bg-gold-hover text-black font-semibold transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                        >
                          <Rocket className="w-4 h-4" />
                          {vendeNoPrejuizo ? 'Ajuste o preço para publicar' : 'Publicar Produto'}
                        </button>
                      )}

                      {/* A prévia deixou de ser passagem obrigatória.
                          Ela nasceu no meio do caminho entre o botão e a
                          publicação, e quem já conhece o anúncio tinha que
                          passar por ela toda vez. Agora é escolha: quem quer
                          conferir antes, clica aqui. */}
                      {mercadoLivreConnected && hasLinkedSupplier && (
                        <button
                          onClick={() => setFlowStage('preview')}
                          disabled={publishing || loadingRequiredData}
                          className="w-full px-4 py-3 rounded-lg border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white font-medium hover:bg-gray-50 dark:hover:bg-navy-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                        >
                          <Eye className="w-4 h-4" />
                          Ver prévia
                        </button>
                      )}

                      <button
                        onClick={onClose}
                        className="w-full px-4 py-3 rounded-lg border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white font-medium hover:bg-gray-50 dark:hover:bg-navy-700 transition-colors"
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {precisaDeclararOrigem && (
        <DeclararOrigem
          supplierId={precisaDeclararOrigem.supplierId}
          fornecedor={precisaDeclararOrigem.fornecedor}
          endereco={precisaDeclararOrigem.endereco}
          cepDoFornecedor={precisaDeclararOrigem.cepDoFornecedor}
          origemNoEnvio={precisaDeclararOrigem.origemNoEnvio}
          mudouDe={precisaDeclararOrigem.mudouDe}
          onCancelar={() => setPrecisaDeclararOrigem(null)}
          onDeclarado={() => {
            setPrecisaDeclararOrigem(null);
            handlePublishClick();
          }}
        />
      )}

      {flowStage !== 'idle' && (
        <PublishFlowOverlay
          stage={flowStage}
          productName={product.name}
          productImage={fotos[0] || product.image}
          titulo={titulo.trim()}
          fotos={fotos}
          descricao={descricao.trim()}
          prazoDeEnvio={product.supplierShippingTime}
          onConfirmar={confirmarPublicacao}
          onVoltar={() => setFlowStage('idle')}
          aguardandoResposta={publishing}
          marketplace="Mercado Livre"
          finalPrice={precoDeVenda}
          profitAmount={contaDaVenda.lucro}
          marginPercent={contaDaVenda.margemReal}
          onPublishingDone={handlePublishingDone}
          onClose={onClose}
          permalink={publishedPermalink}
        />
      )}
        <style>{`
          .fornexa-slider {
            -webkit-appearance: none;
            appearance: none;
            height: 6px;
            border-radius: 999px;
            background: #545A5B;
            outline: none;
            cursor: pointer;
          }

          .fornexa-slider::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 18px;
            height: 18px;
            border-radius: 999px;
            background: #FFD300;
            border: 2px solid #FFFFFF;
            cursor: pointer;
          }

          .fornexa-slider::-moz-range-thumb {
            width: 18px;
            height: 18px;
            border-radius: 999px;
            background: #FFD300;
            border: 2px solid #FFFFFF;
            cursor: pointer;
          }

          .fornexa-slider::-moz-range-track {
            height: 6px;
            border-radius: 999px;
            background: #545A5B;
          }
        `}</style>
    </>,
    document.body
  );
}

/** Um campo da calculadora, com o rótulo em caixa alta como nas planilhas. */
function CampoDaCalculadora({
  id,
  rotulo,
  prefixo,
  sufixo,
  children,
}: {
  id: string;
  rotulo: string;
  prefixo?: string;
  sufixo?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="block text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-1">
        {rotulo}
      </label>
      <div className="relative">
        {prefixo && (
          <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[11px] text-gray-400">{prefixo}</span>
        )}
        <div className={prefixo ? '[&>input]:pl-7' : sufixo ? '[&>input]:pr-6' : ''}>{children}</div>
        {sufixo && (
          <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-gray-400">{sufixo}</span>
        )}
      </div>
    </div>
  );
}

const classeDoCampoDaCalculadora =
  'w-full h-9 rounded-lg border border-gray-200 dark:border-navy-600 bg-gray-50 dark:bg-navy-900 px-2 text-sm font-semibold text-navy-900 dark:text-white outline-none focus:border-gold focus:ring-2 focus:ring-gold/20 disabled:opacity-70';

/** Uma linha da conta: rótulo à esquerda, valor à direita. */
function LinhaDaConta({ rotulo, valor, negativo }: { rotulo: string; valor: string; negativo?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <dt className="text-gray-600 dark:text-slate-300">{rotulo}</dt>
      <dd className={`tabular-nums whitespace-nowrap ${negativo ? 'text-red-600 dark:text-red-400' : 'text-navy-900 dark:text-white'}`}>
        {valor}
      </dd>
    </div>
  );
}
