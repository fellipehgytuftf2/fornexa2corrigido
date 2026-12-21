import { useEffect, useState } from 'react';
import { MapPin } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import DeclararOrigem from './DeclararOrigem';

export interface TrocaDeEndereco {
  supplier_id: string;
  fornecedor: string;
  cep: string | null;
  logradouro: string | null;
  numero: string | null;
  bairro: string | null;
  complemento: string | null;
  cidade: string | null;
  estado: string | null;
  cidade_anterior: string | null;
}

/**
 * O fornecedor mudou de galpão, e o remetente deste vendedor ficou para trás.
 *
 * Fica em todas as telas e não tem como dispensar: enquanto ele não trocar, a
 * venda nova sai com o endereço antigo e a devolução volta para um galpão
 * vazio. Some quando ele confirma o CEP novo.
 */
export default function AvisoTrocaDeEndereco() {
  const [troca, setTroca] = useState<TrocaDeEndereco | null>(null);

  useEffect(() => {
    supabase.rpc('minha_troca_de_endereco').then(({ data }) => {
      setTroca((data as TrocaDeEndereco[] | null)?.[0] ?? null);
    });
  }, []);

  if (!troca) return null;

  return <FaixaDeTroca troca={troca} onTrocado={() => setTroca(null)} />;
}

export function FaixaDeTroca({
  troca,
  onTrocado,
  abertaDeInicio = false,
}: {
  troca: TrocaDeEndereco;
  onTrocado: () => void;
  abertaDeInicio?: boolean;
}) {
  const [aberta, setAberta] = useState(abertaDeInicio);
  const destino = [troca.cidade, troca.estado].filter(Boolean).join('/');

  return (
    <>
      <div
        role="alert"
        className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 mb-6"
      >
        <MapPin className="hidden sm:block w-5 h-5 text-red-600 dark:text-red-400 shrink-0" aria-hidden="true" />

        <div className="flex-1 text-sm text-red-800 dark:text-red-200 leading-relaxed">
          <p className="font-semibold">
            O fornecedor mudou para {destino}. Troque seu endereço no Mercado Livre
          </p>
          <p className="mt-0.5">
            Até você trocar, não dá para publicar anúncios, e as etiquetas das vendas novas
            ficam travadas.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setAberta(true)}
          className="shrink-0 px-4 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold transition-colors"
        >
          Ver endereço novo
        </button>
      </div>

      {aberta && (
        <DeclararOrigem
          supplierId={troca.supplier_id}
          fornecedor={troca.fornecedor}
          endereco={troca}
          cepDoFornecedor={troca.cep}
          mudouDe={troca.cidade_anterior ?? 'outra cidade'}
          rotuloDoBotao="Já troquei no Mercado Livre"
          onCancelar={() => setAberta(false)}
          onDeclarado={onTrocado}
        />
      )}
    </>
  );
}
