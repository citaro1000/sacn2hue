# sacn2hue

Steuert Philips-Hue-Lampen und WLED-Strips per sACN (E1.31) vom Lichtpult.
Jede Lampe und jede Gruppe eines Strips ist ein Gerät mit Dimmer, RGB und
Shutter. Alle drei Adressen patchst du getrennt.

## Einrichten

1. Weboberfläche öffnen.
2. Bridge suchen lassen oder ihre IP-Adresse eintragen, die runde Taste auf der
   Bridge drücken, „Koppeln“ wählen.
3. Entertainment-Bereich wählen.
4. Lampen patchen.

Gib der Bridge im Router eine feste IP-Adresse. Ändert sie sich, findet
sacn2hue die Bridge nicht mehr und du musst neu koppeln.

## Projekte

Ein Projekt merkt sich den Entertainment-Bereich, den Patch, die Fixture-IDs
aus grandMA3, die Strobe-Einstellungen und die Szene nach dem Freigeben. So hältst du zum Beispiel verschiedene Shows oder Räume
auseinander.

- **Wechseln:** Projekt in der Auswahl wählen. Der neue Patch gilt sofort, auch
  bei laufendem Stream.
- **Neu:** legt ein Projekt mit leerem Patch an. Mit dem Haken „Patch
  übernehmen“ wird es eine Kopie des aktuellen Projekts, etwa als
  Ausgangspunkt für eine Variante.
- **Umbenennen** und **Löschen** gelten für das gewählte Projekt. Das letzte
  Projekt lässt sich nicht löschen.

Gespeichert wird von selbst: Jede Änderung landet sofort im gewählten Projekt.
Willst du etwas ausprobieren, ohne den Stand zu verlieren, leg vorher eine
Kopie an.

Kopplung der Bridge, der Schalter „Ausgabe“, die WLED-Geräte und die Wahl
zwischen „Lampen freigeben“ und „Letzten Wert halten“ gelten für alle Projekte
gemeinsam.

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
- **Fortlaufend patchen** vergibt Adressen am Stück, für alles oder über
  „Gilt für“ nur für die Hue-Lampen oder einen einzelnen Strip,
  wahlweise mit 4 Kanälen (Dimmer, R, G, B), 5 Kanälen (Dimmer, R, G, B,
  Shutter) oder 3 Kanälen (R, G, B).
- **Blinken** lässt eine Lampe kurz aufleuchten, damit du sie im Raum findest.
- Kommt dein Patch aus grandMA3, siehe „Patch aus grandMA3“ weiter unten.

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

## Patch aus grandMA3

Statt jede Adresse von Hand einzutragen, kannst du den Patch aus grandMA3
übernehmen.

**In grandMA3:** Patch öffnen, unten „Export“ wählen, als Dateityp MVR. Du
kannst den ganzen Patch exportieren oder nur die ausgewählten Fixtures. Bei
aktuellen Versionen liegt die Datei danach auf dem gewählten Laufwerk im Ordner
`gma3_library/mvr`.

**In sacn2hue**, Abschnitt „Patch aus grandMA3“:

1. „MVR-Datei laden“. Gelesen wird die Datei im Browser; gespeichert werden
   nur die Fixtures mit ihren Adressen.
2. Gib jedem Gerät die Fixture-ID, die es in grandMA3 hat. Rechts daneben
   steht sofort, welches Fixture dazu im Export steht und welche Adressen es
   mitbringt. „IDs fortlaufend vergeben“ füllt eine ganze Liste, „Fixtures im
   Export“ zeigt alle Fixtures der Datei zum Nachschlagen.
3. „Patch übernehmen“ schreibt die Adressen aller zugeordneten Geräte in den
   Patch. Geräte ohne Fixture-ID bleiben, wie sie sind.

Die Fixture-IDs bleiben im Projekt gespeichert. Hast du am Pult umgepatcht,
lädst du nur die neue Datei und übernimmst.

**LED-Leisten und WLED:** Ein Fixture mit mehreren farbigen Teilen hat
Subfixtures. Gib den WLED-Gruppen dann `21.1`, `21.2` und so weiter. Dimmer
und Shutter des Fixtures gelten für alle seine Subfixtures. Prüf beim ersten
Mal mit „Blinken“, ob die Reihenfolge stimmt.

**Was aus dem Fixture-Typ gelesen wird:**

- Dimmer: das Attribut `Dimmer`.
- RGB: `ColorAdd_R`, `ColorAdd_G`, `ColorAdd_B` (oder `ColorRGB_Red`,
  `ColorRGB_Green`, `ColorRGB_Blue`) auf drei Kanälen hintereinander.
- Shutter: `Shutter1`.

**Grenzen:**

- Liegt RGB anders, etwa mit 16 Bit oder in anderer Reihenfolge, übernimmt
  sacn2hue nur den Dimmer und sagt das dazu. Unter „Fixture-Typen“ kannst du
  die Kanäle dann von Hand festlegen.
- Weiß, Amber und alle übrigen Kanäle bleiben unbeachtet.
- Zugeordnet wird über die Fixture-ID (FID), nicht über die Channel-ID.
- Bei Multipatch zählt das Hauptgerät.
- In welchem DMX-Bereich der Shutter blitzt, liest sacn2hue nicht aus dem
  Typ. Das stellst du unter „Strobe“ ein.
- Der zweite Dateityp im Export-Fenster, das XML von grandMA3, lässt sich
  nicht laden.

**Fixture-Typen von Hand:** Nicht jede Datei nennt die Kanäle ihrer
Fixture-Typen. Manche Programme, zum Beispiel Depence, schreiben in jeden Typ
nur einen Dimmer auf Kanal 1; dann kommt beim Import auch nur der Dimmer an.
Unter „Fixture-Typen“ stehen alle Typen der Datei mit ihrem Modus. Dort trägst
du ein, auf welchem Kanal des Geräts Dimmer, RGB und Shutter liegen: 1 ist der
erste Kanal ab der Startadresse, bei RGB der Kanal für Rot. Die Angabe gilt
für alle Fixtures dieses Typs, in allen Projekten und bei späteren Importen.
„Zurück zur Datei“ nimmt sie wieder weg.

Jede Änderung an einem Typ geht sofort in den Patch aller Geräte des
geöffneten Projekts, denen ein Fixture dieses Typs zugeordnet ist; „Patch
übernehmen“ brauchst du dafür nicht. Das gilt auch für Geräte, deren Patch du
inzwischen von Hand geändert hast. Unter dem Typ steht, wie viele Geräte
betroffen waren. Steht dort, dass noch kein Gerät zugeordnet ist, fehlt bei
den Geräten die Fixture-ID. Ein Kanal, der hinter dem Ende des Universums
läge, passt nicht und fehlt dann im Patch.

**Dateien ohne Fixture-IDs:** Schreibt ein Programm bei allen Fixtures die
Fixture-ID 0, lässt sich mit der Datei nichts zuordnen; sacn2hue sagt das nach
dem Laden. Nimm dann den Export aus grandMA3 selbst, dort stehen die IDs drin.

Geprüft ist der Import mit selbst erzeugten MVR-Dateien nach der
MVR-Spezifikation und mit Dateien aus Vectorworks, Capture und Depence, noch
nicht mit einer Datei aus grandMA3 selbst.

## WLED

WLED-Strips sind eine zweite Ausgabe neben den Hue-Lampen. Sie funktionieren
auch ganz ohne Hue Bridge.

**Gerät hinzufügen:** im Abschnitt „WLED“ die IP-Adresse eintragen oder im
Netzwerk suchen lassen. sacn2hue liest Name, LED-Anzahl und Segmente vom Gerät.

**Aufteilung in Gruppen:** Jede Gruppe erscheint im Patch als eigene Zeile mit
Dimmer, RGB und Shutter und leuchtet einheitlich in ihrer Farbe.

- **Ein Stück:** der ganze Strip als ein Gerät.
- **Gleich große Gruppen:** je so viele LEDs, wie du angibst. Die letzte Gruppe
  ist kürzer, wenn es nicht aufgeht. Höchstens 100 Gruppen je Gerät.
- **Segmente aus WLED:** die Segmente, die du in WLED angelegt hast.

Mehrere Gruppen oder Strips laufen gemeinsam, wenn du ihnen dieselben Adressen
gibst.

**Verhalten:**

- Solange sACN anliegt, schickt sacn2hue die Farben an den Strip. Gruppen ohne
  Adresse bleiben dabei dunkel.
- Bleibt sACN aus, hört sacn2hue nach der eingestellten Wartezeit auf zu
  senden. Etwa zwei Sekunden später zeigt WLED wieder seinen eigenen Zustand.
  Mit „Letzten Wert halten“ sendet sacn2hue dauerhaft.
- „Blinken“ funktioniert auch ohne sACN.

**Preset nach dem Freigeben:** Bei jedem Gerät wählst du unter „Nach dem
Freigeben“ ein Preset aus WLED, zum Beispiel ein ruhiges Grundlicht oder „Aus“.
sacn2hue ruft es ab, wenn das sACN ausbleibt und die Wartezeit abgelaufen ist
oder wenn du die Ausgabe ausschaltest.

- Das Preset kommt etwa zweieinhalb Sekunden nach dem letzten Paket. So lange
  hält WLED die Daten vom Pult noch fest; erst danach führt es den Strip wieder
  selbst. Für diesen Augenblick kann der Zustand zu sehen sein, den WLED vor
  der Show hatte.
- Abgerufen wird nur bei Strips, die vorher Daten vom Pult bekommen haben.
  Kommt das sACN in der Wartezeit zurück, entfällt das Preset.
- Nicht abgerufen wird, wenn die App beendet oder neu gestartet wird.
- Die Presets legst du in WLED an. „Presets neu einlesen“ holt die Liste vom
  Gerät, „Jetzt abrufen“ probiert das gewählte Preset aus.
- Die Wahl gehört zum Gerät und gilt in allen Projekten. Playlists aus WLED
  stehen mit in der Liste, denn WLED führt sie als Presets.

**Was in WLED stimmen muss:**

- Der Empfang von Echtzeit-Daten per UDP muss eingeschaltet sein. Das ist die
  Voreinstellung von WLED (Sync-Einstellungen, „Receive UDP realtime“).
- WLED rechnet seine eigene Helligkeit mit ein. Stell sie in WLED auf voll,
  sonst erreicht der Dimmer nicht die ganze Helligkeit.
- Gib dem Gerät im Router eine feste IP-Adresse.

Ob ein Gerät erreichbar ist, zeigt der Punkt vor seinem Namen. An echter
WLED-Hardware ist diese Ausgabe noch nicht erprobt, nur an einem simulierten
Gerät.

## Bluetooth-Lampen

sacn2hue steuert einfache Bluetooth-LED-Controller und -Birnen direkt an. Es
sind die Geräte, die auch die Bibliothek led-ble kennt, auf der die
Home-Assistant-Integration „LED BLE“ aufbaut. Im Funk melden sie sich als
`Triones:`, `LEDBLE-`, `LEDBlue-`, `QHM-` oder `Dream~`. Andere
Bluetooth-Lampen, etwa ELK-BLEDOM oder Govee, sprechen ein anderes Protokoll
und gehen nicht.

**Voraussetzung:** Der Rechner, auf dem sacn2hue läuft, braucht einen
Bluetooth-Adapter in Funkreichweite der Lampen. Über ESPHome-Bluetooth-Proxys
kann sacn2hue nicht senden. Als Home-Assistant-App braucht sacn2hue Zugriff
auf den Bluetooth-Dienst des Rechners; Home Assistant zeigt diese Berechtigung
beim Update auf Version 1.7.0 an.

**Einrichten:** Im Abschnitt „Bluetooth-Lampen“ auf „In der Nähe suchen“
tippen. Nach etwa sechs Sekunden stehen die gefundenen Lampen da; ein Tipp
fügt eine hinzu. Kennst du die Adresse, kannst du sie auch eintragen. Den
Namen änderst du direkt in der Liste. Danach patchst du die Lampe oben wie
eine Hue-Lampe.

**Verhalten:**

- Verbunden wird, sobald sACN anliegt und die Lampe gepatcht ist. Der Aufbau
  dauert ein paar Sekunden.
- Die Lampe zeigt eine Farbe für den ganzen Streifen: Dimmer mal RGB.
- Bluetooth überträgt etwa 20 Werte pro Sekunde. Fades sehen damit gut aus;
  ein Strobe wird oberhalb von etwa 5 Hz ungleichmäßig.
- Gibt sacn2hue die Lampen frei, weil das sACN ausbleibt oder die Ausgabe aus
  ist, trennt es die Verbindung. Die Lampe behält ihre letzte Farbe.
- Reißt die Verbindung ab, baut sacn2hue sie von selbst wieder auf.
- „Blinken“ verbindet eine freie Lampe kurz und gibt sie danach wieder frei.
- Mehr als 8 Lampen gehen nicht; ein Adapter hält nur wenige Verbindungen
  gleichzeitig.

**Zu beachten:**

- Eine Lampe nimmt nur eine Verbindung an. Solange sacn2hue verbunden ist,
  erreicht die App des Herstellers sie nicht. Umgekehrt findet sacn2hue eine
  Lampe nicht, mit der gerade ein Handy verbunden ist.
- Ist dieselbe Lampe in Home Assistant über „LED BLE“ eingerichtet, teilen
  sich beide die Verbindung. Das kann gut gehen, führt aber zu Abbrüchen, wenn
  Home Assistant die Verbindung von sich aus trennt. Am ruhigsten läuft es,
  wenn du die Lampe dort deaktivierst. Soll die Lampe nach der Show eine Szene
  aus Home Assistant bekommen, muss sie dort aber aktiv bleiben (siehe „Szene
  aus Home Assistant nach dem Freigeben“).
- Der Weißkanal der Lampe bleibt ungenutzt.

Geprüft ist diese Ausgabe gegen einen nachgebauten Bluetooth-Dienst, noch
nicht an einer echten Lampe.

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

### Szene nach dem Freigeben

Gibt sacn2hue die Hue-Lampen frei, kann es danach eine Szene der Bridge
auslösen, zum Beispiel das Saallicht. Du wählst sie unter „Wenn kein sACN
anliegt“. Die Szenen stehen dort unter ihrem Raum oder ihrer Zone; „Szenen neu
einlesen“ holt den aktuellen Stand von der Bridge.

Ausgelöst wird die Szene,

- wenn das sACN ausbleibt und die Wartezeit abgelaufen ist,
- wenn du die Ausgabe ausschaltest,

jeweils etwa eine Sekunde nach dem Ende des Streams und nur, wenn der Stream
die Lampen vorher wirklich hatte. Kommt das sACN in dieser Sekunde zurück,
entfällt die Szene.

Nicht ausgelöst wird sie, wenn die App beendet oder neu gestartet wird, wenn
du Bereich oder Projekt wechselst, die Bridge trennst oder der Patch leer ist.
So geht kein Licht an, nur weil Home Assistant die App aktualisiert.

- Eine Szene schaltet nur die Lampen ihres Raums oder ihrer Zone. Liegen die
  Lampen des Entertainment-Bereichs in mehreren Räumen, leg in der Hue-App
  eine Zone mit allen Lampen und dort eine Szene an.
- „Jetzt auslösen“ probiert die Szene aus. Das geht nur, solange kein Stream
  läuft.
- Die Szene gehört zum Projekt. Ein neues Projekt übernimmt sie vom aktuellen.
- Mit „Letzten Wert halten“ gibt sacn2hue die Lampen nur frei, wenn du die
  Ausgabe ausschaltest.
- WLED-Strips und Bluetooth-Lampen schaltet diese Szene nicht. Für Strips
  gibt es das Preset am Gerät (Abschnitt „WLED“), für alles zusammen die Szene
  aus Home Assistant.

### Szene aus Home Assistant nach dem Freigeben

Läuft sacn2hue als App in Home Assistant, kann es nach dem Freigeben auch eine
Szene aus Home Assistant auslösen. Das gilt für alle Ausgaben: Hue-Lampen,
WLED-Strips und Bluetooth-Lampen. Für Bluetooth-Lampen ist es der Weg, ihnen
nach der Show ein Licht zu geben.

Du wählst die Szene unter „Wenn kein sACN anliegt“. „Szenen neu einlesen“ holt
die Liste aus Home Assistant, „Jetzt auslösen“ probiert die Szene aus, solange
das Pult nichts steuert.

- Ausgelöst wird sie in denselben Fällen wie die Szene der Bridge, und nur,
  wenn vorher wirklich Daten an eine Lampe oder einen Strip gingen.
- Sie kommt als Letztes: etwa eine Sekunde, nachdem der Hue-Stream abgemeldet
  ist, und nach den Presets der WLED-Strips. Haben Strips Daten bekommen, sind
  das rund dreieinhalb Sekunden nach dem Freigeben.
- Eine Szene schaltet nur Geräte, die Home Assistant kennt. Ein WLED-Strip
  muss dort über „WLED“ eingerichtet sein, eine Bluetooth-Lampe über „LED BLE“.
- Bluetooth-Lampe und „LED BLE“ teilen sich die Verbindung. Nach einer Szene
  hält Home Assistant sie noch kurz und trennt sie dann. Beginnt in dieser Zeit
  die nächste Show, kann die Lampe einmal kurz aussetzen; sacn2hue verbindet
  sie von selbst wieder.
- Szene der Bridge, Preset und Szene aus Home Assistant lassen sich zusammen
  benutzen. Wähl für jedes Gerät am besten nur einen Weg.
- Die Szene gehört zum Projekt.

Auf dem Raspberry Pi kennt sacn2hue Home Assistant nicht von selbst. Leg dort
in Home Assistant in deinem Profil unter „Sicherheit“ ein langlebiges
Zugriffstoken an und trag Adresse und Token ein:

```bash
sudo sh -c 'printf "HA_URL=http://homeassistant.local:8123\nHA_TOKEN=DEIN_TOKEN\n" > /etc/sacn2hue.env'
sudo chmod 600 /etc/sacn2hue.env
sudo systemctl restart sacn2hue
```

Ohne diese Datei fehlt die Auswahl in der Oberfläche; alles andere läuft wie
gewohnt.

Geprüft ist das gegen ein nachgebautes Home Assistant und ein nachgebautes
WLED-Gerät, noch nicht an echten.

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
- **Eine Bluetooth-Lampe verbindet sich nicht:** Unter der Lampe steht der
  Grund. Meist ist sie aus, zu weit weg oder gerade mit einem Handy verbunden.
  Steht dort „Kein Zugang zum Bluetooth-Dienst“, starte die App einmal neu,
  damit die neue Berechtigung gilt, und prüfe, ob Home Assistant selbst einen
  Bluetooth-Adapter kennt (Einstellungen › Geräte & Dienste › Bluetooth).
- **Die Szenen aus Home Assistant fehlen:** „Szenen neu einlesen“ wählen; war
  Home Assistant beim Start der App noch nicht bereit, ist die Liste leer.
  Fehlt die ganze Auswahl, starte die App einmal neu, damit die neue
  Berechtigung gilt. Was beim Auslösen schiefging, steht unter der Auswahl.
- **Kein sACN:** Der Abschnitt „sACN-Eingang“ zeigt, was ankommt. Bleibt er
  leer, sendet das Pult auf einem anderen Universum, in ein anderes Netz oder
  die virtuelle Maschine hängt hinter NAT.
- **Alles andere:** Das Protokoll der App nennt den Zustand des Streams und
  Fehler der Bridge im Klartext.
