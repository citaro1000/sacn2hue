# Änderungen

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
