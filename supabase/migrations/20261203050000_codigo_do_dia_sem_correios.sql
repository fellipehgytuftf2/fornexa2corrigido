-- Código do dia: Correios fora da cobrança.
--
-- O fornecedor explicou (03/12/2026) as modalidades que o Mercado Livre
-- escolhe para cada vendedor: Correios, Agência ML, Coleta, Flex (o vendedor
-- liga) e Turbo (não trabalhamos). Correios (`drop_off`) não usa o código de
-- autorização; só agência e coleta, que chegam iguais (`xd_drop_off`).
-- Cobrar o código de quem só tem pedido nos Correios era incômodo à toa.

do $$
declare
  v_def text;
begin
  v_def := pg_get_functiondef('public.cobrar_codigo_do_dia'::regproc);

  if position('''drop_off''' in v_def) > 0 then
    return;
  end if;

  v_def := replace(
    v_def,
    $a$and coalesce(o.ml_logistic_type, '') <> 'self_service'$a$,
    $b$and coalesce(o.ml_logistic_type, '') not in ('self_service', 'drop_off')$b$
  );

  execute v_def;
end $$;
