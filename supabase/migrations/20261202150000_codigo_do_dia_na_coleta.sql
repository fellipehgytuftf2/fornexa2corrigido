-- Código do dia também para a COLETA.
--
-- POR QUE
--
-- Desde 01/12/2026 boa parte dos vendedores passou a enviar por coleta: o
-- motorista do Mercado Livre vai ao galpão do fornecedor, normalmente das 11h
-- às 13h, e só leva os pacotes com o código de autorização do dia. É o MESMO
-- código das devoluções ("use-o se tiver coletas ou devoluções programadas").
--
-- O fornecedor não tem como saber quem é coleta: na etiqueta, coleta e
-- agência são idênticas, e o Mercado Livre manda as duas como `xd_drop_off`.
-- Sem o código, o pedido fica no galpão, atrasa e vira cancelamento.
--
-- O código também não sai pela API: chega só no app, e-mail e WhatsApp do
-- vendedor. Então quem sabe que é coleta é o vendedor, e quem tem o código é
-- ele. Esta migração:
--   1. guarda se o vendedor envia por coleta (ele responde uma vez);
--   2. mostra ao fornecedor, em cada pedido, se é coleta e o código de hoje;
--   3. cobra o código às 8h e às 10h de quem é coleta e tem pedido para sair.

-- ----------------------------------------------------------------------------
-- 1. Como o vendedor envia
-- ----------------------------------------------------------------------------
-- null = ainda não respondeu. A tela pergunta enquanto for null.

alter table public.profiles
  add column if not exists envia_por_coleta boolean;

comment on column public.profiles.envia_por_coleta is
  'true = o Mercado Livre coleta os pedidos no fornecedor (precisa do código do dia); false = agência/ponto; null = não respondeu.';

create or replace function public.vendedor_define_coleta(p_coleta boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'é preciso estar logado';
  end if;

  update public.profiles set envia_por_coleta = p_coleta where id = auth.uid();

  return jsonb_build_object('ok', true, 'coleta', p_coleta);
end;
$$;

revoke all on function public.vendedor_define_coleta(boolean) from public, anon;
grant execute on function public.vendedor_define_coleta(boolean) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. O fornecedor vê coleta e código em cada pedido
-- ----------------------------------------------------------------------------
-- A view é recriada a partir da definição atual, só acrescentando duas
-- colunas no fim — assim nada do que já existe muda de lugar.

do $$
declare
  v_def text;
begin
  v_def := pg_get_viewdef('public.pedidos_do_fornecedor'::regclass, true);

  if position('vendedor_coleta' in v_def) > 0 then
    return;
  end if;

  v_def := regexp_replace(
    v_def,
    '\s+FROM orders o\s',
    E',\n    vendedor.envia_por_coleta AS vendedor_coleta,\n    codigo_hoje.codigo AS codigo_do_dia_vendedor\n   FROM orders o\n'
  );

  v_def := regexp_replace(
    v_def,
    '\s+WHERE o\.supplier_id = current_supplier_id\(\)',
    E'\n     LEFT JOIN codigos_de_devolucao codigo_hoje ON codigo_hoje.user_id = o.user_id AND codigo_hoje.dia = (now() AT TIME ZONE ''America/Sao_Paulo'')::date\n  WHERE o.supplier_id = current_supplier_id()'
  );

  execute 'create or replace view public.pedidos_do_fornecedor with (security_invoker = false) as ' || v_def;
end $$;

-- ----------------------------------------------------------------------------
-- 3. Cobrança: devolução esperando OU coleta com pedido para sair
-- ----------------------------------------------------------------------------

create or replace function public.cobrar_codigo_do_dia()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hoje date;
  v_cobrados integer := 0;
  v_titulo text;
  v_corpo text;
  r record;
begin
  v_hoje := (now() at time zone 'America/Sao_Paulo')::date;

  for r in
    with devolucoes as (
      select d.user_id, count(*) as qtd
      from public.devolucoes d
      where d.status = 'avisada'
      group by d.user_id
    ),
    coletas as (
      -- Pedido que ainda vai sair do galpão. Os de mais de 5 dias parados
      -- não entram: provavelmente já foram resolvidos por fora, e cobrar por
      -- eles seria barulho.
      select o.user_id, count(*) as qtd
      from public.orders o
      join public.profiles p on p.id = o.user_id
      where p.envia_por_coleta is true
        and o.status in ('pending', 'separating')
        and o.ml_order_status is distinct from 'cancelled'
        and coalesce(o.ml_logistic_type, '') <> 'self_service'
        and o.created_at > now() - interval '5 days'
      group by o.user_id
    )
    select
      coalesce(dv.user_id, cl.user_id) as user_id,
      coalesce(dv.qtd, 0) as devolucoes,
      coalesce(cl.qtd, 0) as coletas
    from devolucoes dv
    full join coletas cl on cl.user_id = dv.user_id
    where not exists (
      select 1 from public.codigos_de_devolucao c
      where c.user_id = coalesce(dv.user_id, cl.user_id) and c.dia = v_hoje
    )
  loop
    if r.coletas > 0 then
      v_titulo := case
        when r.coletas = 1 then 'Mande o código de autorização de hoje: 1 pedido sai na coleta'
        else format('Mande o código de autorização de hoje: %s pedidos saem na coleta', r.coletas)
      end;
      v_corpo :=
        'O Mercado Livre manda de manhã o "Código de autorização de hoje" (no app, e-mail e WhatsApp). ' ||
        'Sem ele, o motorista da coleta não leva seus pacotes do fornecedor — o pedido atrasa e pode ser cancelado.' ||
        E'\n\n' ||
        'Cole o código em Pedidos assim que receber. Um código só vale para todas as coletas e devoluções de hoje.';
    else
      v_titulo := case
        when r.devolucoes = 1 then 'Mande o código de devolução de hoje'
        else format('Mande o código de devolução de hoje (%s devoluções esperando)', r.devolucoes)
      end;
      v_corpo :=
        'O Mercado Livre gera um código por dia, e é ele que libera o motorista na portaria do fornecedor. Sem o código de hoje, o motorista vai embora com o seu produto — e na segunda tentativa ele se perde.' ||
        E'\n\n' ||
        'Um código só vale para todas as suas devoluções de hoje. Cole em Pedidos assim que receber.';
    end if;

    -- Aviso ainda não lido é atualizado, em vez de empilhar outro.
    update public.avisos a
    set titulo = v_titulo,
        corpo = v_corpo,
        quantidade = r.coletas + r.devolucoes,
        criado_em = now()
    where a.alvo_user_id = r.user_id
      and a.tipo = 'codigo-do-dia-faltando'
      and not exists (
        select 1 from public.avisos_lidos l
        where l.aviso_id = a.id and l.user_id = r.user_id
      );

    if not found then
      insert into public.avisos (
        titulo, corpo, link_rotulo, link_para, alvo_user_id, tipo, quantidade
      )
      values (
        v_titulo, v_corpo, 'Informar o código', '/dashboard/orders',
        r.user_id, 'codigo-do-dia-faltando', r.coletas + r.devolucoes
      );
    end if;

    v_cobrados := v_cobrados + 1;
  end loop;

  if v_cobrados > 0 then
    insert into public.log_integracao_ml (contexto, mensagem, detalhes)
    values (
      'cobrar-codigo-do-dia',
      format('%s vendedor(es) cobrados pelo código de hoje.', v_cobrados),
      jsonb_build_object('cobrados', v_cobrados, 'dia', v_hoje)
    );
  end if;

  return jsonb_build_object('ok', true, 'cobrados', v_cobrados);
end;
$$;

revoke all on function public.cobrar_codigo_do_dia() from public, anon, authenticated;

-- Às 8h já existia. Às 10h cobra de novo quem ainda não mandou: a coleta
-- começa às 11h.
select cron.schedule(
  'cobrar-codigo-do-dia-reforco',
  '0 13 * * 1-6',
  $$ select public.cobrar_codigo_do_dia(); $$
);
