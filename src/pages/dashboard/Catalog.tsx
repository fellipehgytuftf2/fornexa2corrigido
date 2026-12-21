import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Package,
  Search,
  X,
} from 'lucide-react';
import { normalizarParaBusca, palavrasDaBusca, pontuarBusca } from '../../lib/busca';
import { supabase } from '../../lib/supabase';
import { Product } from '../../types';
import ProductModal from '../../components/dashboard/ProductModal';
import EscolhaDeNicho from '../../components/dashboard/EscolhaDeNicho';
import VitrineDeAmostra, {
  PRODUTOS_DE_AMOSTRA,
  type ProdutoDeAmostra,
} from '../../components/dashboard/VitrineDeAmostra';
import Pagination from '../../components/ui/pagination';

/**
 * O que o catálogo busca do fornecedor.
 *
 * Reduzido ao mínimo de propósito: nome, empresa, contato e cidade não são
 * buscados, para não chegarem ao navegador do vendedor. O tipo acompanha a
 * consulta — se alguém voltar a pedir um campo, o TypeScript obriga a
 * declará-lo aqui e a decisão volta a ficar visível.
 */
interface SupplierFromSupabase {
  id: string;
  average_shipping_time: string;

  // Servem só para esconder produto do catálogo — fornecedor inativo, e
  // produto zerado de quem conta estoque. Não identificam ninguém, então não
  // ferem a regra acima.
  status: 'active' | 'inactive';
  controla_estoque: boolean;

  // Entra na conta da margem do vendedor. É dinheiro que ele deve, não dado
  // que identifique o fornecedor.
  taxa_embalagem: number | null;
}

interface CatalogProductFromSupabase {
  id: string;
  name: string;
  description: string;
  category: string;
  image_url: string;
  images: string[] | null;
  supplier_price: number;
  stock: number;
  status: string;
  indisponivel_no_fornecedor: boolean | null;
  supplier_id: string | null;
  created_at?: string;
  suppliers?: SupplierFromSupabase | SupplierFromSupabase[] | null;
}

const PRODUTOS_POR_PAGINA = 12;

export default function Catalog() {
  const [products, setProducts] = useState<Product[]>([]);
  /** Só preenchida quando não há nenhum produto para vender. */
  const [amostra, setAmostra] = useState<ProdutoDeAmostra[]>([]);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('Todos');
  const [ordem, setOrdem] = useState<'recentes' | 'preco-asc' | 'preco-desc' | 'nome'>(
    'recentes'
  );
  /**
   * O nicho da pessoa, respondido na primeira visita.
   *
   * Decide como o catálogo abre, e nada além disso: trocar a categoria no
   * seletor, ou clicar em "ver tudo", passa por cima dele na hora. Travar
   * faria a pessoa achar que o catálogo encolheu.
   */
  const [nicho, setNicho] = useState<string[]>([]);
  const [nichoAtivo, setNichoAtivo] = useState(false);
  const [perguntarNicho, setPerguntarNicho] = useState(false);

  /**
   * "Ver o catálogo inteiro" é uma decisão, e decisão não se desfaz sozinha.
   *
   * Antes isso valia só para a visita: bastava um F5 e a faixa voltava, com o
   * catálogo filtrado de novo. Quem clicou já tinha dito o que queria.
   *
   * Fica no navegador, e não no perfil, de propósito: o nicho continua salvo e
   * o caminho de volta fica à mão. Desligar o filtro não é desistir das
   * categorias escolhidas.
   */
  const chaveDoDesligado = (userId: string) => `fornexa_nicho_desligado_${userId}`;

  const [paginaAtual, setPaginaAtual] = useState(1);

  /**
   * Produtos do catálogo que este vendedor já tem no ar.
   *
   * Sem o selo, quem tem dezenas de anúncios não lembra o que já publicou, e
   * anunciar o mesmo produto duas vezes faz os dois anúncios disputarem a
   * mesma busca no Mercado Livre.
   *
   * O vínculo é `user_products.catalog_product_id`. Anúncio antigo sem vínculo
   * (nome repetido no fornecedor, ver a migração 20260914120000) simplesmente
   * não ganha selo — melhor faltar selo do que pôr selo no produto errado.
   */
  const [jaAnunciados, setJaAnunciados] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const loadCatalogProducts = async () => {
    setLoading(true);
    setErrorMessage('');

    const { data, error } = await supabase
      .from('catalog_products')
      .select(`
        id,
        name,
        description,
        category,
        image_url,
        images,
        supplier_price,
        stock,
        status,
        indisponivel_no_fornecedor,
        supplier_id,
        created_at,
        suppliers (
          id,
          average_shipping_time,
          status,
          controla_estoque,
          taxa_embalagem
        )
      `)
      .eq('status', 'active')
      .order('created_at', { ascending: false });

    setLoading(false);

    if (error) {
      setProducts([]);
      setErrorMessage('Não foi possível carregar os produtos do catálogo.');
      return;
    }

    const formattedProducts: Product[] = ((data || []) as CatalogProductFromSupabase[])
      // Três coisas tiram um produto do catálogo aqui: fornecedor inativo,
      // produto que o próprio fornecedor marcou como sem estoque, e produto
      // zerado de fornecedor que conta estoque.
      //
      // O filtro é aqui e não na consulta porque exigir a junção no banco
      // (`suppliers!inner`) também derrubaria os produtos sem fornecedor
      // vinculado, que hoje aparecem. Quem não tem fornecedor continua como
      // estava; quem tem, obedece o status dele.
      //
      // Isso vale só para o catálogo. Pedido em andamento não é afetado, e o
      // fornecedor continua enxergando tudo no Portal.
      .filter((product) => {
        const fornecedor = Array.isArray(product.suppliers)
          ? product.suppliers[0]
          : product.suppliers;

        if (fornecedor?.status === 'inactive') {
          return false;
        }

        // Marca do próprio fornecedor, produto a produto. Vale sempre, com o
        // controle ligado ou não — é ele dizendo "esse eu não tenho".
        if (product.indisponivel_no_fornecedor) {
          return false;
        }

        // O zero só esconde sozinho para quem ligou o controle. O importador
        // de catálogo grava estoque 0 em tudo que sobe, então aplicar isso a
        // todos esvaziaria o catálogo inteiro de uma vez.
        if (fornecedor?.controla_estoque && Number(product.stock || 0) <= 0) {
          return false;
        }

        return true;
      })
      .map(
      (product) => {
        const supplier = Array.isArray(product.suppliers)
          ? product.suppliers[0]
          : product.suppliers;

        return {
          id: product.id,
          name: product.name,
          description: product.description,
          category: product.category,
          image: product.image_url,
          images: product.images ?? [],
          supplierPrice: Number(product.supplier_price || 0),
          stock: Number(product.stock || 0),

          supplierId: product.supplier_id,

          // Nome, empresa, WhatsApp, e-mail e cidade do fornecedor deixaram de
          // ser buscados. Esconder na tela e continuar enviando ao navegador
          // não esconderia nada: bastaria abrir o inspetor. O prazo de envio
          // fica, porque o vendedor precisa dele para decidir o anúncio e não
          // identifica ninguém.
          supplierName: null,
          supplierCompanyName: null,
          supplierWhatsapp: null,
          supplierEmail: null,
          supplierCity: null,
          supplierState: null,
          supplierShippingTime: supplier?.average_shipping_time || null,

          // Entra na conta da margem. Sem isto o vendedor calculava lucro
          // sobre um custo menor que o real, e descobria no repasse.
          supplierPackagingFee: Number(supplier?.taxa_embalagem || 0),

          // Só quem mantém o estoque em dia tem número em que acreditar. Dos
          // outros, o catálogo não afirma disponibilidade nenhuma.
          estoqueConfirmado: Boolean(supplier?.controla_estoque),
        };
      }
    );

    setProducts(formattedProducts);
    setAmostra(
      formattedProducts.length > 0
        ? []
        : ((data || []) as CatalogProductFromSupabase[])
            .filter((product) => PRODUTOS_DE_AMOSTRA.includes(product.id))
            .sort((a, b) => PRODUTOS_DE_AMOSTRA.indexOf(a.id) - PRODUTOS_DE_AMOSTRA.indexOf(b.id))
    );
  };

  useEffect(() => {
    loadCatalogProducts();
  }, []);

  // À parte do catálogo: o selo é complemento, e o catálogo não espera por ele.
  useEffect(() => {
    const lerAnunciados = async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) return;

      const { data } = await supabase
        .from('user_products')
        .select('catalog_product_id, ml_item_id')
        .eq('user_id', user.id)
        .not('catalog_product_id', 'is', null)
        .not('ml_item_id', 'is', null);

      setJaAnunciados(
        new Set(
          ((data ?? []) as { catalog_product_id: string | null }[])
            .map((linha) => linha.catalog_product_id)
            .filter((id): id is string => Boolean(id))
        )
      );
    };

    lerAnunciados();
  }, []);

  // O nicho é lido à parte dos produtos: a pergunta só faz sentido com a lista
  // de categorias na mão, e quem já respondeu abre a tela filtrado sem ver
  // modal nenhum.
  useEffect(() => {
    const lerNicho = async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) return;

      const { data } = await supabase
        .from('profiles')
        .select('categorias_preferidas')
        .eq('id', user.id)
        .maybeSingle<{ categorias_preferidas: string[] | null }>();

      // Nulo é quem ainda não respondeu. Lista vazia é quem pulou — e para
      // essa pessoa a pergunta não volta.
      if (!data || data.categorias_preferidas === null) {
        setPerguntarNicho(true);
        return;
      }

      if (data.categorias_preferidas.length > 0) {
        setNicho(data.categorias_preferidas);

        // Em janela anônima, com dados do site bloqueados, a leitura falha. O
        // catálogo tem de abrir do mesmo jeito — filtrado, que é o padrão.
        let desligado = false;

        try {
          desligado = localStorage.getItem(chaveDoDesligado(user.id)) === 'sim';
        } catch {
          desligado = false;
        }

        setNichoAtivo(!desligado);
      }
    };

    lerNicho();
  }, []);

  /** Opções montadas a partir do que existe no catálogo, não de lista fixa. */
  const categorias = useMemo(() => {
    const encontradas = new Set(products.map((produto) => produto.category).filter(Boolean));
    return ['Todos', ...[...encontradas].sort((a, b) => a.localeCompare(b, 'pt-BR'))];
  }, [products]);

  /** Nome e texto de cada produto já limpos para a busca, uma vez só. */
  const indiceDeBusca = useMemo(
    () =>
      new Map(
        products.map((product) => [
          product.id,
          {
            nome: normalizarParaBusca(product.name),
            outros: normalizarParaBusca(`${product.category} ${product.description}`),
          },
        ])
      ),
    [products]
  );

  const filteredProducts = useMemo(() => {
    const palavras = palavrasDaBusca(searchTerm);
    const pontos = new Map<string, number>();

    const encontrados = products.filter((product) => {
      // Sem busca por fornecedor: digitar o nome de um e ver o catálogo dele
      // filtrado revelaria exatamente o que a tela deixou de mostrar.
      //
      // Sem acento, sem maiúscula e em qualquer ordem: "robo cachorro" acha
      // "Cachorro Robô". Ver src/lib/busca.ts.
      const campos = indiceDeBusca.get(product.id) ?? { nome: '', outros: '' };
      const pontuacao = pontuarBusca(palavras, campos);
      pontos.set(product.id, pontuacao);
      const matchesSearch = pontuacao > 0;

      // O seletor manda. Só quando ele está em "Todos" o nicho decide o que
      // aparece — é assim que ele é sugestão de abertura e não trava.
      const matchesCategory =
        selectedCategory !== 'Todos'
          ? product.category === selectedCategory
          : !nichoAtivo || nicho.length === 0 || nicho.includes(product.category);

      return matchesSearch && matchesCategory;
    });

    // Cópia antes de ordenar: sort altera o array original, e o original aqui
    // é o resultado do filter, mas manter o hábito evita surpresa depois.
    return [...encontrados].sort((a, b) => {
      // Com busca, o que mais combina vem primeiro — salvo se o vendedor
      // escolheu ordenar por preço ou nome.
      if (palavras.length > 0 && ordem === 'recentes') {
        const diferenca = (pontos.get(b.id) ?? 0) - (pontos.get(a.id) ?? 0);
        if (diferenca !== 0) return diferenca;
      }
      if (ordem === 'preco-asc') return a.supplierPrice - b.supplierPrice;
      if (ordem === 'preco-desc') return b.supplierPrice - a.supplierPrice;
      if (ordem === 'nome') return a.name.localeCompare(b.name, 'pt-BR');
      return 0; // recentes: mantém a ordem que veio do banco
    });
  }, [products, indiceDeBusca, searchTerm, selectedCategory, ordem, nicho, nichoAtivo]);

  /** Liga e desliga o nicho, lembrando a decisão na próxima visita. */
  const guardarNichoAtivo = async (ativo: boolean) => {
    setNichoAtivo(ativo);

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) return;

    try {
      if (ativo) {
        localStorage.removeItem(chaveDoDesligado(user.id));
      } else {
        localStorage.setItem(chaveDoDesligado(user.id), 'sim');
      }
    } catch {
      // Navegador que bloqueia armazenamento: a escolha vale para esta visita
      // e nada quebra. Preferência é conforto, não dado do negócio.
    }
  };

  const filtroAtivo =
    Boolean(searchTerm.trim()) || selectedCategory !== 'Todos';

  const limparFiltros = () => {
    setSearchTerm('');
    setSelectedCategory('Todos');
  };

  const totalPaginas = Math.max(1, Math.ceil(filteredProducts.length / PRODUTOS_POR_PAGINA));

  // Volta para a primeira sempre que o resultado muda: sem isso, filtrar
  // estando na página 3 mostraria uma lista vazia sem explicação.
  useEffect(() => {
    setPaginaAtual(1);
  }, [searchTerm, selectedCategory, ordem, nicho, nichoAtivo]);

  const produtosDaPagina = useMemo(() => {
    const inicio = (paginaAtual - 1) * PRODUTOS_POR_PAGINA;
    return filteredProducts.slice(inicio, inicio + PRODUTOS_POR_PAGINA);
  }, [filteredProducts, paginaAtual]);

  const formatCurrency = (value: number) => {
    return `R$ ${Number(value || 0).toFixed(2).replace('.', ',')}`;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-navy-900 dark:text-white">
            Catálogo
          </h1>

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-1">
            Escolha produtos reais vinculados a fornecedores para preparar anúncios.
          </p>
        </div>

        <button
          onClick={loadCatalogProducts}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white hover:bg-gray-50 dark:hover:bg-navy-700 text-sm font-medium transition-colors"
        >
          <Package className="w-4 h-4" />
          Atualizar catálogo
        </button>
      </div>

      {!loading && amostra.length > 0 && <VitrineDeAmostra produtos={amostra} />}

      {/* Quem escolheu nicho precisa saber que está vendo menos do que existe.
          Sem este aviso, "o catálogo tem poucos produtos" vira dúvida — e
          chamado de suporte pedindo de volta o que nunca saiu. */}
      {amostra.length === 0 && nichoAtivo && nicho.length > 0 && selectedCategory === 'Todos' && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-gold/10 border border-gold/30 px-4 py-2.5">
          <p className="text-sm text-navy-900 dark:text-white">
            Mostrando suas categorias: <strong>{nicho.join(', ')}</strong>
          </p>

          <button
            type="button"
            onClick={() => guardarNichoAtivo(false)}
            className="text-sm font-semibold text-navy-900 dark:text-white underline underline-offset-2"
          >
            Ver o catálogo inteiro
          </button>
        </div>
      )}

      {/* Sem atalho de volta na tela: quem pediu o catálogo inteiro não quer um
          lembrete permanente do filtro que acabou de desligar. O caminho de
          volta é salvar as categorias de novo em Configurações, que religa o
          filtro. */}

      {/* Barra única, sem cartão em volta: é ferramenta, não conteúdo. Os
          filtros são seletores em vez de botões porque a lista de categorias
          cresce com o catálogo, e uma fileira de botões estoura a linha. */}
      <div className={`flex flex-col lg:flex-row gap-3 ${amostra.length > 0 ? 'hidden' : ''}`}>
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />

          <input
            type="search"
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
            placeholder="Buscar produto ou categoria"
            aria-label="Buscar no catálogo"
            className="w-full h-11 pl-10 pr-4 rounded-lg bg-white dark:bg-navy-800 border border-gray-200 dark:border-navy-700 text-sm text-navy-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
          />
        </div>

        <div className="flex flex-wrap gap-3">
          {categorias.length > 2 && (
            <select
              value={selectedCategory}
              onChange={(event) => setSelectedCategory(event.target.value)}
              aria-label="Filtrar por categoria"
              className="h-11 px-3 rounded-lg bg-white dark:bg-navy-800 border border-gray-200 dark:border-navy-700 text-sm text-navy-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
            >
              {categorias.map((categoria) => (
                <option key={categoria} value={categoria}>
                  {categoria === 'Todos' ? 'Todas as categorias' : categoria}
                </option>
              ))}
            </select>
          )}

          <select
            value={ordem}
            onChange={(event) => setOrdem(event.target.value as typeof ordem)}
            aria-label="Ordenar catálogo"
            className="h-11 px-3 rounded-lg bg-white dark:bg-navy-800 border border-gray-200 dark:border-navy-700 text-sm text-navy-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
          >
            <option value="recentes">Mais recentes</option>
            <option value="preco-asc">Menor preço</option>
            <option value="preco-desc">Maior preço</option>
            <option value="nome">Nome (A-Z)</option>
          </select>
        </div>
      </div>

      <div
        className={`flex flex-wrap items-center gap-x-3 gap-y-1 -mt-2 ${amostra.length > 0 ? 'hidden' : ''}`}
      >
        <p className="text-sm text-gray-500 dark:text-slate-400">
          {filteredProducts.length === products.length
            ? `${products.length} produto${products.length === 1 ? '' : 's'}`
            : `${filteredProducts.length} de ${products.length} produtos`}
          {totalPaginas > 1 && ` · página ${paginaAtual} de ${totalPaginas}`}
        </p>

        {filtroAtivo && (
          <button
            onClick={limparFiltros}
            className="inline-flex items-center gap-1 text-sm font-medium text-navy-900 dark:text-white hover:underline"
          >
            <X className="w-3.5 h-3.5" />
            Limpar
          </button>
        )}
      </div>

      {errorMessage && (
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 mt-0.5" />

          <p className="text-red-700 dark:text-red-400 text-sm font-medium">
            {errorMessage}
          </p>
        </div>
      )}

      {loading ? (
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-16 text-center">
          <div className="w-10 h-10 border-4 border-gray-200 border-t-black dark:border-navy-700 dark:border-t-white rounded-full animate-spin mx-auto" />

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-4">
            Carregando produtos do catálogo...
          </p>
        </div>
      ) : filteredProducts.length > 0 ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-3">
          {produtosDaPagina.map((product) => (
            <button
              key={product.id}
              onClick={() => setSelectedProduct(product)}
              className="text-left bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 shadow-sm overflow-hidden hover:-translate-y-1 hover:shadow-lg transition-all"
            >
              <div className="relative bg-white">
                <img
                  src={product.image}
                  alt={product.name}
                  className="w-full aspect-square object-contain bg-white p-2"
                />

                <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-white/90 text-navy-900 text-[10px] font-semibold">
                  {product.category}
                </span>

                {jaAnunciados.has(product.id) && (
                  <span
                    title="Você já anunciou este produto"
                    className="absolute top-2 right-2 inline-flex items-center gap-0.5 pl-1 pr-1.5 py-0.5 rounded-full bg-green-600 text-white text-[10px] font-semibold"
                  >
                    <CheckCircle2 className="w-3 h-3" />
                    Anunciado
                  </span>
                )}
              </div>

              <div className="p-3 space-y-2">
                <h3 className="text-navy-900 dark:text-white font-bold text-sm line-clamp-2 min-h-[2.5rem]">
                  {product.name}
                </h3>

                {/* Número só para quem tem estoque conferido.

                    Antes valia para todos, porque o catálogo só traz produto
                    ativo — mas produto de fornecedor que não conta estoque
                    entra aqui com zero e a mesma bolinha verde. O vendedor
                    anunciava o que não existe, o comprador descobria, e a
                    punição do marketplace caía sobre o vendedor. */}
                {product.estoqueConfirmado ? (
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-green-600 dark:text-green-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-green-500" aria-hidden="true" />
                    {product.stock} em estoque
                  </p>
                ) : (
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-gray-500 dark:text-slate-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-gray-400" aria-hidden="true" />
                    Confirme com o fornecedor
                  </p>
                )}

                <div className="bg-gray-50 dark:bg-navy-700 rounded-lg p-2">
                  <p className="text-[10px] text-gray-500 dark:text-slate-400">
                    Preço
                  </p>

                  <p className="text-xs font-bold text-navy-900 dark:text-white">
                    {formatCurrency(product.supplierPrice)}
                  </p>
                </div>

                <div className="w-full px-3 py-1.5 rounded-lg bg-black text-white text-xs font-semibold text-center">
                  Cadastrar produto
                </div>
              </div>
            </button>
          ))}
          </div>

          <Pagination
            page={paginaAtual}
            totalPages={totalPaginas}
            onPageChange={setPaginaAtual}
            label="Páginas do catálogo"
          />
        </>
      ) : amostra.length > 0 ? null : (
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-16 text-center">
          <Package className="w-12 h-12 text-gray-300 dark:text-navy-600 mx-auto mb-4" />

          {/* Catálogo vazio e filtro sem resultado são situações diferentes:
              numa não há o que fazer, na outra basta limpar o filtro. */}
          <h3 className="text-navy-900 dark:text-white font-semibold">
            {filtroAtivo ? 'Nenhum produto com esses filtros' : 'Catálogo vazio'}
          </h3>

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-2">
            {filtroAtivo
              ? 'Tente outra busca, outra categoria, ou limpe os filtros.'
              : 'Ainda não há produtos disponíveis. Assim que a equipe cadastrar, eles aparecem aqui.'}
          </p>

          {filtroAtivo && (
            <button
              onClick={limparFiltros}
              className="inline-flex items-center justify-center gap-2 mt-6 px-5 py-3 rounded-xl bg-black hover:bg-gray-900 text-white text-sm font-semibold transition-colors"
            >
              <X className="w-4 h-4" />
              Limpar filtros
            </button>
          )}
        </div>
      )}

      {selectedProduct && (
        <ProductModal
          product={selectedProduct}
          onClose={() => setSelectedProduct(null)}
        />
      )}

      {/* Só depois de os produtos chegarem: a pergunta precisa das categorias
          que existem de verdade, e oferecer uma lista vazia seria pior do que
          não perguntar. */}
      {perguntarNicho && !loading && categorias.length > 2 && (
        <EscolhaDeNicho
          categorias={categorias.filter((categoria) => categoria !== 'Todos')}
          aoResponder={(escolhidas) => {
            setPerguntarNicho(false);
            setNicho(escolhidas);
            guardarNichoAtivo(escolhidas.length > 0);
          }}
        />
      )}
    </div>
  );
}