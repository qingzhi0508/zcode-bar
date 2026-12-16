# ZCode Bar

底部速度栏:显示当前会话的轮数与步数、输出速率(tok/s)、会话累计 token、缓存命中率和上下文占用。支持两个桌面应用,各是一个独立的组件,放在同级的目录里:

```
zcode-bar/
├── install.ps1   总安装入口
├── zcode/        ZCode 桌面版:底栏画在窗口内部,位于右侧输入框下方
└── claude/       Claude 桌面版:一条悬浮条,贴在输入框上方
```

| | ZCode 桌面版(`zcode/`) | Claude 桌面版(`claude/`) |
| --- | --- | --- |
| 显示方式 | 底栏画在窗口内部 | 独立的悬浮条 |
| 位置 | 右侧输入框下方,左侧功能栏不受影响 | 输入框上方,右端与输入框对齐 |
| 数据来源 | ZCode 自己的用量数据库 | Claude Code 的对话记录 |
| 输出速率 | 每个模型请求结束时更新的精确值 | 估算值,数字前带 `~` |
| 对应用本身做了什么 | 让 ZCode 的快捷方式带上调试端口参数,不改动安装目录 | 不做任何改动 |

两个组件各有一份 `config.json` 和一个 `install.ps1`,可以单独安装、单独撤销。

## 安装(仅 Windows)

需要 Windows 和 Node.js 22.5 或更高版本,以及 ZCode 桌面版或 Claude 桌面版中的至少一个。

1. 把本仓库放到 `~/.zcode/zcode-bar`(即 `%USERPROFILE%\.zcode\zcode-bar`):

   ```
   git clone https://github.com/qingzhi0508/zcode-bar.git "%USERPROFILE%\.zcode\zcode-bar"
   ```

2. 运行总安装脚本:

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.zcode\zcode-bar\install.ps1"
   ```

   它会依次运行两个组件自己的安装脚本。只安装其中一个时,加上 `-SkipZCode` 或 `-SkipClaude`。

总安装脚本做的事:

- **ZCode(`zcode/install.ps1`)**:给开始菜单和桌面原有的 ZCode 快捷方式加上调试端口参数(原快捷方式先备份为 `ZCode.lnk.zcode-bar.bak`),之后从 uTools、开始菜单、桌面等任何经由这两个快捷方式的地方打开 ZCode 都会带上调试端口;在"启动"文件夹里放一个快捷方式,让常驻程序开机自动运行;在桌面创建「ZCode（速率栏）」快捷方式,用于 ZCode 正在运行但没带调试端口时重启。
- **Claude(`claude/install.ps1`)**:在"启动"文件夹里放一个快捷方式,让悬浮条开机自动运行。

## 启动

两个应用都照常打开即可。

ZCode 自动更新后会自己重启,这时不会带调试端口,速度栏消失。双击桌面上的「ZCode（速率栏）」,在弹出的询问里选择重启即可恢复;ZCode 更新时也可能重建开始菜单快捷方式,如果速度栏一直不出现,重新运行一次 `install.ps1`。

## 卸载

1. 撤销安装脚本的修改(恢复 ZCode 快捷方式,删除开机启动项和「ZCode（速率栏）」快捷方式):

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.zcode\zcode-bar\install.ps1" -Restore
   ```

   只撤销其中一个组件时,再加上 `-SkipZCode` 或 `-SkipClaude`。例如只撤销 Claude 的悬浮条,用 `-Restore -SkipZCode`。

2. 结束正在运行的程序:任务管理器里结束命令行含 `zcode-bar` 的 `node.exe` 和 `powershell.exe`(或重启电脑)。
3. 删除 `~/.zcode/zcode-bar` 目录。

## ZCode 桌面版(`zcode/`)

- `daemon.mjs`:常驻程序。每秒从 ZCode 的用量数据库(`~/.zcode/cli/db/db.sqlite`,只读)算出指标(`stats.mjs`),再通过调试协议把 `bar-script.js` 执行到 ZCode 界面页面里,由它画出并刷新底栏。
- `launch.ps1`:启动器。确保常驻程序在运行,然后带调试端口启动 ZCode;ZCode 已在运行但没带调试端口时,会询问是否重启。
- `install.ps1`、`config.json`:本组件的安装脚本和配置。

ZCode 没有界面扩展点,所以采用从外部注入的方式。不修改 ZCode 安装目录里的任何文件。底栏显示期间,右侧内容区的底部内边距会增加 24px,会话卡片相应变矮,给底栏腾出位置;切到还没发过消息的新会话时底栏隐藏,布局恢复原样。调试端口只对本机开放,本机上的其他程序可以借它控制 ZCode 界面。

## Claude 桌面版(`claude/`)

- `stats.mjs`:统计程序。读取 Claude Code 的对话记录(`~/.claude/projects/<项目>/<会话>.jsonl`,只读),算出指标后写入 `stats.json`。
- `overlay.ps1`:悬浮条窗口。显示 `stats.json` 里的指标,并在统计程序没运行时把它拉起来。
- `install.ps1`、`config.json`:本组件的安装脚本和配置。

Claude 桌面版不允许带调试端口启动,没有办法把底栏画进窗口内部,所以用一个独立的悬浮条:透明、置顶、鼠标可以穿透的小窗口,贴在 Claude 窗口底部、输入框的上方(相隔 4px),右端与输入框的右边缘对齐。悬浮条压住上方的对话内容时,会在文字下面垫一层与背景同色的半透明底;窗口很窄、一行放不下时改成上下两行。Claude 窗口最小化,或悬浮条所在位置被别的窗口盖住时,悬浮条自动隐藏。

悬浮条通过系统的界面辅助功能接口(UI Automation)读取 Claude 窗口里输入框和底部按钮的位置,用来确定自己该放在哪里;只读取,不做任何操作。

几点说明:

- **显示的是哪个会话**:轮数、步数、速率和 token 用量来自最近有写入的、由桌面版产生的会话。同时有多个桌面版会话在运行时,可能是最后写入的那个,不一定是你正在看的那个。上下文占用直接采用 Claude 界面底部自己显示的数字,对应当前正在查看的会话。
- **输出速率是估算值**(用 `~` 标出):对话记录只保存每个内容块写完的时间,没有首字时间,所以不如 ZCode 上的精确。
- **屏幕缩放**:悬浮条按窗口坐标与屏幕像素一一对应来定位。在缩放比例不是 100% 的屏幕上,位置可能有偏差。
- **开机启动**:悬浮条随系统启动,一直运行,占用几十 MB 内存;统计程序只在 Claude 运行时运行,Claude 关闭几分钟后自动退出。

## 配置

### `zcode/config.json`

| 项 | 含义 | 默认值 |
| --- | --- | --- |
| `port` | ZCode 的本机调试端口 | 9333 |
| `lockPort` | 常驻程序的单实例端口 | 9334 |
| `tickMs` | 刷新间隔(毫秒) | 1000 |
| `defaultContextWindow` | 模型配置里查不到上下文窗口时使用的值 | 200000 |
| `runningStaleMinutes` | 未结束的轮超过多少分钟没有新记录就视为已停止 | 30 |
| `idleExitMinutes` | 连不上 ZCode 多少分钟后常驻程序自动退出,0 表示不退出 | 0 |
| `zcodeExe` | ZCode 程序路径 | `%LOCALAPPDATA%\Programs\ZCode\ZCode.exe` |

### `claude/config.json`

| 项 | 含义 | 默认值 |
| --- | --- | --- |
| `lockPort` | 统计程序的单实例端口 | 9336 |
| `tickMs` | 刷新间隔(毫秒) | 500 |
| `contextWindow` | 读不到 Claude 界面显示的上下文占用时,用来估算的上下文窗口大小 | 200000 |
| `entrypoint` | 对话记录里用来识别桌面版会话的标记 | `claude-desktop` |
| `idleExitMinutes` | Claude 关闭多少分钟后统计程序自动退出 | 5 |

## 排查

- 日志:ZCode 的常驻程序写在 `zcode/daemon.log`,Claude 的统计程序写在 `claude/stats.log`;悬浮条每次显示或隐藏的原因写在 `claude/overlay.log`,不显示时先看它。
- 重新加载悬浮条脚本:再打开一次"启动"文件夹里的 `zcode-bar-claude-overlay.lnk`,新运行的实例会让原来那个退出。
- 手动看某个会话的指标:在对应目录里运行 `node stats.mjs`。ZCode 的不带参数时取最近一次请求所属的会话,也可以指定会话 ID;Claude 的加 `--once` 只计算一次并打印结果。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
