# sacn2hue als Home-Assistant-App (früher: Add-on).
# Gebaut wird auf dem Home-Assistant-Rechner selbst.
FROM ghcr.io/home-assistant/base:latest

WORKDIR /app

# Versionsstempel. Er ändert sich mit jeder Ausgabe, damit der Bau alle
# folgenden Schritte neu ausführt und keine ältere Programmkopie wiederverwendet.
RUN echo "1.9.1" > /app/VERSION

# Node.js und die eine Bibliothek, die sacn2hue braucht (DTLS zur Bridge).
# npm wird nur für die Installation gebraucht und danach wieder entfernt.
COPY package.json package-lock.json ./
RUN apk add --no-cache nodejs \
    && apk add --no-cache --virtual .install npm \
    && npm ci --omit=dev --omit=optional --no-audit --no-fund \
    && apk del .install \
    && rm -rf /root/.npm

COPY src ./src
COPY public ./public
COPY LICENSE ./LICENSE
COPY run.sh /run.sh
RUN chmod a+x /run.sh

# /data ist der Ordner, den Home Assistant dauerhaft aufbewahrt und mitsichert.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=5569

CMD [ "/run.sh" ]
