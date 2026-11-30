#!/bin/zsh
# Interruptor de emergencia del candado del Puente (gana a lo que se elija en la app). Desde el Mac, en un paso:
#   zsh scripts/candado-total.sh si      → candado TOTAL: todo lo del chat vuelve a pedir Face ID
#   zsh scripts/candado-total.sh no      → quita el total: vuelve a mandar lo elegido en la app o, si no, CANDADO de wrangler.jsonc
#   zsh scripts/candado-total.sh estado  → dice si el interruptor existe (solo nombres; nunca muestra valores)
# Funciona al momento: «wrangler secret put» crea una versión nueva con el MISMO código que ya está publicado.
# Sobrevive a los «wrangler deploy» siguientes (los secretos se conservan).
set -euo pipefail
cd "${0:A:h}/.."
case "${1:-}" in
  si) printf si | npx wrangler secret put CANDADO_TOTAL ;;
  no) printf no | npx wrangler secret put CANDADO_TOTAL ;;
  estado)
    if npx wrangler secret list | grep -q '"CANDADO_TOTAL"'; then
      echo "El interruptor CANDADO_TOTAL existe. Su valor no se lee desde aquí: en el chat, «ver_pasaron_solos» dice el modo."
    else
      echo "El interruptor CANDADO_TOTAL no existe: manda lo elegido en la app o, si no, CANDADO de wrangler.jsonc."
    fi ;;
  *) echo "Uso: zsh scripts/candado-total.sh si|no|estado" >&2; exit 2 ;;
esac
