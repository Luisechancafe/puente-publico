#!/bin/zsh
# Instala el vigilante (avisos al móvil por ntfy). NO toca al puente: no corta ninguna sesión. Se puede repetir.
set -euo pipefail
AQUI=${0:A:h}
E=com.puente.vigilante
PLIST=~/Library/LaunchAgents/$E.plist
NODE=$(command -v node || true)
if [[ -z $NODE ]]; then
  echo "No encuentro Node.js en este Mac. Instálalo (por ejemplo con «brew install node», o desde nodejs.org) y vuelve a ejecutar este instalador." >&2
  exit 1
fi
# Las rutas van dentro de un fichero XML: con &, < o > se rompería.
for ruta in "$NODE" "$AQUI" "$HOME"; do
  if [[ $ruta == *[\&\<\>]* ]]; then
    echo "La ruta «$ruta» lleva un carácter que no puedo usar (&, < o >). Muévelo a una carpeta sin esos caracteres y repite." >&2
    exit 1
  fi
done
mkdir -p ~/.local/state
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$E</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$AQUI/vigilante.mjs</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$HOME/.local/state/vigilante-puente.log</string>
  <key>StandardErrorPath</key><string>$HOME/.local/state/vigilante-puente.log</string>
</dict></plist>
PL
launchctl bootout gui/$UID/$E 2>/dev/null || true
# bootout tarda un poco: se espera a que el servicio ya no esté (máximo 10 s) o bootstrap falla con error 5.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  launchctl print gui/$UID/$E >/dev/null 2>&1 || break
  sleep 1
done
launchctl bootstrap gui/$UID "$PLIST"
echo "Vigilante en marcha (pon avisos_ntfy en config.json o la variable PUENTE_NTFY para recibir los avisos). Registro: ~/.local/state/vigilante-puente.log"
