### ⏳ Die Code-Zeitmaschine (auf Basis von `cdiff`)

Chronex zeichnet im Hintergrund ultrakompakte Mikro-Deltas Ihres Arbeitsbereichs mit den eigenen Engines **`@fishan/cdiff`** und **`@fishan/myers-core-diff`** auf – inklusive nativem Sofort-Rollback.

* **Schnelle Ersteinrichtung**: Klicken Sie unten auf **Verfolgung starten** – beim allerersten Start führt Sie ein kurzer Einrichtungsassistent durch die Wahl des Speicherorts für `.chronicles` und die Bestätigung der Ausschlussregeln.
* **Kein Datenverlust & 3-Modi-Diff**: Stellen Sie gelöschte Funktionen wieder her oder untersuchen Sie den Zeitverlauf jeder Datei mit farbiger Monaco-Diff-Hervorhebung (klicken Sie auf die Diff-Kopfzeile, um zwischen **50% → 100% → ausgeblendet** zu wechseln).
* **100 % lokal & sicher**: Lokal gespeichert, ohne Telemetrie – Ihr `.git`-Repository wird niemals angerührt.

![Chronex Dateiverlauf & 3-Modi-Diff](../gifs/time_machine_diff.gif)

[Verfolgung starten](command:chronex.chronicle.startTracking)
