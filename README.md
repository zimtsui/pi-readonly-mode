# Pi 只读模式

在 Pi 空闲且没有待处理消息时，按 `Shift+Tab` 切换普通模式和只读模式。只读模式下，状态栏显示 `readonly`；工作中按键不会切换，也不会在结束后自动执行。为什么需要这个限制，见 [GOTCHAS.md](GOTCHAS.md)。

## 试用

在本目录运行：

```sh
pi -e ./src/index.ts
```

要让 Pi 在其他目录也加载这个插件，可以从本目录运行 `pi install "$PWD"`。

Pi 默认用 `Shift+Tab` 循环推理级别。请在 Pi 的 `keybindings.json`（默认 `~/.pi/agent/keybindings.json`）中给 `app.thinking.cycle` 换一个键，或用空数组解绑：

```json
{
  "app.thinking.cycle": []
}
```

如果文件已有其他键位，把这项合并进去即可。
