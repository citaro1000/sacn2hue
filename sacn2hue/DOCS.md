# sacn2hue

Steuert Philips-Hue-Lampen per sACN (E1.31) vom Lichtpult. Jede Lampe ist ein
Gerät mit Dimmer, RGB und Shutter. Alle drei Adressen patchst du getrennt.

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

## In Home Assistant

### Netzwerk

Die App benutzt das Netz des Rechners direkt, damit sACN per Multicast ankommt.
Lichtpult, Hue Bridge und der Home-Assistant-Rechner müssen im selben Netz
hängen.

Läuft Home Assistant als virtuelle Maschine, stell deren Netzwerkkarte auf
„Netzwerkbrücke“ (bridged). Hinter NAT kommt kein sACN an.

### Zugriff

Die Oberfläche öffnest du über die Seitenleiste von Home Assistant. Die
Anmeldung übernimmt Home Assistant, sichtbar ist der Eintrag für Administratoren.

Unter „Konfiguration“ gibt es eine Option:

- **Direkter Zugriff ohne Home Assistant:** öffnet die Oberfläche zusätzlich
  unter `http://<Adresse des Rechners>:5569`, ohne Anmeldung. Praktisch für
  einen Pult-Laptop ohne Home-Assistant-Konto. Nur in einem Netz einschalten,
  dem du vertraust.

### Aktualisieren

Home Assistant sieht regelmäßig im Repository nach und zeigt eine neue Version
als Update an. Sofort geht es im App-Store über das Menü mit den drei Punkten,
„Nach Updates suchen“. Beim Update baut Home Assistant die App neu.

Prüfen kannst du es so: Ganz unten in der Oberfläche steht die Versionsnummer,
im Protokoll der App steht sie in der ersten Zeile. Zeigt die Oberfläche nach
einem Update noch die alte Version, hat Home Assistant eine ältere Kopie
wiederverwendet. Dann die App deinstallieren (Daten behalten) und neu
installieren.

### Sicherung

Kopplung und Patch liegen im Datenordner der App und sind in den Backups von
Home Assistant enthalten. Die Datei enthält den Schlüssel für die Bridge.

### Wenn etwas nicht geht

- **Das Repository lässt sich nicht hinzufügen oder die App taucht im Store
  nicht auf:** Seite neu laden. Hilft das nicht, steht der Grund unter
  Einstellungen › System › Protokolle, Auswahl „Supervisor“. Ist das Repository
  auf GitHub privat, braucht die Adresse ein Zugriffstoken.
- **„Diese Oberfläche ist nur über Home Assistant erreichbar“:** Du hast die
  Adresse mit Port 5569 direkt aufgerufen. Öffne die Oberfläche über die
  Seitenleiste oder schalte den direkten Zugriff ein. Erscheint die Meldung
  auch in der Seitenleiste, nennt sie den Absender der Anfrage. Diese Adresse
  hilft bei der Fehlersuche.
- **Kein sACN:** Der Abschnitt „sACN-Eingang“ zeigt, was ankommt. Bleibt er
  leer, sendet das Pult auf einem anderen Universum, in ein anderes Netz oder
  die virtuelle Maschine hängt hinter NAT.
- **Alles andere:** Das Protokoll der App nennt den Zustand des Streams und
  Fehler der Bridge im Klartext.
