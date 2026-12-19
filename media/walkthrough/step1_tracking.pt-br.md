### ⏳ A Máquina do Tempo de Código (com tecnologia `cdiff`)

O Chronex grava silenciosamente micro-deltas ultracompactos do seu workspace usando os motores personalizados **`@fishan/cdiff`** e **`@fishan/myers-core-diff`** com reversão instantânea nativa.

* **Configuração Rápida Inicial**: Clique em **Iniciar Rastreamento** abaixo — na primeira execução, um assistente rápido permite escolher onde armazenar `.chronicles` e confirmar as regras de exclusão.
* **Zero Perda de Dados e Diff em 3 Modos**: Recupere funções excluídas ou inspecione a linha do tempo de qualquer arquivo com destaque colorido do Monaco Diff (clique no cabeçalho do Diff para alternar **50% → 100% → oculto**).
* **100% Local e Seguro**: Armazenado localmente sem telemetria — nunca toca no seu repositório `.git`.

![Histórico de Arquivos do Chronex e Diff em 3 Modos](../gifs/time_machine_diff.gif)

[Iniciar Rastreamento](command:chronex.chronicle.startTracking)