### ⏳ 代码时光机（由 `cdiff` 驱动）

Chronex 使用定制的 **`@fishan/cdiff`** 和 **`@fishan/myers-core-diff`** 引擎，在后台静默记录工作区的超紧凑微增量，支持原生瞬时回滚。

* **快速首次设置**：点击下方的**开始追踪**——首次运行时，简短的初始化向导会引导你选择 `.chronicles` 的存储位置并确认排除规则。
* **零数据丢失与三模式 Diff**：通过带颜色的 Monaco Diff 高亮找回已删除的函数或查看任意文件的时间线（点击 Diff 标题栏可在 **50% → 100% → 隐藏** 之间切换）。
* **100% 本地且安全**：完全本地存储，零遥测——绝不会修改你的 `.git` 仓库。

![Chronex 文件历史与三模式 Diff](../gifs/time_machine_diff.gif)

[开始追踪](command:chronex.chronicle.startTracking)
