# Änderungen

## 1.9.1

- Behoben: Eine Änderung unter „Fixture-Typen“ stand nur in der Liste des Abgleichs. Im Patch und bei den Lampen kam sie erst an, wenn man danach noch einmal „Patch übernehmen“ wählte. Jetzt geht sie sofort in den Patch aller Geräte, denen ein Fixture dieses Typs zugeordnet ist. Unter dem Typ steht, wie viele Geräte das waren.
- Behoben: Ein von Hand eingetragener Kanal hinter dem Ende des Universums ergab eine Adresse im nächsten Universum. Er gilt jetzt als nicht passend.

## 1.9.0

- WLED: Je Gerät lässt sich ein Preset wählen, das der Strip nach dem Freigeben zeigt. Abgerufen wird es, sobald das sACN ausbleibt oder die Ausgabe ausgeschaltet wird, und nur bei Strips, die vorher Daten bekommen haben.
- Szene aus Home Assistant nach dem Freigeben: gilt für Hue-Lampen, WLED-Strips und Bluetooth-Lampen. So bekommen auch Bluetooth-Lampen ihr Licht für danach, wenn sie in Home Assistant eingerichtet sind. Die Szene wählst du unter „Wenn kein sACN anliegt“; sie gehört zum Projekt.
- Die App braucht dafür Zugriff auf Home Assistant. Home Assistant zeigt die neue Berechtigung beim Update an.
- Auf dem Pi: Adresse und Token von Home Assistant stehen in `/etc/sacn2hue.env`. Dafür `sudo ./install.sh` noch einmal ausführen.

## 1.8.0

- Patch-Import: Unter „Fixture-Typen“ lässt sich je Typ und Modus von Hand festlegen, auf welchem Kanal Dimmer, RGB und Shutter liegen. Das hilft bei Dateien, deren Fixture-Typen nur einen Dimmer nennen, und bei RGB mit 16 Bit. Die Einträge gelten für alle Projekte und spätere Importe.
- Der Import nennt das Programm, aus dem die Datei stammt, und sagt es ausdrücklich, wenn kein Fixture eine Fixture-ID hat.
- Fehlen einem Fixture die Farbkanäle, steht der Grund jetzt daneben.

## 1.7.0

- Bluetooth-Lampen als dritte Ausgabe: LED-Controller und Birnen, die auch die Bibliothek led-ble kennt (Triones, LEDBLE, LEDBlue, QHM, Dream). In der Nähe suchen, hinzufügen und wie eine Hue-Lampe patchen, mit Dimmer, RGB und Shutter.
- Die App braucht dafür Zugriff auf den Bluetooth-Dienst des Rechners (D-Bus). Home Assistant zeigt die neue Berechtigung beim Update an.
- Auf dem Pi: `sudo ./install.sh` noch einmal ausführen, damit der Dienst Bluetooth benutzen darf.

## 1.6.0

- Szene nach dem Freigeben: Gibt sacn2hue die Hue-Lampen frei, weil das sACN ausbleibt oder die Ausgabe ausgeschaltet wird, löst es danach eine Szene der Bridge aus. Die Szene wählst du unter „Wenn kein sACN anliegt“; sie gehört zum Projekt.
- Neues Aussehen: schwarze Seite, weiße Schrift.

## 1.5.0

- Patch aus grandMA3 übernehmen: MVR-Datei aus dem Patch-Export laden, jedem Gerät seine Fixture-ID geben, Adressen mit einem Knopf in den Patch übertragen.
- Wo Dimmer, RGB und Shutter liegen, liest sacn2hue aus den Fixture-Typen in der Datei. LED-Leisten mit Subfixtures passen auf WLED-Gruppen (21.1, 21.2, ...).
- Die Fixture-IDs und der geladene Export gehören zum Projekt. Nach einem Umpatchen am Pult genügt es, die neue Datei zu laden und zu übernehmen.

## 1.4.0

- WLED als zweite Ausgabe: WLED-Geräte hinzufügen, den Strip in Gruppen teilen (ein Stück, gleich große Gruppen oder die Segmente aus WLED) und jede Gruppe wie eine Hue-Lampe patchen, mit Dimmer, RGB und Shutter.
- WLED funktioniert auch ohne Hue Bridge.
- „Fortlaufend patchen“ und „Patch leeren“ lassen sich auf eine Liste beschränken, zum Beispiel nur auf einen Strip.

## 1.3.0

- Projekte: Jedes Projekt merkt sich Entertainment-Bereich, Patch und Strobe-Einstellungen. Projekte lassen sich anlegen, als Kopie anlegen, wechseln, umbenennen und löschen.
- Der bisherige Patch bleibt erhalten und steht nach dem Update als „Projekt 1“ bereit.
- Rückfragen vor dem Löschen stehen jetzt direkt auf dem Knopf statt in einem Browser-Dialog.

## 1.2.0

- Läuft als Home-Assistant-App: Oberfläche in der Seitenleiste, Anmeldung über Home Assistant.
- Das Repository lässt sich in Home Assistant als App-Repository einbinden. Das Programm liegt dafür jetzt im Unterordner `sacn2hue`; auf dem Pi heißt es nach dem Klonen `cd sacn2hue/sacn2hue`.
- Die Oberfläche funktioniert auch unter einem Unterpfad und fragt den Live-Stand selbst ab, wenn der Ereignisstrom ausbleibt.
- Die Einstellungsdatei heißt jetzt `sacn2hue.json`. Eine vorhandene `config.json` wird beim Start umbenannt.

## 1.1.0

- Strobe: dritter, einzeln patchbarer Shutter-Kanal je Lampe.
- Einstellbarer DMX-Bereich, in dem der Shutter reagiert, und einstellbare Blitzfrequenz.
- Fortlaufend patchen mit 5 Kanälen (Dimmer, R, G, B, Shutter).

## 1.0.0

- Erste Ausgabe: sACN-Empfang, Hue-Entertainment-Stream, Patch von Dimmer und RGB je Lampe.
