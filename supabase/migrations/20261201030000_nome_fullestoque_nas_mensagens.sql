-- Nome novo: FullEstoque (antes FORNEXA). Aplicado em 01/12/2026.
-- Troca o nome nas mensagens que estas funções mandam para vendedor,
-- fornecedor e admin. Só texto: a lógica das funções não muda.
do $$ declare r record; def text; begin
for r in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('suporte_confirma_recebimento', 'fornecedor_confirma_recebimento',
                             'admin_pausas_por_estoque', 'notificar_anuncios_por_estoque',
                             'admin_criar_afiliado') loop
  def := replace(pg_get_functiondef(r.oid), 'FORNEXA', 'FullEstoque');
  execute def;
end loop; end $$;
