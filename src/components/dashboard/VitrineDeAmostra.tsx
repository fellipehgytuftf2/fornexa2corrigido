import { Info } from 'lucide-react';

/**
 * O que o catálogo mostra enquanto não há nenhum produto para vender.
 *
 * Nasceu em 21/12/2026, na mudança do estoque de São Paulo para o Rio: a loja
 * antiga esvaziou antes de a nova abrir, e o catálogo ficou em branco. São os
 * produtos do estoque antigo que os vendedores mais anunciaram.
 *
 * É só para olhar: sem preço (o custo do Rio pode ser outro), sem botão e com a
 * etiqueta "Indisponível". Anunciar daqui seria vender o que não existe. Some
 * sozinha quando o primeiro produto de verdade entra no catálogo.
 */
export const PRODUTOS_DE_AMOSTRA = [
  'fbe2eb15-8683-4cab-b128-ce929c0c2ac9',
  'bdb9f048-f34c-474a-b2a1-9eaee2c1c643',
  'fee283fb-e683-4486-9352-4c49f81969c7',
  '08c54c13-c2bc-4cdf-8832-fe59487bf755',
  '6de10685-87be-4cec-8f5c-6eb00062d9ec',
  'f47f061a-e53d-46e0-a0d3-7805810ba17e',
  'b3141714-3d10-43ae-8077-aad43172ee3d',
  '762372fd-8818-498a-a9d6-735e7fec9f90',
  'f6031e01-e50d-4abc-9a41-81f81977f972',
  '7e9286d1-eaa3-42fc-a0f4-f645f63e60df',
  '34880d20-3379-4ece-b6b9-506de4e2b6ed',
  '4f03723f-a3a5-4705-9378-226e0ef1ace7',
  '00b1e763-a1af-4e11-ba03-b18fb1ef69c0',
  'c3563e9f-08f6-4280-bdb2-f805dd46f5d5',
  '3f19fdf6-3ad4-4153-bd80-cbd87aee1e22',
  '505d9d0d-7e3d-46c3-b2d8-d26ef2464882',
  '7eecf36f-4e8b-4c91-9d53-b4dbc6300771',
  '8534f99b-029b-4288-9baf-5a35c9ff57ff',
  '8966a08b-0eb9-460d-8b96-3415e5c6e70a',
  'e1180942-ace8-4873-bcf7-eae59b4dd9dd',
  'fad19db1-116f-4005-9b74-48a922552c05',
  'af7a1f6f-cd1d-4a3f-b1c2-945cb9d19a93',
  '1c7e30c2-08f4-4626-bc13-9f8cc11fcd1a',
  '329c6da9-089e-4ce1-b1f8-82f47b36c056',
];

export interface ProdutoDeAmostra {
  id: string;
  name: string;
  category: string;
  image_url: string;
}

export default function VitrineDeAmostra({ produtos }: { produtos: ProdutoDeAmostra[] }) {
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-xl border border-gold/30 bg-gold/10 px-4 py-3">
        <Info className="w-5 h-5 text-navy-900 dark:text-white shrink-0 mt-0.5" aria-hidden="true" />

        <div className="text-sm text-navy-900 dark:text-white leading-relaxed">
          <p className="font-semibold">O estoque está mudando para o Rio de Janeiro</p>
          <p className="mt-0.5">
            Os produtos abaixo são uma amostra do estoque anterior e não podem ser anunciados
            agora. Os novos aparecem aqui assim que forem liberados.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6 gap-3">
        {produtos.map((produto) => (
          <div
            key={produto.id}
            className="bg-white dark:bg-navy-800 rounded-xl border border-gray-200 dark:border-navy-700 shadow-sm overflow-hidden"
          >
            <div className="relative bg-white">
              <img
                src={produto.image_url}
                alt={produto.name}
                loading="lazy"
                className="w-full aspect-square object-contain bg-white p-2 opacity-70"
              />

              <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-white/90 text-navy-900 text-[10px] font-semibold">
                {produto.category}
              </span>
            </div>

            <div className="p-3 space-y-2">
              <h3 className="text-navy-900 dark:text-white font-bold text-sm line-clamp-2 min-h-[2.5rem]">
                {produto.name}
              </h3>

              <p className="w-full px-3 py-1.5 rounded-lg bg-gray-100 dark:bg-navy-700 text-gray-600 dark:text-slate-300 text-xs font-semibold text-center">
                Indisponível
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
