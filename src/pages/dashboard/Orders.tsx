import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle,
  Clock,
  Info,
  Link2,
  Package,
  RefreshCw,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import DevolucaoNoPedido, { Devolucao } from '../../components/dashboard/DevolucaoNoPedido';
import CodigoDoDia from '../../components/dashboard/CodigoDoDia';
import FlexTransportadora from '../../components/dashboard/FlexTransportadora';
import ParadosNoCD from '../../components/dashboard/ParadosNoCD';
import RepasseNoPedido from '../../components/dashboard/RepasseNoPedido';
import MarketplaceBadge from '../../components/ui/marketplace-badge';
import ModalPortal from '../../components/ui/modal-portal';
import Pagination from '../../components/ui/pagination';
import { situacaoDoCorte } from '../../lib/horarioDeCorte';

import LinhaDoTempoDoPedido, { rotuloDaEtapa } from '../../components/dashboard/LinhaDoTempoDoPedido';

const PEDIDOS_POR_PAGINA = 8;

type OrderStatus =
  | 'pending'
  | 'sent_to_supplier'
  | 'separating'
  | 'shipped'
  | 'delivered'
  | 'cancelled';

interface Supplier {
  id: string;
  name: string;
  company_name: string;
  city: string;
  state: string;
  status: 'active' | 'inactive';
  /** Cadastrada pelo próprio fornecedor no Portal. Nula até ele preencher. */
  chave_pix: string | null;
  /** Até que horas ele ainda despacha no mesmo dia. Nulo = não trabalha assim. */
  horario_corte: string | null;
  horario_corte_flex: string | null;
  /** O que o vendedor precisa saber antes de vender com ele. */
  avisos: string | null;
}

interface Order {
  id: string;
  user_id: string;
  product_id: string | null;
  product_name: string;
  product_image_url: string | null;
  customer_name: string;
  customer_email: string | null;
  customer_phone: string | null;
  supplier_id: string | null;
  supplier_price: number;
  sale_price: number;
  profit: number;
  quantidade: number | null;
  lucro_liquido: number | null;
  custos_apurados_em: string | null;
  pago_ao_fornecedor_em: string | null;
  comprovante_path: string | null;
  recebimento_confirmado_em: string | null;
  /** O fornecedor separou o produto e pôs o pedido na prateleira. */
  reservado_em: string | null;
  /** Etapa do envio no Mercado Livre (buffered = venda agendada, etiqueta ainda não saiu). */
  ml_shipment_substatus: string | null;
  /** Quando o Mercado Livre solta a etiqueta de uma venda agendada. */
  ml_liberacao_em: string | null;
  repasse_id: string | null;
  status: OrderStatus;
  tracking_code: string | null;
  /** Código que a equipe do fornecedor carimbou na separação. */
  codigo_interno?: string | null;
  ml_shipment_id: string | null;
  /** Número da venda no Mercado Livre, o que sai impresso na etiqueta. */
  ml_order_id?: string | null;
  /**
   * O que o Mercado Livre diz da venda.
   *
   * Cancelamento feito lá mexe só neste campo; `status` é o carimbo interno e
   * fica congelado onde estava. Sem ler isto aqui, o vendedor via "em
   * separação" num pedido cancelado há semanas — foi o que desorientou o
   * Leonardo em 01/10.
   */
  ml_order_status?: string | null;
  /** Como o Mercado Livre manda o pacote: `drop_off` = Correios, `self_service` = Flex. */
  ml_logistic_type?: string | null;
  taxa_embalagem: number | null;
  dce_emitida_em: string | null;
  dce_emitida_pelo_sistema: boolean | null;
  marketplace: string;
  created_at: string;
  suppliers?: Supplier | Supplier[] | null;
}

/**
 * Resposta do diagnóstico de envio. Existe para descobrir se a confirmação de
 * despacho no Mercado Livre é feita por API (envio do vendedor) ou não se
 * aplica (Mercado Envios, onde a transportadora é quem atualiza).
 */
interface DiagnosticoEnvio {
  pedidoId: string;
  mode: string | null;
  logistic_type: string | null;
  status: string | null;
  substatus: string | null;
  conclusao: string;
}

/**
 * A venda foi desfeita.
 *
 * Duas origens: o cancelamento feito no Mercado Livre, que mexe só em
 * `ml_order_status`, e o status interno, que hoje nenhuma tela grava mas
 * continua previsto. O primeiro era invisível aqui — o pedido seguia
 * mostrando "em separação" ou "enviado" semanas depois de cancelado, e quem
 * olhava concluía que o fornecedor não despachou.
 */
const foiCancelado = (order: Order) =>
  order.ml_order_status === 'cancelled' || order.status === 'cancelled';

const statusLabels: Record<OrderStatus, string> = {
  pending: 'Pendente',
  sent_to_supplier: 'Enviado ao fornecedor',
  separating: 'Em separação',
  shipped: 'Enviado',
  delivered: 'Entregue',
  cancelled: 'Cancelado',
};

interface PendingIssue {
  origem: 'webhook' | 'sincronizacao';
  ml_order_id: string | null;
  motivo: string;
  data: string;
}

export default function Orders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionId, setActionId] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  /** Devolução aberta de cada pedido, por order_id. */
  const [devolucoes, setDevolucoes] = useState<Record<string, Devolucao>>({});

  /**
   * Recorte por situação do repasse.
   *
   * Dois recortes, e nenhum "Todos": a lista misturada era o problema que este
   * filtro veio resolver, e mantê-la como opção convidaria a voltar a ela.
   *
   * Abre em "A pagar" porque é a que tem trabalho pendente. O que já foi pago
   * continua existindo em "Pagos" — o pedido segue andando na logística depois
   * do repasse.
   */
  const [filtroRepasse, setFiltroRepasse] = useState<
    'pagar' | 'pagos' | 'devolucoes' | 'cancelados'
  >('pagar');

  const [syncingMl, setSyncingMl] = useState(false);
  const [pendingIssues, setPendingIssues] = useState<PendingIssue[]>([]);
  const [showIssues, setShowIssues] = useState(false);
  const [diagnosticoId, setDiagnosticoId] = useState<string | null>(null);
  const [diagnostico, setDiagnostico] = useState<DiagnosticoEnvio | null>(null);

  /**
   * Avisos do fornecedor abertos no momento (nome + texto), ou null se
   * nenhum modal estiver aberto.
   *
   * Antes o texto (às vezes vários parágrafos) ficava sempre visível dentro
   * de CADA pedido daquele fornecedor — com muitos pedidos do mesmo
   * fornecedor, a mesma instrução repetia dezenas de vezes na tela e a
   * página ficava enorme. Agora é um botão, e o texto só aparece quando
   * pedido.
   */
  const [avisosAbertos, setAvisosAbertos] = useState<{ nome: string; texto: string } | null>(
    null
  );

  const [paginaAtual, setPaginaAtual] = useState(1);

  /**
   * Emissão da DC-e, e a resposta crua da API do Mercado Livre.
   *
   * Emitir é do vendedor: a DC-e o declara como remetente, e sem ela o envio
   * fica parado em `invoice_pending` e a etiqueta não existe.
   *
   * A RESPOSTA CRUA é que é só para admin. É JSON da API do Mercado Livre, e
   * quem só quer despachar um pedido não tem o que fazer com ele — nem deve
   * levar isso como se fosse instrução.
   */
  const [ehAdmin, setEhAdmin] = useState(false);

  /**
   * Quem está olhando.
   *
   * O admin enxerga os pedidos de todos, e o repasse é o pagamento do vendedor
   * dono do pedido — as funções só encontram pedido de quem chamou. Sem saber
   * quem sou eu, a tela oferecia botões que respondiam "pedido não encontrado".
   */
  const [usuarioId, setUsuarioId] = useState('');

  /**
   * A conta está com o remetente pendente.
   *
   * Enquanto estiver, o pagamento ao fornecedor fica travado — no banco, não
   * só aqui. A etiqueta desses pedidos não sai, e pagar antes de corrigir só
   * faz o fornecedor separar mercadoria para uma prateleira: foi ele quem
   * descreveu isso, com seis pedidos pagos e presos.
   */
  const [remetentePendente, setRemetentePendente] = useState<{
    tem?: boolean;
    origem_no_envio?: string | null;
  } | null>(null);
  const [dcePedidoId, setDcePedidoId] = useState<string | null>(null);
  const [dceResultado, setDceResultado] = useState<{
    pedidoId: string;
    conteudo: string;
  } | null>(null);

  /**
   * Relê um pedido no Mercado Livre e grava o envio.
   *
   * Pedido que nasceu sem envio só se conserta sincronizando, e sincronizar é
   * botão do vendedor — o suporte via o pedido parado e dependia de pedir a
   * ele que clicasse. Aqui resolve num pedido só.
   *
   * A resposta também diz o que o Mercado Livre devolveu: envio nulo depois
   * disto não é "falta sincronizar", é venda sem Mercado Envios.
   */
  const ressincronizar = async (order: Order) => {
    setDcePedidoId(order.id);
    setDceResultado(null);

    const { data, error } = await supabase.functions.invoke(
      'admin-ressincronizar-pedido',
      { body: { pedido_id: order.id } }
    );

    setDcePedidoId(null);

    setDceResultado({
      pedidoId: order.id,
      conteudo: JSON.stringify(data ?? { erro: error?.message }, null, 2),
    });

    await loadOrders();
  };

  const consultarDce = async (order: Order, acao: 'info' | 'emitir' = 'info') => {
    // Emitir é ato fiscal: a DC-e declara o que vai dentro da caixa e acompanha
    // a carga. Um clique por engano vira documento errado em nome do vendedor.
    if (acao === 'emitir') {
      const confirmado = window.confirm(
        `Emitir a Declaração de Conteúdo (DC-e) desta venda no Mercado Livre?\n\n` +
          `${order.product_name}\n\n` +
          `É um documento fiscal e não dá para desfazer por aqui. Depois de emitido, ` +
          `a etiqueta libera e o fornecedor consegue despachar.`
      );

      if (!confirmado) {
        return;
      }
    }

    setDcePedidoId(order.id);
    setDceResultado(null);
    setErrorMessage('');

    const { data, error } = await supabase.functions.invoke('ml-dce', {
      body: { pedido_id: order.id, acao },
    });

    setDcePedidoId(null);

    // A resposta crua é o produto, não um detalhe: é ela que prova se o
    // caminho existe. Erro também serve — o status já responde.
    let conteudo = JSON.stringify(data ?? {}, null, 2);

    if (error) {
      const contexto = (
        error as { context?: { status?: number; text?: () => Promise<string> } } | null
      )?.context;

      let corpo = '';

      try {
        corpo = (await contexto?.text?.()) ?? '';
      } catch {
        corpo = '';
      }

      conteudo = [
        `status ${contexto?.status ?? '?'}`,
        '',
        corpo || error.message,
      ].join('\n');
    }

    setDceResultado({ pedidoId: order.id, conteudo });
  };

  /**
   * Consulta o Mercado Livre sobre como o envio deste pedido é classificado.
   * Só lê — não altera nada lá.
   */
  const diagnosticarEnvio = async (order: Order) => {
    setDiagnosticoId(order.id);
    setErrorMessage('');
    setDiagnostico(null);

    const { data, error } = await supabase.functions.invoke<{
      mode?: string | null;
      logistic_type?: string | null;
      status?: string | null;
      substatus?: string | null;
      conclusao?: string;
      error?: string;
    }>('ml-shipment-info', {
      body: { pedido_id: order.id },
    });

    setDiagnosticoId(null);

    if (error || !data?.conclusao) {
      let mensagem: string | undefined = data?.error;

      const contexto = (
        error as { context?: { json?: () => Promise<{ error?: string }> } } | null
      )?.context;

      if (!mensagem && contexto?.json) {
        try {
          const corpo = await contexto.json();
          mensagem = corpo?.error;
        } catch {
          // segue com a mensagem genérica
        }
      }

      setErrorMessage(mensagem ?? 'Não foi possível consultar o envio no Mercado Livre.');
      return;
    }

    setDiagnostico({
      pedidoId: order.id,
      mode: data.mode ?? null,
      logistic_type: data.logistic_type ?? null,
      status: data.status ?? null,
      substatus: data.substatus ?? null,
      conclusao: data.conclusao,
    });
  };

  const loadPendingIssues = async () => {
    const { data, error } = await supabase.functions.invoke<{
      success?: boolean;
      issues?: PendingIssue[];
    }>('ml-pending-issues');

    if (error || !data?.success) {
      // Não interrompe a tela por causa disso — é uma informação
      // complementar, não crítica para o funcionamento da página.
      console.error('Falha ao buscar pedidos com problema:', error);
      return;
    }

    setPendingIssues(data.issues ?? []);
  };

  const syncMercadoLivreOrders = async () => {
    setSyncingMl(true);
    setErrorMessage('');
    setSuccessMessage('');

    const { data: syncResult, error: syncInvokeError } = await supabase.functions.invoke<{
      success?: boolean;
      error?: string;
      total_encontrados?: number;
      criados?: number;
      atualizados?: number;
      pulados_sem_produto?: number;
      pulados_sem_fornecedor?: number;
      erros?: number;
    }>('ml-sync-orders');

    if (syncInvokeError || !syncResult?.success) {
      // Mesmo cuidado do ml-publish-product: em respostas não-2xx, o
      // supabase-js não popula "data" — o corpo real vem em
      // syncInvokeError.context.
      let mensagemEspecifica: string | undefined = syncResult?.error;

      const errorContext = (
        syncInvokeError as { context?: { json?: () => Promise<{ error?: string }> } } | null
      )?.context;

      if (!mensagemEspecifica && errorContext?.json) {
        try {
          const errorBody = await errorContext.json();
          mensagemEspecifica = errorBody?.error;
        } catch {
          // segue com a mensagem genérica abaixo
        }
      }

      setSyncingMl(false);
      setErrorMessage(mensagemEspecifica ?? 'Não foi possível sincronizar os pedidos do Mercado Livre.');
      return;
    }

    setSyncingMl(false);
    setSuccessMessage(
      `Sincronização concluída: ${syncResult.criados ?? 0} pedido(s) novo(s), ${
        syncResult.atualizados ?? 0
      } atualizado(s).`
    );

    await loadOrders();
    await loadPendingIssues();
  };

  const loadOrders = async () => {
    setLoading(true);
    setErrorMessage('');

    const {
      data: { user: usuarioAtual },
    } = await supabase.auth.getUser();

    setUsuarioId(usuarioAtual?.id ?? '');

    // Uma consulta para a tela inteira: a pendência é da conta, não do
    // pedido, e perguntar dentro de cada cartão seria a mesma resposta oito
    // vezes por página.
    const { data: pendencia } = await supabase.rpc('minha_pendencia_de_remetente');

    setRemetentePendente(
      (pendencia as { tem?: boolean; origem_no_envio?: string | null } | null) ?? null
    );

    if (usuarioAtual) {
      const { data: perfil } = await supabase
        .from('profiles')
        .select('role')
        .eq('id', usuarioAtual.id)
        .maybeSingle();

      setEhAdmin(perfil?.role === 'admin');
    }

    // O WhatsApp do fornecedor não é mais buscado — nem a cópia em
    // `orders.supplier_whatsapp`, nem o campo da tabela `suppliers`. Era por
    // aqui que ele chegava ao vendedor: bastava a tela de Pedidos carregar.
    // Vendedor falando direto com a fonte é o FullEstoque saindo do meio, e tirar
    // só o botão não adiantaria — o número seguia dentro do que o navegador
    // recebe, a um inspetor de distância. A devolução avisa o fornecedor pelo
    // Portal dele, que é onde ela sempre foi confirmada.
    const { data, error } = await supabase
      .from('orders')
      .select(`
        id,
        user_id,
        product_id,
        product_name,
        product_image_url,
        customer_name,
        customer_email,
        customer_phone,
        supplier_id,
        supplier_price,
        sale_price,
        profit,
        quantidade,
        lucro_liquido,
        custos_apurados_em,
        pago_ao_fornecedor_em,
        comprovante_path,
        recebimento_confirmado_em,
        reservado_em,
        ml_shipment_substatus,
        ml_liberacao_em,
        repasse_id,
        status,
        tracking_code,
        codigo_interno,
        ml_shipment_id,
        ml_order_id,
        ml_order_status,
        ml_logistic_type,
        taxa_embalagem,
        dce_emitida_em,
        dce_emitida_pelo_sistema,
        marketplace,
        created_at,
        suppliers (
          id,
          name,
          company_name,
          city,
          state,
          status,
          chave_pix,
          horario_corte,
          horario_corte_flex,
          avisos
        )
      `)
      .order('created_at', { ascending: false });

    // A política de RLS já limita às devoluções do próprio vendedor, então não
    // precisa filtrar por pedido aqui.
    const { data: devolucoesData } = await supabase
      .from('devolucoes')
      .select('*')
      .order('avisada_em', { ascending: false });

    const porPedido: Record<string, Devolucao> = {};

    ((devolucoesData || []) as Devolucao[]).forEach((devolucao) => {
      // A consulta vem da mais nova para a mais antiga, então a primeira de
      // cada pedido é a que vale.
      if (!porPedido[devolucao.order_id]) {
        porPedido[devolucao.order_id] = devolucao;
      }
    });

    setDevolucoes(porPedido);

    setLoading(false);

    if (error) {
      console.error('Erro ao carregar pedidos:', error);
      setOrders([]);
      setErrorMessage(`Não foi possível carregar os pedidos: ${error.message}`);
      return;
    }

    setOrders((data || []) as Order[]);
  };

  useEffect(() => {
    loadOrders();
    loadPendingIssues();
  }, []);

  const showSuccess = (message: string) => {
    setSuccessMessage(message);

    setTimeout(() => {
      setSuccessMessage('');
    }, 4000);
  };

  const getSupplier = (order: Order) => {
    if (Array.isArray(order.suppliers)) {
      return order.suppliers[0];
    }

    return order.suppliers || null;
  };


  const formatCurrency = (value: number) => {
    return `R$ ${Number(value || 0).toFixed(2).replace('.', ',')}`;
  };

  const formatDate = (value: string) => {
    return new Date(value).toLocaleDateString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };



  const getStatusStyle = (status: OrderStatus) => {
    if (status === 'pending') {
      return 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400';
    }

    if (status === 'sent_to_supplier') {
      return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400';
    }

    // O fornecedor marcou que está separando o pedido, pelo Portal.
    if (status === 'separating') {
      return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400';
    }

    if (status === 'shipped') {
      return 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400';
    }

    if (status === 'delivered') {
      return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400';
    }

    return 'bg-gray-100 text-gray-700 dark:bg-navy-700 dark:text-slate-300';
  };


  const handleDeleteOrder = async (orderId: string) => {
    const confirmDelete = window.confirm('Tem certeza que deseja excluir este pedido?');

    if (!confirmDelete) {
      return;
    }

    setActionId(orderId);
    setErrorMessage('');

    const { error } = await supabase.from('orders').delete().eq('id', orderId);

    setActionId(null);

    if (error) {
      console.error('Erro ao excluir pedido:', error);
      setErrorMessage(`Não foi possível excluir o pedido: ${error.message}`);
      return;
    }

    await loadOrders();
    showSuccess('Pedido excluído.');
  };

  const pedidosVisiveis = useMemo(() => {
    // Devolução some no meio de cem pedidos pagos, e é a que tem relógio
    // correndo: sem aba própria, o vendedor só descobre quando já perdeu.
    if (filtroRepasse === 'devolucoes') {
      return orders.filter((order) => devolucoes[order.id]);
    }

    if (filtroRepasse === 'cancelados') {
      return orders.filter(foiCancelado);
    }

    // Cancelado sai das duas abas de dinheiro.
    //
    // Em "A pagar" ele pedia repasse de mercadoria que não vai sair — e, pior,
    // parecia pedido normal esperando pagamento. Em "Pagos" ficava com cara de
    // pedido andando, que é como o vendedor do dia 01/10 leu a tela: "em
    // separação", semanas depois de o Mercado Livre ter cancelado.
    return filtroRepasse === 'pagar'
      ? orders.filter((order) => !order.pago_ao_fornecedor_em && !foiCancelado(order))
      : orders.filter((order) => order.pago_ao_fornecedor_em && !foiCancelado(order));
  }, [orders, filtroRepasse, devolucoes]);

  /** Busca do pedido que vai receber uma devolução nova. */
  const [buscaDevolucao, setBuscaDevolucao] = useState('');

  /**
   * Pedidos que podem receber devolução agora.
   *
   * Despachado ou entregue, e ainda sem devolução aberta. Antes de despachar
   * o produto está na bancada do fornecedor, e aí o caso é cancelamento.
   */
  const candidatosADevolucao = useMemo(() => {
    const termo = buscaDevolucao.trim().toLowerCase();

    if (termo.length < 3) return [];

    return orders
      .filter(
        (pedido) =>
          (pedido.status === 'shipped' || pedido.status === 'delivered') &&
          !devolucoes[pedido.id] &&
          [pedido.product_name, pedido.tracking_code, pedido.ml_order_id]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(termo)
      )
      .slice(0, 5);
  }, [orders, devolucoes, buscaDevolucao]);

  /** Devoluções a caminho sem o código de autorização colado. */
  const devolucoesPendentes = useMemo(
    () =>
      Object.values(devolucoes).filter(
        (devolucao) => devolucao.status === 'avisada' && !devolucao.codigo_autorizacao
      ).length,
    [devolucoes]
  );

  /**
   * Pedidos que ainda vão sair do fornecedor por agência ou coleta do Mercado
   * Livre. Os parados há mais de 5 dias não
   * contam: já foram resolvidos por fora, e cobrar código por eles é barulho.
   */
  const pedidosParaSair = useMemo(() => {
    const limite = Date.now() - 5 * 24 * 60 * 60 * 1000;

    return orders.filter(
      (pedido) =>
        (pedido.status === 'pending' || pedido.status === 'separating') &&
        pedido.ml_order_status !== 'cancelled' &&
        // Correios e Flex não usam o código: só agência e coleta do Mercado
        // Livre, que chegam iguais (`xd_drop_off`).
        pedido.ml_logistic_type !== 'drop_off' &&
        pedido.ml_logistic_type !== 'self_service' &&
        new Date(pedido.created_at).getTime() > limite
    ).length;
  }, [orders]);

  const totalPaginas = Math.max(1, Math.ceil(pedidosVisiveis.length / PEDIDOS_POR_PAGINA));

  // Volta para a primeira sempre que a aba muda: sem isso, trocar de "A
  // pagar" pra "Pagos" estando na página 3 mostraria uma lista vazia sem
  // explicação.
  useEffect(() => {
    setPaginaAtual(1);
  }, [filtroRepasse]);

  const pedidosDaPagina = useMemo(() => {
    const inicio = (paginaAtual - 1) * PEDIDOS_POR_PAGINA;
    return pedidosVisiveis.slice(inicio, inicio + PEDIDOS_POR_PAGINA);
  }, [pedidosVisiveis, paginaAtual]);

  const summary = useMemo(() => {
    const totalOrders = orders.length;
    const revenue = orders.reduce((total, order) => total + Number(order.sale_price || 0), 0);
    const profit = orders.reduce((total, order) => total + Number(order.profit || 0), 0);
    const pending = orders.filter((order) => order.status === 'pending').length;
    const delivered = orders.filter((order) => order.status === 'delivered').length;

    return {
      totalOrders,
      revenue,
      profit,
      pending,
      delivered,
    };
  }, [orders]);

  return (
    <div className="space-y-6">
      {/* Antes da lista: é pedido que não anda enquanto não for resolvido. */}
      <FlexTransportadora />

      {/* Coleta: quem decide se a venda sai por coleta ou agência é o
          Mercado Livre, venda a venda — nem o vendedor nem o fornecedor sabem
          antes. O motorista da coleta só leva o pacote com o código de
          autorização de hoje (o mesmo das devoluções), então todo vendedor
          com pedido para sair manda o código. Na agência ele só não é usado.
          Em Devoluções o mesmo campo já aparece. */}
      {pedidosParaSair > 0 && filtroRepasse !== 'devolucoes' && (
        <CodigoDoDia modo="coleta" aoSalvar={loadOrders} />
      )}

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-navy-900 dark:text-white">
            Pedidos
          </h1>

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-1">
            Acompanhe vendas, fornecedores, lucro e envio dos pedidos.
          </p>
        </div>

        <div className="flex gap-3">
          <button
            onClick={loadOrders}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white hover:bg-gray-50 dark:hover:bg-navy-700 text-sm font-medium transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Atualizar pedidos
          </button>

          <button
            onClick={syncMercadoLivreOrders}
            disabled={syncingMl}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-gold hover:bg-gold-hover text-black text-sm font-semibold transition-colors disabled:opacity-60"
          >
            {syncingMl ? (
              <Link2 className="w-4 h-4 animate-spin" />
            ) : (
              <MarketplaceBadge marketplace="Mercado Livre" showName={false} />
            )}
            {syncingMl ? 'Sincronizando...' : 'Sincronizar com Mercado Livre'}
          </button>
        </div>
      </div>

      {successMessage && (
        <div className="bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-xl p-4 flex items-start gap-3">
          <CheckCircle className="w-5 h-5 text-green-600 dark:text-green-400 mt-0.5" />

          <p className="text-green-700 dark:text-green-400 text-sm font-medium">
            {successMessage}
          </p>
        </div>
      )}

      {errorMessage && (
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-4 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 mt-0.5" />

          <p className="text-red-700 dark:text-red-400 text-sm font-medium">
            {errorMessage}
          </p>
        </div>
      )}

      {pendingIssues.length > 0 && (
        <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl overflow-hidden">
          <button
            onClick={() => setShowIssues((prev) => !prev)}
            className="w-full flex items-center justify-between gap-3 p-4 text-left"
          >
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
              <p className="text-amber-800 dark:text-amber-300 text-sm font-medium">
                {pendingIssues.length} pedido(s) do Mercado Livre não puderam ser processados automaticamente
              </p>
            </div>

            <span className="text-amber-700 dark:text-amber-400 text-xs font-medium shrink-0">
              {showIssues ? 'Ocultar' : 'Ver detalhes'}
            </span>
          </button>

          {showIssues && (
            <div className="border-t border-amber-200 dark:border-amber-800 divide-y divide-amber-200 dark:divide-amber-800">
              {pendingIssues.map((issue, index) => (
                <div key={`${issue.ml_order_id}-${index}`} className="p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
                  <div className="flex-1">
                    <p className="text-sm text-navy-900 dark:text-white font-medium">
                      {issue.ml_order_id ? `Pedido #${issue.ml_order_id}` : 'Pedido sem identificação'}
                    </p>
                    <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                      {issue.motivo}
                    </p>
                  </div>

                  <p className="text-xs text-gray-400 dark:text-slate-500 shrink-0">
                    {new Date(issue.data).toLocaleString('pt-BR')}
                  </p>
                </div>
              ))}

              <div className="p-4 bg-amber-100/50 dark:bg-amber-900/10">
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  Corrija o motivo indicado (ex: vincule um fornecedor ao produto) e clique em
                  "Sincronizar com Mercado Livre" para tentar novamente.
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Só aparece quando há algo parado. Fica acima dos números porque é
          dinheiro que os números não mostram. */}
      <ParadosNoCD />

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="text-sm text-gray-500 dark:text-slate-400">Pedidos</p>

          <p className="text-2xl font-bold text-navy-900 dark:text-white mt-1">
            {summary.totalOrders}
          </p>
        </div>

        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="text-sm text-gray-500 dark:text-slate-400">Faturamento</p>

          <p className="text-2xl font-bold text-navy-900 dark:text-white mt-1">
            {formatCurrency(summary.revenue)}
          </p>
        </div>

        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="text-sm text-gray-500 dark:text-slate-400">Lucro</p>

          <p className="text-2xl font-bold text-green-600 dark:text-green-400 mt-1">
            {formatCurrency(summary.profit)}
          </p>
        </div>

        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="text-sm text-gray-500 dark:text-slate-400">Pendentes</p>

          <p className="text-2xl font-bold text-yellow-600 dark:text-yellow-400 mt-1">
            {summary.pending}
          </p>
        </div>

        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="text-sm text-gray-500 dark:text-slate-400">Entregues</p>

          <p className="text-2xl font-bold text-navy-900 dark:text-white mt-1">
            {summary.delivered}
          </p>
        </div>
      </div>

      {/* Contagem em cada recorte, para o número responder antes do clique. */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            [
              'pagar',
              'A pagar',
              orders.filter((o) => !o.pago_ao_fornecedor_em && !foiCancelado(o)).length,
            ],
            [
              'pagos',
              'Pagos',
              orders.filter((o) => o.pago_ao_fornecedor_em && !foiCancelado(o)).length,
            ],
            [
              'devolucoes',
              'Devoluções',
              orders.filter((o) => devolucoes[o.id]).length,
            ],
            ['cancelados', 'Cancelados', orders.filter(foiCancelado).length],
          ] as ['pagar' | 'pagos' | 'devolucoes' | 'cancelados', string, number][]
        ).map(([id, rotulo, quantos]) => (
          <button
            key={id}
            type="button"
            onClick={() => setFiltroRepasse(id)}
            aria-pressed={filtroRepasse === id}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${
              filtroRepasse === id
                ? 'bg-navy-900 text-white dark:bg-white dark:text-navy-900'
                : 'border border-gray-200 dark:border-navy-600 text-gray-600 dark:text-slate-300 hover:bg-gray-50 dark:hover:bg-navy-700'
            }`}
          >
            {rotulo}
            <span className="font-mono tabular-nums opacity-70">{quantos}</span>

            {/* Devolução esperando o código tem relógio correndo: são duas
                tentativas do motorista e o produto se perde. A bolinha existe
                para isso — o número sozinho não diz que é urgente. */}
            {id === 'devolucoes' && devolucoesPendentes > 0 && (
              <span
                title="Devolução esperando o código de autorização"
                className="w-2 h-2 rounded-full bg-red-500"
              />
            )}
          </button>
        ))}
      </div>

      {/* Registrar a devolução mora aqui, e não só dentro do pedido: achar o
          pedido certo no meio de cem pagos era o passo que fazia a pessoa
          desistir — e devolução tem relógio correndo. */}
      {/* Primeiro o código do dia, depois o resto.
          É a única coisa desta aba com relógio correndo: o motorista chega com
          o pacote, pede o código na portaria, e são duas tentativas antes de o
          produto se perder. Registrar devolução pode esperar; isto não. */}
      {filtroRepasse === 'devolucoes' && <CodigoDoDia aoSalvar={loadOrders} />}

      {filtroRepasse === 'devolucoes' && (
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-5 shadow-sm">
          <p className="font-semibold text-navy-900 dark:text-white">
            Registrar uma devolução
          </p>

          <p className="text-sm text-gray-500 dark:text-slate-400 mt-0.5">
            Procure o pedido que está voltando. Só aparecem os que já foram
            despachados — antes disso o produto está com o fornecedor, e o caso
            é cancelamento.
          </p>

          <input
            id="buscar-para-devolver"
            value={buscaDevolucao}
            onChange={(evento) => setBuscaDevolucao(evento.target.value)}
            placeholder="Nome do produto, rastreio ou número da venda"
            className="w-full mt-3 px-4 py-2.5 rounded-lg bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 text-sm text-navy-900 dark:text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
          />

          {buscaDevolucao.trim().length >= 3 && (
            <ul className="mt-3 space-y-2">
              {candidatosADevolucao.length === 0 && (
                <li className="text-sm text-gray-500 dark:text-slate-400">
                  Nenhum pedido despachado com esse termo. Pedido com devolução
                  já aberta não aparece aqui — ele está na lista abaixo.
                </li>
              )}

              {candidatosADevolucao.map((pedido) => (
                <li
                  key={pedido.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 dark:border-navy-600 px-4 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-navy-900 dark:text-white truncate">
                      {pedido.product_name}
                    </p>

                    <p className="text-xs text-gray-500 dark:text-slate-400">
                      {pedido.tracking_code || 'sem rastreio'} ·{' '}
                      {formatDate(pedido.created_at)}
                    </p>
                  </div>

                  <DevolucaoNoPedido order={pedido} onMudou={loadOrders} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {loading ? (
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-16 text-center">
          <div className="w-10 h-10 border-4 border-gray-200 border-t-black dark:border-navy-700 dark:border-t-white rounded-full animate-spin mx-auto" />

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-4">
            Carregando pedidos...
          </p>
        </div>
      ) : pedidosVisiveis.length > 0 ? (
        <>
        <div className="space-y-5">
          {pedidosDaPagina.map((order) => {
            const supplier = getSupplier(order);

            return (
              <div
                key={order.id}
                className="bg-white dark:bg-navy-800 rounded-2xl border border-gray-200 dark:border-navy-700 shadow-sm overflow-hidden"
              >
                <div className="p-5">
                  <div className="flex flex-col xl:flex-row xl:items-start gap-5">
                    <div className="flex gap-4 flex-1">
                      {order.product_image_url ? (
                        <img
                          src={order.product_image_url}
                          alt={order.product_name}
                          className="w-24 h-24 rounded-xl object-cover bg-gray-100 dark:bg-navy-700"
                        />
                      ) : (
                        <div className="w-24 h-24 rounded-xl bg-gray-100 dark:bg-navy-700 flex items-center justify-center">
                          <Package className="w-8 h-8 text-gray-400" />
                        </div>
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <MarketplaceBadge
                            marketplace={order.marketplace}
                            className="px-2 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-700 dark:bg-navy-700 dark:text-slate-300"
                          />

                          {/* Cancelado no Mercado Livre manda no selo.
                              O carimbo interno continua onde parou — "em
                              separação", "enviado" — e mostrar isso num pedido
                              desfeito faz o vendedor cobrar do fornecedor um
                              envio que não existe mais. */}
                          <span
                            className={`px-2 py-1 rounded-full text-xs font-medium ${
                              foiCancelado(order)
                                ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
                                : getStatusStyle(order.status)
                            }`}
                          >
                            {foiCancelado(order)
                              ? 'Cancelado'
                              : order.status === 'pending' || order.status === 'separating'
                                ? rotuloDaEtapa(order)
                                : statusLabels[order.status] || order.status}
                          </span>

                          {order.tracking_code && (
                            <span className="px-2 py-1 rounded-full text-xs font-medium bg-gray-100 text-gray-700 dark:bg-navy-700 dark:text-slate-300">
                              Rastreio: {order.tracking_code}
                            </span>
                          )}
                        </div>

                        <h3 className="text-lg font-bold text-navy-900 dark:text-white mt-3">
                          {order.product_name}
                        </h3>

                        <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                          {Number(order.quantidade) > 1 && (
                            <span className="mr-2 inline-flex items-center rounded-full bg-gold/15 px-2 py-0.5 text-xs font-bold text-amber-700 dark:text-gold">
                              {order.quantidade} unidades
                            </span>
                          )}
                          Pedido criado em {formatDate(order.created_at)}
                        </p>

                        <p className="text-xs text-gray-400 dark:text-slate-500 mt-1 break-all">
                          Código: {order.id}
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 xl:w-[520px]">
                      <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-3">
                        <p className="text-xs text-gray-500 dark:text-slate-400">
                          Venda
                        </p>

                        {/* Com mais de uma unidade, o total — senão "Venda" mostrava
                            o preço de uma e o repasse de três, e parecia que o
                            vendedor tinha vendido uma e pagado mais caro. */}
                        <p className="text-sm font-bold text-navy-900 dark:text-white mt-1">
                          {formatCurrency(Number(order.sale_price) * Math.max(1, Number(order.quantidade) || 1))}
                        </p>
                        {Number(order.quantidade) > 1 && (
                          <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                            {order.quantidade} × {formatCurrency(order.sale_price)}
                          </p>
                        )}
                      </div>

                      <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-3">
                        <p className="text-xs text-gray-500 dark:text-slate-400">
                          Custo
                        </p>

                        <p className="text-sm font-bold text-navy-900 dark:text-white mt-1">
                          {formatCurrency(Number(order.supplier_price) * Math.max(1, Number(order.quantidade) || 1))}
                        </p>
                        {Number(order.quantidade) > 1 && (
                          <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                            {order.quantidade} × {formatCurrency(order.supplier_price)}
                          </p>
                        )}
                      </div>

                      <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-3">
                        <p className="text-xs text-gray-500 dark:text-slate-400">
                          Lucro líquido
                        </p>

                        {/* O lucro líquido já desconta comissão e frete. Enquanto
                            o Mercado Livre não fecha esses valores, cai no bruto
                            e a tela avisa, em vez de mostrar número otimista sem
                            ressalva. */}
                        <p
                          className={`text-sm font-bold mt-1 ${
                            Number(order.lucro_liquido ?? order.profit) < 0
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-green-600 dark:text-green-400'
                          }`}
                        >
                          {formatCurrency(order.lucro_liquido ?? order.profit)}
                        </p>

                        {!order.custos_apurados_em && (
                          <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-1">
                            sem taxas ainda
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                  {/* Por onde o pedido já passou, na largura toda do cartão. O selo
                      sozinho dizia "Pendente" por dias, e o vendedor achava que nada
                      estava acontecendo. Pedido desfeito não tem andamento para mostrar. */}
                  {!foiCancelado(order) && <LinhaDoTempoDoPedido pedido={order} />}


                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 mt-5">
                    <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-4">
                      <div className="flex items-start gap-3">
                        <Clock className="w-5 h-5 text-gray-600 dark:text-slate-400 mt-0.5" />

                        <div>
                          <p className="text-sm font-semibold text-navy-900 dark:text-white">
                            Cliente
                          </p>

                          <p className="text-sm text-gray-600 dark:text-slate-300 mt-1">
                            {order.customer_name || 'Cliente não informado'}
                          </p>

                          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                            Telefone: {order.customer_phone || 'Não informado'}
                          </p>

                          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                            E-mail: {order.customer_email || 'Não informado'}
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="bg-gray-50 dark:bg-navy-700 rounded-xl p-4">
                      <div className="flex items-start gap-3">
                        <Truck className="w-5 h-5 text-gray-600 dark:text-slate-400 mt-0.5" />

                        <div>
                          <p className="text-sm font-semibold text-navy-900 dark:text-white">
                            Fornecedor
                          </p>

                          <p className="text-sm text-gray-600 dark:text-slate-300 mt-1">
                            {supplier?.name || 'Fornecedor não vinculado'}
                          </p>

                          <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                            {supplier?.city
                              ? `${supplier.city}${supplier.state ? `/${supplier.state}` : ''}`
                              : 'Local não informado'}
                          </p>

                          {/* O corte do fornecedor, comparado com a hora agora
                              no Brasil. Antes isso vivia no WhatsApp, e o
                              vendedor descobria errando: mandava as 14h achando
                              que sairia no mesmo dia. */}
                          {[
                            situacaoDoCorte(supplier?.horario_corte ?? null, 'etiqueta normal'),
                            situacaoDoCorte(supplier?.horario_corte_flex ?? null, 'Flex'),
                          ]
                            .filter(Boolean)
                            .map((situacao) => (
                              <p
                                key={situacao!.texto}
                                className={`text-sm mt-1 ${
                                  situacao!.saiHoje
                                    ? 'text-green-600 dark:text-green-400'
                                    : 'text-amber-600 dark:text-amber-400'
                                }`}
                              >
                                {situacao!.texto}
                              </p>
                            ))}

                          {supplier?.avisos && (
                            <button
                              type="button"
                              onClick={() =>
                                setAvisosAbertos({
                                  nome: supplier.name,
                                  texto: supplier.avisos!,
                                })
                              }
                              className="inline-flex items-center gap-1.5 mt-2 text-sm font-medium text-navy-900 dark:text-white hover:underline"
                            >
                              <Info className="w-3.5 h-3.5" />
                              Ver avisos do fornecedor
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* O cancelamento explicado, com a conta do dinheiro.
                      Saber que foi cancelado não basta: quem já pagou o
                      fornecedor precisa saber que tem dinheiro a receber de
                      volta, e quem não pagou precisa saber que não deve
                      pagar. */}
                  {foiCancelado(order) && (
                    <div className="mt-4 flex items-start gap-3 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3">
                      <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />

                      <div className="min-w-0">
                        <p className="text-sm text-red-800 dark:text-red-200 leading-relaxed">
                          Esta venda foi cancelada no {order.marketplace}. Não há
                          o que despachar — se o pedido já tinha etiqueta, o
                          cancelamento veio depois dela.
                        </p>

                        {order.pago_ao_fornecedor_em && (
                          <p className="text-sm text-red-800 dark:text-red-200 leading-relaxed mt-2">
                            Você já pagou o fornecedor por este pedido. O valor
                            volta para você — fale com ele pelo contato do
                            pedido.
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Junto das outras ações do pedido, e depois dos dados de
                      cliente e fornecedor: pagar é a última coisa que se faz
                      olhando um pedido, não a primeira. */}
                  <RepasseNoPedido
                    order={order}
                    remetentePendente={
                      remetentePendente?.tem
                        ? { origem: remetentePendente.origem_no_envio ?? null }
                        : null
                    }
                    souODono={order.user_id === usuarioId}
                    fornecedor={
                      supplier
                        ? {
                            nome: supplier.company_name || supplier.name,
                            cidade: supplier.city ?? null,
                            chave_pix: supplier.chave_pix ?? null,
                          }
                        : null
                    }
                    onMudou={loadOrders}
                  />

                  <div className="mt-5 flex flex-col sm:flex-row gap-3">
                    {/* Registrar devolução saiu daqui: ficava em todo pedido
                        pago, e achar o certo no meio de cem era o passo que
                        fazia a pessoa desistir. Agora mora na aba Devoluções,
                        com busca. O que sobra no card é o acompanhamento de
                        uma devolução já aberta, mais abaixo. */}
                    {order.ml_shipment_id && (
                      <button
                        onClick={() => diagnosticarEnvio(order)}
                        disabled={diagnosticoId === order.id}
                        className="inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white hover:bg-gray-50 dark:hover:bg-navy-700 text-sm font-semibold transition-colors disabled:opacity-50"
                      >
                        <Truck className="w-4 h-4" />
                        {diagnosticoId === order.id ? 'Consultando...' : 'Dados de envio'}
                      </button>
                    )}

                    {/* A sonda "Testar DC-e" saiu daqui. Existia para descobrir
                        se a API de emissão existia — descobriu, e virou a
                        emissão de verdade logo abaixo. */}
                    {/* Sem envio, e o pedido não anda: nem etiqueta, nem
                        endereço. Reler o pedido no Mercado Livre é o que
                        resolve, e não precisa ser o vendedor a fazer. */}
                    {ehAdmin && !order.ml_shipment_id && (
                      <button
                        onClick={() => ressincronizar(order)}
                        disabled={dcePedidoId === order.id}
                        className="inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl border border-gray-200 dark:border-navy-600 text-navy-900 dark:text-white hover:bg-gray-50 dark:hover:bg-navy-700 text-sm font-semibold transition-colors disabled:opacity-50"
                      >
                        {dcePedidoId === order.id ? 'Lendo...' : 'Buscar envio no ML'}
                      </button>
                    )}

                    {order.ml_shipment_id && !order.dce_emitida_em && (
                      <button
                        onClick={() => consultarDce(order, 'emitir')}
                        disabled={dcePedidoId === order.id}
                        className="inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-black hover:bg-gray-900 text-white text-sm font-semibold transition-colors disabled:opacity-50"
                      >
                        Emitir DC-e
                      </button>
                    )}

                    {/* Excluir é para pedido que nasceu errado e nunca andou.
                        Depois que o dinheiro entra na história, apagar levaria
                        embora o registro do pagamento, o comprovante e a
                        confirmação do fornecedor — e o pedido sumiria da tela
                        dele sem explicação. O banco também recusa; ver a
                        migração 20260908200000. */}
                    {!order.pago_ao_fornecedor_em && !order.recebimento_confirmado_em && (
                    <button
                      onClick={() => handleDeleteOrder(order.id)}
                      disabled={actionId === order.id}
                      className="inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl border border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 text-sm font-semibold transition-colors disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4" />
                      Excluir
                    </button>
                    )}
                  </div>

                  {/* A DC-e é documento fiscal em nome do vendedor. Quando quem
                      emitiu foi o sistema, ele tem o direito de saber — dizer
                      isso baixinho aqui é o mínimo que justifica emitir sem
                      ele clicar. */}
                  {order.dce_emitida_em && (
                    <p className="mt-3 text-xs text-gray-500 dark:text-slate-400 leading-relaxed">
                      Declaração de Conteúdo (DC-e){' '}
                      {order.dce_emitida_pelo_sistema
                        ? 'emitida automaticamente pelo FullEstoque'
                        : 'emitida'}{' '}
                      em{' '}
                      {new Date(order.dce_emitida_em).toLocaleString('pt-BR', {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                      .
                    </p>
                  )}

                  {/* Devolução já registrada: onde está e quanto falta do
                      prazo do CD. Fica fora da fileira de botões porque é
                      estado do pedido, não uma ação. */}
                  {devolucoes[order.id] && (
                    <DevolucaoNoPedido
                      order={order}
                      devolucao={devolucoes[order.id]}
                      onMudou={loadOrders}
                    />
                  )}

                  {ehAdmin && dceResultado?.pedidoId === order.id && (
                    <div className="mt-4 rounded-xl bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 p-4">
                      <p className="text-sm font-semibold text-navy-900 dark:text-white">
                        Resposta da API de DC-e
                      </p>

                      <pre className="mt-3 text-xs text-navy-900 dark:text-slate-200 overflow-x-auto whitespace-pre-wrap break-words">
                        {dceResultado.conteudo}
                      </pre>
                    </div>
                  )}

                  {/* Diagnóstico de envio — decide qual caminho a confirmação
                      de despacho no Mercado Livre precisa seguir. */}
                  {diagnostico?.pedidoId === order.id && (
                    <div className="mt-4 rounded-xl bg-gray-50 dark:bg-navy-700 border border-gray-200 dark:border-navy-600 p-4">
                      <p className="text-sm font-semibold text-navy-900 dark:text-white">
                        Como o Mercado Livre classifica este envio
                      </p>

                      <dl className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
                        {[
                          ['Modo', diagnostico.mode],
                          ['Logística', diagnostico.logistic_type],
                          ['Status', diagnostico.status],
                          ['Substatus', diagnostico.substatus],
                        ].map(([rotulo, valor]) => (
                          <div key={rotulo as string}>
                            <dt className="text-xs text-gray-500 dark:text-slate-400">{rotulo}</dt>
                            <dd className="text-sm font-medium text-navy-900 dark:text-white mt-1 break-all">
                              {valor ?? '—'}
                            </dd>
                          </div>
                        ))}
                      </dl>

                      <p className="text-sm text-gray-600 dark:text-slate-300 mt-4 leading-relaxed">
                        {diagnostico.conclusao}
                      </p>

                      <button
                        onClick={() => setDiagnostico(null)}
                        className="text-sm font-semibold text-navy-900 dark:text-white hover:underline mt-3"
                      >
                        Fechar
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <Pagination
          page={paginaAtual}
          totalPages={totalPaginas}
          onPageChange={setPaginaAtual}
          label="Páginas de pedidos"
        />
        </>
      ) : (
        <div className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 p-16 text-center">
          <Package className="w-12 h-12 text-gray-300 dark:text-navy-600 mx-auto mb-4" />

          <h3 className="text-navy-900 dark:text-white font-semibold">
            Nenhum pedido encontrado
          </h3>

          <p className="text-gray-500 dark:text-slate-400 text-sm mt-2">
            Quando você registrar uma venda em Meus Anúncios, o pedido aparecerá aqui.
          </p>
        </div>
      )}

      {avisosAbertos && (
        <ModalPortal>
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
            <div className="bg-white dark:bg-navy-800 rounded-2xl w-full max-w-lg max-h-[calc(100vh-2rem)] overflow-y-auto shadow-2xl">
              <div className="p-5 border-b border-gray-200 dark:border-navy-700 flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-lg font-semibold text-navy-900 dark:text-white">
                    Avisos do fornecedor
                  </h3>

                  <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                    {avisosAbertos.nome}
                  </p>
                </div>

                <button
                  onClick={() => setAvisosAbertos(null)}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-white shrink-0"
                  aria-label="Fechar"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <p className="p-5 text-sm text-gray-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                {avisosAbertos.texto}
              </p>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}