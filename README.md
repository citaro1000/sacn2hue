# sacn2hue

Empfängt sACN (E1.31) und steuert damit Philips-Hue-Lampen, WLED-Strips und
einfache Bluetooth-Lampen (Triones, LEDBLE, LEDBlue, QHM, Dream). Jede Lampe
und jede Gruppe eines Strips ist ein Gerät mit Dimmer, RGB und Shutter. Alle drei Adressen patchst du getrennt in der Weboberfläche oder
übernimmst sie aus dem Patch von grandMA3 (MVR-Export). Über den
Shutter-Kanal können die Geräte stroben. Gibt sacn2hue die Geräte wieder
frei, kann es eine Szene der Bridge, ein Preset je WLED-Strip und eine Szene
aus Home Assistant auslösen.

Läuft als App in Home Assistant (früher: Add-on) oder als Dienst auf einem
Raspberry Pi 3B oder 4B, außerdem auf jedem Rechner mit Node.js ab Version 18.

Die Bedienung beschreibt die [Anleitung](sacn2hue/DOCS.md).

> **Stand der Erprobung:** Der komplette Weg (sACN-Empfang, Patch, Kopplung,
> verschlüsselter Stream) ist gegen eine simulierte Bridge getestet. An einer
> echten Hue Bridge lief das Programm noch nicht, die WLED-Ausgabe nur an einem
> simulierten Gerät, der Import aus grandMA3 noch mit keiner Datei aus dem Pult,
> die Bluetooth-Ausgabe nur gegen einen nachgebauten Bluetooth-Dienst, die Szene
> aus Home Assistant nur gegen ein nachgebautes Home Assistant. Auch der Bau der App in
> Home Assistant ist noch nicht erprobt; der Betrieb hinter dem Ingress ist nur
> nachgestellt. Rechne beim ersten Aufbau mit Nacharbeit.

## Was du brauchst

- Home Assistant OS oder Supervised, oder einen Raspberry Pi mit Raspberry Pi OS
  (Bookworm oder neuer). Der Rechner muss im selben Netz hängen wie Lichtpult
  und Bridge.
- Hue Bridge (das eckige Modell; die Bridge Pro nutzt dieselbe Schnittstelle,
  ist hier aber ungeprüft)
- In der Hue-App einen **Entertainment-Bereich** mit den Lampen, die du steuern
  willst (Einstellungen › Entertainment-Bereiche)

Grenzen, die von Hue kommen:

- Ein Entertainment-Bereich fasst höchstens 20 Kanäle. Eine normale Lampe ist
  ein Kanal, ein Gradient-Strip belegt mehrere.
- Nur farbfähige Lampen lassen sich in einen Entertainment-Bereich aufnehmen.
- Je Bridge läuft immer nur ein Stream. Solange sacn2hue streamt, kann zum
  Beispiel Hue Sync nicht streamen.
- Hue-Lampen hängen an Zigbee und reagieren träger als DMX-Scheinwerfer. Fades
  und Farbwechsel sehen gut aus, schnelle Strobes und harte Chases nicht.

## Installation in Home Assistant

sacn2hue wird als App-Repository eingebunden. Home Assistant baut die App bei
der Installation auf dem eigenen Rechner; das braucht Internet und dauert ein
paar Minuten.

1. In Home Assistant: Einstellungen › Apps › App-Store (unten rechts).
2. Im Menü mit den drei Punkten „Repositories“ wählen und diese Adresse
   hinzufügen:

   ```
   https://github.com/citaro1000/sacn2hue
   ```

   Oder direkt über diesen Link:
   [Repository in Home Assistant hinzufügen](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fcitaro1000%2Fsacn2hue)
3. Im Store erscheint der Abschnitt „sacn2hue“. Die App öffnen und installieren.
4. „In der Seitenleiste anzeigen“ einschalten und die App starten.
5. In der Seitenleiste „sACN → Hue“ öffnen.

Solange das Repository auf GitHub privat ist, kann Home Assistant es nur mit
einem Zugriffstoken lesen. Dann gehört das Token in die Adresse, der Link oben
funktioniert in dem Fall nicht:

```
https://citaro1000:<TOKEN>@github.com/citaro1000/sacn2hue
```

Nimm dafür ein persönliches Zugriffstoken, das nur dieses Repository lesen darf.

Neue Versionen zeigt Home Assistant von selbst als Update an. Netzwerk, Zugriff
und Fehlersuche stehen in der [Anleitung](sacn2hue/DOCS.md).

## Installation auf dem Pi

```bash
git clone https://github.com/citaro1000/sacn2hue.git
cd sacn2hue/sacn2hue
sudo ./install.sh
```

Ist das Repository privat, braucht der Pi zum Klonen eine Anmeldung bei GitHub,
am einfachsten mit `sudo apt install gh` und `gh auth login`. Ohne git geht es
auch: den Unterordner `sacn2hue` auf den Pi kopieren und dort
`sudo ./install.sh` starten.

Das Skript installiert bei Bedarf Node.js und die DTLS-Bibliothek, legt das
Programm nach `/opt/sacn2hue` und richtet einen Dienst ein, der beim Booten
startet. Am Ende nennt es die Adresse der Weboberfläche, normalerweise
`http://<hostname>.local`.

Ist Port 80 schon belegt: `sudo PORT=8080 ./install.sh`.

## Ohne Bridge ausprobieren

Im Ordner `sacn2hue/tools` liegen eine simulierte Bridge, ein simuliertes
WLED-Gerät (`node tools/mock-wled.js`, Adresse für die Oberfläche
`127.0.0.1:8081`) und ein sACN-Testsender. `node tools/make-mvr.js` schreibt
eine MVR-Datei, mit der sich der Import aus grandMA3 ohne Pult ausprobieren
lässt. `tools/mock-bluez.js` stellt einen Bluetooth-Dienst mit ein paar Lampen
nach; wie man ihn startet, steht am Anfang der Datei. `tools/mock-ha.js` ist
ein nachgebautes Home Assistant mit drei Szenen, auch dort steht der Start am
Anfang der Datei. Das simulierte WLED-Gerät bringt ein paar Presets mit. Die simulierte Bridge braucht das Programm `openssl`. Die
Befehle laufen im Unterordner `sacn2hue`, einmalig vorher `npm install`.

```bash
node tools/mock-bridge.js          # Terminal 1: simulierte Bridge
node src/index.js                  # Terminal 2: sacn2hue, Oberfläche auf http://localhost:8080
node tools/sacn-send.js --host 127.0.0.1   # Terminal 3: Testmuster senden
```

In der Oberfläche als Bridge-Adresse `127.0.0.1:8443` eintragen und „Koppeln“
wählen. Die simulierte Bridge drückt ihre Taste nach drei Sekunden selbst. Sie
zeigt im Terminal, welche Farbwerte bei ihr ankommen.

Der Testsender taugt auch am echten Aufbau, wenn gerade kein Pult da ist:
`node tools/sacn-send.js --host <IP des Pi> --lamps 8 --mode chase`.

Mit `--shutter 200` schickt er fünf Kanäle je Lampe (Dimmer, R, G, B, Shutter)
und setzt den Shutter auf den angegebenen Wert. Die simulierte Bridge zeigt
dann, wie oft pro Sekunde eine Lampe blitzt.

## Betrieb auf dem Pi

| Aufgabe                 | Befehl                                         |
|-------------------------|------------------------------------------------|
| Protokoll ansehen       | `journalctl -u sacn2hue -f`                    |
| Neu starten             | `sudo systemctl restart sacn2hue`              |
| Aktualisieren           | `git pull`, dann `sudo ./install.sh`           |
| Entfernen               | `sudo ./install.sh --remove`                   |
| Tests laufen lassen     | `npm test`                                     |

Kopplung und Patch liegen in `/var/lib/sacn2hue/sacn2hue.json`. Die Datei enthält
den Schlüssel für die Bridge. Wer sie sichert und auf einen anderen Pi kopiert,
muss dort nicht neu koppeln.

Ein Wert lässt sich nur in dieser Datei ändern (danach Dienst neu starten):
`settings.fps` legt fest, wie oft pro Sekunde Werte an die Bridge gehen
(Voreinstellung 50, erlaubt 10 bis 60).

Auf dem Pi hat die Weboberfläche kein Passwort. Betreib ihn nur in einem Netz,
dem du vertraust.

## Aufbau

```
repository.yaml     Macht das Repository für Home Assistant zum App-Repository
sacn2hue/           Die App. Alles Folgende liegt in diesem Ordner.

src/index.js        Start, verbindet die Teile
src/sacn.js         sACN-Empfänger
src/engine.js       Patch: DMX-Werte zu Lampenfarben, Start und Stopp des Streams
src/hue-api.js      Bridge suchen, koppeln, Bereiche lesen
src/hue-stream.js   Verschlüsselter Entertainment-Stream (DTLS)
src/wled.js         WLED-Geräte lesen, in Gruppen teilen, per UDP ansteuern, Presets abrufen
src/mdns.js         Gerätesuche im Netz
src/ble.js          Bluetooth-Lampen: Verbindungen halten, Farben senden
src/ha.js           Home Assistant: Szenen lesen und auslösen
src/ledble.js       Protokoll der Bluetooth-Lampen (wie in led-ble)
src/bluez.js        Zugriff auf den Bluetooth-Dienst BlueZ
src/dbus.js         Kleiner D-Bus-Client ohne fremde Pakete
src/mvr-import.js   Patch aus grandMA3: Abgleich über die Fixture-ID
public/mvr.js       MVR- und GDTF-Dateien lesen (läuft im Browser)
src/web.js          Weboberfläche und ihre Schnittstelle
src/config.js       Einstellungen speichern
public/             Die Oberfläche selbst (HTML, CSS, JavaScript, Schrift)
tools/              Simulierte Bridge, simuliertes WLED-Gerät, Testsender, Beispiel-MVR
test/               Automatische Tests

config.yaml         Beschreibung der App für Home Assistant
Dockerfile, run.sh  Bau und Start der App in Home Assistant
translations/       Texte für die Option der App
DOCS.md             Anleitung, in Home Assistant unter „Dokumentation“
install.sh          Einrichtung als Dienst auf dem Pi
```

## Lizenz

sacn2hue steht unter der MIT-Lizenz mit der Zusatzbedingung „Commons Clause“.
Der Text steht in [LICENSE](LICENSE), und nur er ist maßgeblich. Kurz gesagt:
Du darfst sacn2hue nutzen, ändern und weitergeben. Nicht erlaubt ist, es zu
verkaufen, also Dritten gegen Entgelt ein Produkt oder eine Dienstleistung
anzubieten, deren Wert ganz oder im Wesentlichen aus sacn2hue stammt. Eine
Open-Source-Lizenz im strengen Sinn ist das damit nicht.

Fremde Bestandteile behalten ihre eigene Lizenz: die Bibliothek
`node-dtls-client` für die Verschlüsselung zur Bridge (MIT-Lizenz) und die
Schrift Barlow (SIL Open Font License, `public/fonts/OFL.txt`).
