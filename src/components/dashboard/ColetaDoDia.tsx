import { useState } from 'react';
import { Loader2, Store, Truck } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import CodigoDoDia from './CodigoDoDia';

/**
 * Coleta ou agência — e, se for coleta, o código de hoje.
 *
 * Desde 01/12/2026 boa parte dos vendedores envia por coleta: o motorista do
 * Mercado Livre vai ao galpão do fornecedor (normalmente das 11h às 13h) e só
 * leva os pacotes com o código de autorização do dia. Na etiqueta, coleta e
 * agência são idênticas, e o Mercado Livre manda as duas do mesmo jeito pela
 * API — quem sabe como envia é o vendedor. Por isso a pergunta, uma vez só.
 *
 * O código não sai pela API do Mercado Livre: chega no app, e-mail e WhatsApp
 * do vendedor. Então é colado aqui, e o fornecedor vê em cada pedido.
 */
export default function ColetaDoDia({
  enviaPorColeta,
  aoMudar,
  aoSalvarCodigo,
}: {
  enviaPorColeta: boolean | null;
  aoMudar: (coleta: boolean) => void;
  aoSalvarCodigo?: () => void;
}) {
  const [salvando, setSalvando] = useState<boolean | null>(null);
  const [erro, setErro] = useState('');

  const responder = async (coleta: boolean) => {
    setSalvando(coleta);
    setErro('');

    const { error } = await supabase.rpc('vendedor_define_coleta', { p_coleta: coleta });

    setSalvando(null);

    if (error) {
      setErro('Não foi possível salvar. Tente de novo.');
      return;
    }

    aoMudar(coleta);
  };

  if (enviaPorColeta === true) {
    return (
      <CodigoDoDia
        modo="coleta"
        aoSalvar={aoSalvarCodigo}
        aoDizerQueNaoEColeta={() => responder(false)}
      />
    );
  }

  if (enviaPorColeta === false) return null;

  return (
    <div className="bg-white dark:bg-navy-800 rounded-xl border-2 border-gold p-5 shadow-sm">
      <p className="font-semibold text-navy-900 dark:text-white">
        Como o Mercado Livre leva os seus pedidos do fornecedor?
      </p>

      <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 leading-relaxed">
        Na coleta, o motorista só leva os pacotes com o <strong>código de autorização de hoje</strong>,
        e o fornecedor não tem como saber quem é coleta. Responda uma vez — dá para mudar depois.
      </p>

      <div className="grid sm:grid-cols-2 gap-3 mt-4">
        <button
          type="button"
          onClick={() => responder(true)}
          disabled={salvando !== null}
          className="flex items-start gap-3 text-left p-4 rounded-lg border border-gray-200 dark:border-navy-600 hover:border-gold hover:bg-gold/5 transition-colors disabled:opacity-60"
        >
          {salvando === true ? (
            <Loader2 className="w-5 h-5 animate-spin text-gold shrink-0" aria-hidden="true" />
          ) : (
            <Truck className="w-5 h-5 text-gold shrink-0" aria-hidden="true" />
          )}
          <span>
            <span className="block font-semibold text-navy-900 dark:text-white text-sm">Coleta</span>
            <span className="block text-xs text-gray-500 dark:text-slate-400 mt-0.5">
              O motorista passa no fornecedor e pede o código do dia
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => responder(false)}
          disabled={salvando !== null}
          className="flex items-start gap-3 text-left p-4 rounded-lg border border-gray-200 dark:border-navy-600 hover:border-gray-400 transition-colors disabled:opacity-60"
        >
          {salvando === false ? (
            <Loader2 className="w-5 h-5 animate-spin text-gray-400 shrink-0" aria-hidden="true" />
          ) : (
            <Store className="w-5 h-5 text-gray-400 shrink-0" aria-hidden="true" />
          )}
          <span>
            <span className="block font-semibold text-navy-900 dark:text-white text-sm">Agência ou ponto</span>
            <span className="block text-xs text-gray-500 dark:text-slate-400 mt-0.5">
              O fornecedor leva os pacotes até o ponto do Mercado Livre
            </span>
          </span>
        </button>
      </div>

      {erro && <p className="text-sm text-red-600 dark:text-red-400 mt-3">{erro}</p>}
    </div>
  );
}
