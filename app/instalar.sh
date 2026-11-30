#!/bin/zsh
# Instala la app de Puente como servicio del Mac (launchd). Idempotente: se puede repetir.
#   PUENTE_URL=https://DIRECCION-DE-TU-PUENTE PUENTE_APP_ORIGENES=https://nombre-de-tu-mac.tu-red:8443 zsh instalar.sh
#   zsh instalar.sh --quitar     para los dos servicios y borra sus plists (no toca ~/.puente-app)
# Sin PUENTE_URL instala la app pero NO el exportador de la cola, y lo dice.
set -eu
AQUI=${0:A:h}
DIR=${PUENTE_APP_DIR:-$HOME/.puente-app}
AGENTES=$HOME/Library/LaunchAgents
UID_=$(id -u)
SERVICIOS=(com.puente.app com.puente.app-cola)

if [[ ${1:-} == --quitar ]]; then
  for s in $SERVICIOS; do
    launchctl bootout gui/$UID_/$s 2>/dev/null || true
    rm -f $AGENTES/$s.plist
    echo "Parado y quitado: $s"
  done
  echo "Tus datos siguen en $DIR (llaves, avisos, decisiones). Bórralo a mano si ya no lo quieres."
  exit 0
fi
[[ $# -eq 0 ]] || { echo "Uso: zsh instalar.sh [--quitar]"; exit 2; }

NODE=$(command -v node || true)
[[ -n $NODE ]] || { echo "No encuentro node. Instálalo (versión 22 o más) y vuelve a probar."; exit 1; }
(( $(node --version | sed 's/^v//; s/\..*//') >= 22 )) || { echo "Hace falta node 22 o más; tienes $(node --version)."; exit 1; }

URL=${PUENTE_URL:-}
ORIGENES=${PUENTE_APP_ORIGENES:-}
# Los valores van dentro de un sed y de un XML: nada de caracteres que los rompan.
for v in "$NODE" "$AQUI" "$DIR" "$URL" "$ORIGENES"; do
  [[ $v != *[\|\&\<\>\"\\]* ]] || { echo "Hay un carácter no permitido en: $v"; exit 1; }
done

# Misma regla que lib/puente.mjs (urlValida): https://host[:puerto] sin ruta, y nada de textos de relleno del ejemplo.
RE_URL='^https://[A-Za-z0-9_.-]+(:[0-9]+)?$'
RE_ORIGEN='^https?://[A-Za-z0-9_.-]+(:[0-9]+)?$'
while [[ $URL == */ ]]; do URL=${URL%/}; done
if [[ -n $URL ]]; then
  MINUS=${(L)URL}
  if [[ $MINUS == *tu-subdominio* || $MINUS == *direccion-de* || $MINUS == https://tu-* || ! $URL =~ $RE_URL ]]; then
    echo "PUENTE_URL no vale: «$URL». Tiene que ser la dirección de tu Puente, como https://puente.TU-SUBDOMINIO.workers.dev (sin nada detrás, ni /mcp), y no el texto de ejemplo."
    echo "No he instalado nada."
    exit 1
  fi
fi
# Direcciones desde las que se abre la app: http(s)://nombre[:puerto], sin ruta, separadas por comas.
if [[ -z $ORIGENES ]]; then
  echo "Aviso: PUENTE_APP_ORIGENES está vacía. La app solo se podrá abrir en este Mac (http://localhost:8790), no desde el iPhone."
else
  for o in ${(s:,:)ORIGENES}; do
    o=${o// /}
    [[ $o =~ $RE_ORIGEN ]] || { echo "PUENTE_APP_ORIGENES no vale: «$o». Tiene que ser como https://nombre-de-tu-mac.tu-red:8443 (con https:// y sin nada detrás). No he instalado nada."; exit 1; }
  done
fi

mkdir -p $DIR/registro $AGENTES
chmod 700 $DIR

pone() {  # pone <nombre del servicio>: rellena su plantilla, la deja en LaunchAgents y la carga
  local s=$1 destino=$AGENTES/$1.plist
  sed -e "s|__NODE__|$NODE|g" -e "s|__APP__|$AQUI|g" -e "s|__DIR__|$DIR|g" -e "s|__ORIGENES__|$ORIGENES|g" -e "s|__PUENTE_URL__|$URL|g" \
    $AQUI/plantillas/$s.plist > $destino
  chmod 600 $destino
  launchctl bootout gui/$UID_/$s 2>/dev/null || true
  launchctl bootstrap gui/$UID_ $destino
  echo "En marcha: $s"
}

pone com.puente.app
if [[ -n $URL ]]; then
  pone com.puente.app-cola
else
  launchctl bootout gui/$UID_/com.puente.app-cola 2>/dev/null || true
  rm -f $AGENTES/com.puente.app-cola.plist
  echo "NO he puesto el exportador de la cola: falta la dirección de tu Puente (PUENTE_URL)."
  echo "Sin ella la app solo enseña datos de ejemplo. Repite el comando con PUENTE_URL=https://... para ponerlo."
fi
echo "La app escucha solo en 127.0.0.1:8790. Para abrirla desde tus aparatos: tailscale serve --https=8443 http://127.0.0.1:8790"
echo "El primer código para activar Face ID saldrá en $DIR/app/codigo-emparejar.txt cuando pulses «Activar Face ID»."
