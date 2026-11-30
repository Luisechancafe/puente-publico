#!/bin/zsh
# Instala el programa del Puente en este Mac. Idempotente: se puede repetir.
#   ./instalar.sh            instala o actualiza
#   ./instalar.sh --quitar   lo para y quita el hook (deja la config)
set -euo pipefail

AQUI=${0:A:h}
ETIQUETA=com.puente.mac
PLIST=~/Library/LaunchAgents/$ETIQUETA.plist
CONFIG=~/.config/puente
ESTADO=~/.local/state/puente
AJUSTES=~/.claude/settings.json
NODE=$(command -v node || true)
if [[ -z $NODE ]]; then
  echo "No encuentro Node.js en este Mac. Instálalo (por ejemplo con «brew install node», o desde nodejs.org) y vuelve a ejecutar este instalador." >&2
  exit 1
fi
# Las rutas van dentro de un fichero XML: con &, < o > se rompería. Mejor avisar que escribir un fichero roto.
for ruta in "$NODE" "$AQUI" "$HOME"; do
  if [[ $ruta == *[\&\<\>]* ]]; then
    echo "La ruta «$ruta» lleva un carácter que no puedo usar (&, < o >). Muévelo a una carpeta sin esos caracteres y repite." >&2
    exit 1
  fi
done
HOOK="\"$NODE\" \"$AQUI/bloqueo-hook.mjs\""  # entre comillas: la carpeta puede tener espacios

ajustar_hook() { # $1 = poner | quitar
  if [[ ! -f $AJUSTES ]]; then
    [[ $1 == quitar ]] && return 0
    mkdir -p "${AJUSTES:h}"
    echo '{}' > "$AJUSTES"
  fi
  # Copia de tus ajustes de Claude Code antes de tocarlos, solo la primera vez (así no se pisa el original al repetir).
  [[ -f $AJUSTES.antes-puente ]] || cp "$AJUSTES" "$AJUSTES.antes-puente"
  echo "Pongo (o quito) el hook del Puente en $AJUSTES. Tu copia de antes: $AJUSTES.antes-puente"
  "$NODE" "$AQUI/ajustar-hook.mjs" "$AJUSTES" "$1" "$HOOK"
}

if [[ ${1:-} == --quitar ]]; then
  launchctl bootout gui/$UID/$ETIQUETA 2>/dev/null || true
  rm -f "$PLIST"
  ajustar_hook quitar
  echo "Puente parado y hook quitado. La config sigue en $CONFIG."
  exit 0
fi

mkdir -p "$CONFIG" "$ESTADO" ~/Capturas-puente
chmod 700 "$CONFIG" "$ESTADO" ~/Capturas-puente
if [[ ! -f $CONFIG/config.json ]]; then
  cp "$AQUI/config.ejemplo.json" "$CONFIG/config.json"
  chmod 600 "$CONFIG/config.json"
  echo "Creada $CONFIG/config.json: rellena equipo, url, llave, clave_publica y proyectos (cada campo está explicado dentro) y vuelve a ejecutar."
fi
[[ -f $CONFIG/sesiones.json ]] || { echo '{}' > "$CONFIG/sesiones.json"; chmod 600 "$CONFIG/sesiones.json"; }

ajustar_hook poner

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$ETIQUETA</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$AQUI/puente.mjs</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StandardOutPath</key><string>$ESTADO/puente.log</string>
  <key>StandardErrorPath</key><string>$ESTADO/puente.log</string>
</dict></plist>
EOF

if ! "$NODE" "$AQUI/comprobar-config.mjs" "$CONFIG/config.json"; then
  echo "Hook puesto. Rellena $CONFIG/config.json y vuelve a ejecutar; el programa no arranca hasta entonces."
  exit 0
fi
launchctl bootout gui/$UID/$ETIQUETA 2>/dev/null || true
# bootout tarda un poco: se espera a que el servicio ya no esté (máximo 10 s) o bootstrap falla con error 5.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print gui/$UID/$ETIQUETA >/dev/null 2>&1 || break
  sleep 1
done
launchctl bootstrap gui/$UID "$PLIST"
echo "Puente en marcha. Registro: $ESTADO/puente.log"
