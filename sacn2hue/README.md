# sacn2hue

Steuert Philips-Hue-Lampen und WLED-Strips per sACN (E1.31) vom Lichtpult.

- Jede Lampe ist ein Gerät mit Dimmer, RGB und Shutter. Alle drei Adressen
  patchst du getrennt in der Oberfläche.
- WLED-Strips teilst du in Gruppen, jede Gruppe patchst du wie eine Lampe.
- Bluetooth-Lampen der Familien Triones, LEDBLE, LEDBlue, QHM und Dream
  steuert sacn2hue direkt über den Bluetooth-Adapter des Rechners.
- Projekte merken sich Bereich, Patch und Strobe-Einstellungen.
- Der Patch lässt sich aus grandMA3 übernehmen (MVR-Export), zugeordnet über
  die Fixture-ID.
- Nach dem Freigeben der Lampen kann eine Szene der Hue Bridge ausgelöst
  werden, dazu ein Preset je WLED-Strip und eine Szene aus Home Assistant,
  die auch Bluetooth-Lampen schaltet.
- Strobe über den Shutter-Kanal, mit einstellbarem DMX-Bereich.
- Ohne sACN gibt die App die Lampen wieder an Home Assistant und die Hue-App frei.

Hue-Lampen müssen in der Hue-App in einem Entertainment-Bereich liegen. Wie es
geht, steht im Reiter „Dokumentation“.

Lizenz: MIT mit der Zusatzbedingung „Commons Clause“, siehe `LICENSE`.
