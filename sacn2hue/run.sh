#!/usr/bin/with-contenv bashio
# Startet sacn2hue als Home-Assistant-App.

if bashio::config.true 'direct_access'; then
  bashio::log.warning "Direkter Zugriff ist eingeschaltet: Die Oberfläche ist ohne Anmeldung auf Port ${PORT} erreichbar."
  export ALLOW_FROM=""
else
  # Nur der Ingress von Home Assistant darf die Oberfläche aufrufen.
  export ALLOW_FROM="172.30.32.2"
fi

cd /app || exit 1
exec node src/index.js
