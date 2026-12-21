// Qual loja da MS Digital o catalogo segue.
//
// Era "dropshippingsp" (Sao Paulo). Em 19/12/2026 ela passou de 858 para 3
// produtos, e o llms.txt do site passou a apontar para "dropshippingrj" (Rio de
// Janeiro). O endereco estava repetido em tres lugares; agora fica so aqui, e a
// proxima mudanca do fornecedor e trocar uma palavra.
export const LOJA = "dropshippingrj";
export const URL_LOJA = `https://msdigitaldrop.com.br/c/${LOJA}`;

// O numero do vendedor "Drop Rio de Janeiro", publico no endereco do catalogo.
// Reserva para quando a pagina, aberta com o login do servidor, nao o mostra.
export const VENDEDOR_PADRAO = "21968149888";

// O CEP do galpao antigo, em Sao Paulo. Enquanto o cadastro do fornecedor ainda
// estiver com ele, produto do Rio nao entra na vitrine: o vendedor anunciaria
// com o remetente errado. Trocou o endereco no cadastro, a rodada seguinte libera.
export const CEP_DO_GALPAO_ANTIGO = "01109010";
