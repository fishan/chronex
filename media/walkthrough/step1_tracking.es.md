### ⏳ La máquina del tiempo del código (impulsada por `cdiff`)

Chronex registra silenciosamente micro-deltas ultracompactos de tu espacio de trabajo mediante los motores propios **`@fishan/cdiff`** y **`@fishan/myers-core-diff`**, con reversión instantánea nativa.

* **Configuración inicial rápida**: Haz clic en **Iniciar seguimiento** abajo; en la primera ejecución, un breve asistente de inicialización te permite elegir dónde guardar `.chronicles` y confirmar las reglas de exclusión.
* **Cero pérdida de datos y Diff de 3 modos**: Recupera funciones eliminadas o inspecciona la línea temporal de cualquier archivo con resaltado en color de Monaco Diff (haz clic en el encabezado del Diff para alternar entre **50% → 100% → oculto**).
* **100 % local y seguro**: Almacenado localmente y sin telemetría; nunca toca tu repositorio `.git`.

![Historial de archivos y Diff de 3 modos de Chronex](../gifs/time_machine_diff.gif)

[Iniciar seguimiento](command:chronex.chronicle.startTracking)
