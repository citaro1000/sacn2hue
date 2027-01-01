#!/usr/bin/env bash
# Richtet sacn2hue als Dienst ein (Raspberry Pi OS, Debian).
#
#   sudo ./install.sh               Weboberfläche auf Port 80
#   sudo PORT=8080 ./install.sh     Weboberfläche auf einem anderen Port
#   sudo ./install.sh --remove      Dienst und Programm entfernen
#
# Ein zweiter Aufruf aktualisiert das Programm. Kopplung und Patch bleiben erhalten.

set -euo pipefail

APP=/opt/sacn2hue
UNIT=/etc/systemd/system/sacn2hue.service
SRC="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-80}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Bitte mit sudo starten: sudo ./install.sh"
  exit 1
fi

if [ "${1:-}" = "--remove" ]; then
  systemctl disable --now sacn2hue 2>/dev/null || true
  rm -f "$UNIT"
  rm -rf "$APP"
  systemctl daemon-reload
  echo "Entfernt. Kopplung und Patch liegen noch in /var/lib/private/sacn2hue."
  echo "Wenn du auch die loswerden willst: sudo rm -rf /var/lib/private/sacn2hue"
  exit 0
fi

node_major() {
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

if [ "$(node_major)" -lt 18 ]; then
  echo "Installiere Node.js …"
  apt-get update -qq
  apt-get install -y -qq nodejs
fi
if [ "$(node_major)" -lt 18 ]; then
  echo "Node.js ist älter als Version 18. Aktualisiere Raspberry Pi OS auf Bookworm oder neuer."
  exit 1
fi

systemctl stop sacn2hue 2>/dev/null || true

if command -v ss >/dev/null && ss -ltnH "sport = :$PORT" | grep -q .; then
  echo "Port $PORT ist auf diesem Gerät schon belegt."
  echo "Nimm einen anderen, zum Beispiel: sudo PORT=8080 ./install.sh"
  exit 1
fi

if [ "$SRC" != "$APP" ]; then
  echo "Kopiere das Programm nach $APP …"
  mkdir -p "$APP"
  rm -rf "$APP/src" "$APP/public" "$APP/tools"
  cp -r "$SRC/src" "$SRC/public" "$SRC/tools" "$SRC/package.json" "$APP/"
  if [ -f "$SRC/LICENSE" ]; then cp "$SRC/LICENSE" "$APP/"; fi
  if [ -f "$SRC/package-lock.json" ]; then cp "$SRC/package-lock.json" "$APP/"; fi
  if [ -d "$SRC/node_modules/node-dtls-client" ]; then
    rm -rf "$APP/node_modules"
    cp -r "$SRC/node_modules" "$APP/"
  fi
fi

if [ ! -d "$APP/node_modules/node-dtls-client" ]; then
  echo "Lade die DTLS-Bibliothek …"
  command -v npm >/dev/null || apt-get install -y -qq npm
  (cd "$APP" && npm install --omit=dev --omit=optional --no-audit --no-fund)
fi

# Der Dienst läuft unter einem eigenen Benutzer und muss das Programm lesen können.
chmod -R a+rX "$APP"

# Bluetooth-Lampen: Mit dem Bluetooth-Dienst darf auf Raspberry Pi OS nur
# sprechen, wer zur Gruppe bluetooth gehört.
BLUETOOTH_LINE=""
if getent group bluetooth >/dev/null 2>&1; then
  BLUETOOTH_LINE="SupplementaryGroups=bluetooth"
fi

cat > "$UNIT" <<EOF
[Unit]
Description=sacn2hue: sACN auf Philips Hue
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$(command -v node) $APP/src/index.js
Environment=PORT=$PORT
Environment=DATA_DIR=/var/lib/sacn2hue
# Wer nach dem Freigeben eine Szene aus Home Assistant auslösen will, legt in
# dieser Datei HA_URL und HA_TOKEN ab. Fehlt sie, läuft alles andere wie gewohnt.
EnvironmentFile=-/etc/sacn2hue.env
# Eigener, rechteloser Benutzer; Einstellungen liegen in /var/lib/sacn2hue.
DynamicUser=yes
$BLUETOOTH_LINE
StateDirectory=sacn2hue
# Erlaubt Port 80 ohne Root-Rechte.
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now sacn2hue
sleep 2

if ! systemctl is-active --quiet sacn2hue; then
  echo "Der Dienst ist nicht gestartet. Das Protokoll zeigt, warum:"
  echo "  journalctl -u sacn2hue -n 30"
  exit 1
fi

SUFFIX=""
if [ "$PORT" != "80" ]; then SUFFIX=":$PORT"; fi
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "Fertig. Die Weboberfläche erreichst du unter:"
echo "  http://$(hostname).local$SUFFIX"
if [ -n "$IP" ]; then echo "  http://$IP$SUFFIX"; fi
