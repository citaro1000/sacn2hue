# sacn2hue

Empfängt sACN (E1.31) und steuert damit Philips-Hue-Lampen. Jede Lampe ist ein
Gerät mit Dimmer, RGB und Shutter. Alle drei Adressen patchst du getrennt in
der Weboberfläche. Über den Shutter-Kanal können die Lampen stroben.

Gedacht für einen Raspberry Pi 3B oder 4B, läuft aber auf jedem Rechner mit
Node.js ab Version 18.

> **Stand der Erprobung:** Der komplette Weg (sACN-Empfang, Patch, Kopplung,
> verschlüsselter Stream) ist gegen eine simulierte Bridge getestet. An einer
> echten Hue Bridge lief das Programm noch nicht. Rechne beim ersten Aufbau mit
> Nacharbeit.

## Was du brauchst

- Raspberry Pi mit Raspberry Pi OS (Bookworm oder neuer), im selben Netz wie
  Lichtpult und Bridge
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

## Installation auf dem Pi

```bash
git clone https://github.com/citaro1000/sacn2hue.git
cd sacn2hue
sudo ./install.sh
```

Das Repository ist privat. Der Pi braucht zum Klonen deshalb eine Anmeldung bei
GitHub, am einfachsten mit `sudo apt install gh` und `gh auth login`. Ohne git
geht es auch: Ordner auf den Pi kopieren und dort `sudo ./install.sh` starten.

Das Skript installiert bei Bedarf Node.js und die DTLS-Bibliothek, legt das
Programm nach `/opt/sacn2hue` und richtet einen Dienst ein, der beim Booten
startet. Am Ende nennt es die Adresse der Weboberfläche, normalerweise
`http://<hostname>.local`.

Ist Port 80 schon belegt: `sudo PORT=8080 ./install.sh`.

## Einrichten

1. Weboberfläche öffnen.
2. Bridge suchen lassen oder ihre IP-Adresse eintragen, die runde Taste auf der
   Bridge drücken, „Koppeln“ wählen.
3. Entertainment-Bereich wählen.
4. Lampen patchen.

Gib der Bridge im Router eine feste IP-Adresse. Ändert sie sich, findet
sacn2hue die Bridge nicht mehr und du musst neu koppeln.

## Patchen

Jede Lampe hat drei Felder:

| Feld    | Kanäle | Inhalt                         |
|---------|--------|--------------------------------|
| Dimmer  | 1      | Helligkeit                     |
| RGB     | 3      | Rot, Grün, Blau                |
| Shutter | 1      | Strobe, siehe unten            |

Die Adressen sind unabhängig. Sie dürfen in verschiedenen Universen
liegen, und mehrere Lampen dürfen sich eine Adresse teilen, etwa ein gemeinsamer
Dimmer für eine ganze Gruppe.

- **Schreibweise:** `Universum.Kanal`, zum Beispiel `1.101`. Auch `1/101` und
  `1,101` gehen. Eine einzelne Zahl bis 512 meint Universum 1, darüber wird
  durchgezählt (`513` wird zu `2.001`).
- **Nur RGB gepatcht:** Die Lampe läuft mit voller Helligkeit, die Farbe
  bestimmt alles.
- **Nur Dimmer gepatcht:** Die Lampe leuchtet weiß und folgt dem Dimmer.
- **Shutter nicht gepatcht:** Die Lampe blitzt nie.
- **Nichts gepatcht:** sacn2hue steuert die Lampe nicht an.
- **Enter** übernimmt die Eingabe und springt zur nächsten Lampe.
- **Fortlaufend patchen** vergibt allen Lampen des Bereichs Adressen am Stück,
  wahlweise mit 4 Kanälen (Dimmer, R, G, B), 5 Kanälen (Dimmer, R, G, B,
  Shutter) oder 3 Kanälen (R, G, B).
- **Blinken** lässt eine Lampe kurz aufleuchten, damit du sie im Raum findest.

Die Ausgabe ist Dimmer mal Farbe, gerechnet mit 16 Bit je Farbe.

## Strobe

Der Shutter-Kanal löst den Strobe nur in einem DMX-Bereich aus, den du im
Abschnitt „Strobe“ der Weboberfläche festlegst. Voreingestellt ist 11 bis 255.
So passt der Kanal zu dem Geräteprofil, das du im Pult benutzt.

- **Wert im Bereich:** Die Lampe blitzt. Am unteren Ende des Bereichs mit der
  langsamsten, am oberen mit der schnellsten eingestellten Frequenz
  (voreingestellt 1 bis 10 Hz), dazwischen gleichmäßig ansteigend.
- **Wert außerhalb, darunter wie darüber:** Die Lampe bleibt offen und folgt
  nur Dimmer und Farbe.
- Der Bereich gilt für alle Lampen gemeinsam.
- Lampen, die am selben Shutter-Kanal hängen, blitzen im Gleichtakt.
- Ein Blitz ist die halbe Periode lang hell, in der Farbe und Helligkeit, die
  Dimmer und RGB gerade vorgeben.

Erlaubt sind 0,2 bis 12,5 Hz. Wie schnell Hue-Lampen noch sauber blitzen, ist
an echter Hardware nicht erprobt. Fang langsam an und stell die schnellste
Frequenz nach dem ein, was deine Lampen mitmachen.

## sACN

- Port 5568, Multicast und Unicast
- Abonniert werden die Universen, die im Patch vorkommen
- Senden mehrere Quellen auf ein Universum, gilt die höchste Priorität. Bei
  gleicher Priorität gewinnt je Kanal der höhere Wert (HTP).
- Vorschau-Daten und Prioritäten pro Kanal (Startcode 0xDD) werden ignoriert

Der Abschnitt „sACN-Eingang“ der Weboberfläche zeigt, von welchen Quellen auf
welchen Universen etwas ankommt. Das hilft, wenn das Pult auf einem anderen
Universum sendet als gepatcht.

## Wenn kein sACN anliegt

- **Lampen freigeben** (Voreinstellung): Der Stream beginnt mit dem ersten
  sACN-Paket. Bleibt das Signal aus, hält sacn2hue den letzten Stand noch die
  eingestellte Zeit und beendet dann den Stream. Danach gehören die Lampen
  wieder der Bridge und lassen sich mit der Hue-App schalten. Als Signalverlust
  gilt, wie bei sACN üblich, 2,5 Sekunden ohne Paket.
- **Letzten Wert halten:** Der Stream läuft dauerhaft.

Der Schalter „Ausgabe“ oben rechts beendet den Stream sofort.

## Ohne Bridge ausprobieren

Im Ordner `tools` liegen eine simulierte Bridge und ein sACN-Testsender. Die
simulierte Bridge braucht das Programm `openssl`.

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

## Betrieb

| Aufgabe                 | Befehl                                         |
|-------------------------|------------------------------------------------|
| Protokoll ansehen       | `journalctl -u sacn2hue -f`                    |
| Neu starten             | `sudo systemctl restart sacn2hue`              |
| Aktualisieren           | `git pull`, dann `sudo ./install.sh`           |
| Entfernen               | `sudo ./install.sh --remove`                   |
| Tests laufen lassen     | `npm test`                                     |

Kopplung und Patch liegen in `/var/lib/sacn2hue/config.json`. Die Datei enthält
den Schlüssel für die Bridge. Wer sie sichert und auf einen anderen Pi kopiert,
muss dort nicht neu koppeln.

Ein Wert lässt sich nur in dieser Datei ändern (danach Dienst neu starten):
`settings.fps` legt fest, wie oft pro Sekunde Werte an die Bridge gehen
(Voreinstellung 50, erlaubt 10 bis 60).

Die Weboberfläche hat kein Passwort. Betreib den Pi nur in einem Netz, dem du
vertraust.

## Aufbau

```
src/index.js        Start, verbindet die Teile
src/sacn.js         sACN-Empfänger
src/engine.js       Patch: DMX-Werte zu Lampenfarben, Start und Stopp des Streams
src/hue-api.js      Bridge suchen, koppeln, Bereiche lesen
src/hue-stream.js   Verschlüsselter Entertainment-Stream (DTLS)
src/web.js          Weboberfläche und ihre Schnittstelle
src/config.js       Einstellungen speichern
public/             Die Oberfläche selbst (HTML, CSS, JavaScript, Schrift)
tools/              Simulierte Bridge und Testsender
test/               Automatische Tests
```

Einzige fremde Bibliothek ist `node-dtls-client` (MIT-Lizenz) für die
Verschlüsselung zur Bridge. Die Schrift Barlow steht unter der SIL Open Font
License (`public/fonts/OFL.txt`).
