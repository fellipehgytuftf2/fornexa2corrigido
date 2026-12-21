-- O fornecedor mudou de galpão: todo vendedor precisa trocar o remetente.
--
-- Até aqui a declaração do vendedor valia para sempre. Em dezembro de 2026 a
-- MS Digital foi de São Paulo para o Rio, com 577 vendedores declarados no CEP
-- antigo: sem isto, todos seguiriam publicando com o remetente errado.
--
-- Nada muda enquanto o CEP do fornecedor não mudar. Quando ele muda, por
-- qualquer caminho (admin ou Portal), o gatilho guarda a data e a cidade de
-- antes, e a declaração feita com o CEP velho deixa de valer.

alter table public.suppliers
  add column if not exists endereco_mudou_em timestamptz,
  add column if not exists cidade_anterior text;

comment on column public.suppliers.endereco_mudou_em is
  'Quando o CEP do galpão mudou. Venda anterior a isto, saindo da cidade_anterior, não tem a etiqueta travada.';

create or replace function public.anota_mudanca_de_endereco()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_antes text := regexp_replace(coalesce(old.cep, ''), '\D', '', 'g');
  v_depois text := regexp_replace(coalesce(new.cep, ''), '\D', '', 'g');
begin
  -- Primeiro cadastro não é mudança, e apagar o CEP também não.
  if v_antes <> '' and v_depois <> '' and v_antes <> v_depois then
    new.endereco_mudou_em := now();
    new.cidade_anterior := old.city;
  end if;

  return new;
end;
$$;

drop trigger if exists anota_mudanca_de_endereco on public.suppliers;
create trigger anota_mudanca_de_endereco
  before update on public.suppliers
  for each row
  execute function public.anota_mudanca_de_endereco();


/**
 * O endereço novo que falta este vendedor configurar, ou nada.
 *
 * Entra quem declarou com o CEP antigo e quem já anuncia produto desse
 * fornecedor sem nunca ter declarado.
 */
create or replace function public.minha_troca_de_endereco()
returns table (
  supplier_id uuid, fornecedor text, cep text, logradouro text, numero text,
  bairro text, complemento text, cidade text, estado text, cidade_anterior text
)
language sql
stable
security definer
set search_path = public
as $$
  select s.id, coalesce(nullif(s.company_name, ''), s.name), s.cep, s.logradouro,
         s.numero, s.bairro, s.complemento, s.city, s.state, s.cidade_anterior
  from public.suppliers s
  left join public.origem_declarada od on od.user_id = auth.uid()
  where auth.uid() is not null
    and s.endereco_mudou_em is not null
    and (
      (od.supplier_id = s.id
        and regexp_replace(od.cep, '\D', '', 'g') <> regexp_replace(coalesce(s.cep, ''), '\D', '', 'g'))
      or (od.user_id is null and exists (
        select 1 from public.user_products up
        where up.user_id = auth.uid() and up.supplier_id = s.id and up.ml_item_id is not null
      ))
    )
  limit 1;
$$;

revoke all on function public.minha_troca_de_endereco() from public, anon;
grant execute on function public.minha_troca_de_endereco() to authenticated;


-- A declaração com o CEP antigo deixa de contar também na tela de Integrações.
create or replace function public.minha_origem_declarada()
returns table (
  declarada_em timestamptz, confirmada_em timestamptz,
  desmentida_em timestamptz, origem_no_envio text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return;
  end if;

  return query
  select o.declarada_em, o.confirmada_em, o.desmentida_em, o.origem_no_envio
  from public.origem_declarada o
  join public.suppliers s on s.id = o.supplier_id
  where o.user_id = auth.uid()
    and (
      s.endereco_mudou_em is null
      or regexp_replace(o.cep, '\D', '', 'g') = regexp_replace(coalesce(s.cep, ''), '\D', '', 'g')
    );
end;
$$;
