### ⏳ La Time Machine del Codice (con tecnologia `cdiff`)

Chronex registra silenziosamente micro-delta ultracompatti della tua area di lavoro usando i motori personalizzati **`@fishan/cdiff`** e **`@fishan/myers-core-diff`** con rollback istantaneo nativo.

* **Configurazione iniziale rapida**: Fai clic su **Avvia tracciamento** qui sotto — al primo avvio, una breve procedura guidata ti permette di scegliere dove archiviare `.chronicles` e confermare le regole di esclusione.
* **Zero perdita di dati e Diff a 3 modalità**: Recupera funzioni eliminate o ispeziona la cronologia di qualsiasi file con l'evidenziazione a colori di Monaco Diff (fai clic sull'intestazione del Diff per alternare **50% → 100% → nascosto**).
* **100% locale e sicuro**: Archiviato localmente senza telemetria — non tocca mai il tuo repository `.git`.

![Cronologia file Chronex e Diff a 3 modalità](../gifs/time_machine_diff.gif)

[Avvia tracciamento](command:chronex.chronicle.startTracking)