# sacn2hue

Steuert Philips-Hue-Lampen per sACN (E1.31) vom Lichtpult.

- Jede Lampe ist ein Gerät mit Dimmer, RGB und Shutter. Alle drei Adressen
  patchst du getrennt in der Oberfläche.
- Strobe über den Shutter-Kanal, mit einstellbarem DMX-Bereich.
- Ohne sACN gibt die App die Lampen wieder an Home Assistant und die Hue-App frei.

Die Lampen müssen in der Hue-App in einem Entertainment-Bereich liegen. Wie es
geht, steht im Reiter „Dokumentation“.
