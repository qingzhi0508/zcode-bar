# ZCode 底部速度栏

在 ZCode 右侧输入框下方显示当前会话的:轮数与步数、输出速率(tok/s)、会话累计 token、缓存命中率、上下文占用比例。底栏只占右侧内容区的底部,左侧功能栏不受影响。

## 安装(仅 Windows)

需要 Windows、ZCode 桌面版、Node.js 22.5 或更高版本。

1. 把本仓库放到 `~/.zcode/zcode-bar`(即 `%USERPROFILE%\.zcode\zcode-bar`):

   ```
   git clone https://github.com/qingzhi0508/zcode-bar.git "%USERPROFILE%\.zcode\zcode-bar"
   ```

2. 运行安装脚本:

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.zcode\zcode-bar\install.ps1"
   ```

安装脚本做三件事,原有的 ZCode 快捷方式会先备份为 `ZCode.lnk.zcode-bar.bak`:

- 给开始菜单和桌面原有的 ZCode 快捷方式加上调试端口参数。之后从 uTools、开始菜单、桌面等任何经由这两个快捷方式的地方打开 ZCode,都会带上调试端口。
- 在"启动"文件夹里放一个快捷方式,让常驻程序开机自动运行。
- 在桌面创建「ZCode（速率栏）」快捷方式,用于 ZCode 正在运行但没带调试端口时重启。

## 启动

照常打开 ZCode 即可。

ZCode 自动更新后会自己重启,这时不会带调试端口,速度栏消失。双击桌面上的「ZCode（速率栏）」,在弹出的询问里选择重启即可恢复;ZCode 更新时也可能重建开始菜单快捷方式,如果速度栏一直不出现,重新运行一次 `install.ps1`。

## 原理

ZCode 没有界面扩展点,所以分两部分:

- `daemon.mjs`:常驻程序。每秒从 ZCode 用量库(`~/.zcode/cli/db/db.sqlite`,只读)算出指标(`stats.mjs`),
  再通过调试协议把 `bar-script.js` 执行到 ZCode 界面页面里,由它画出并刷新底栏。
- `launch.ps1`:启动器。确保常驻程序在运行,然后带调试端口启动 ZCode;ZCode 已在运行但没带调试端口时,会询问是否重启。

不修改 ZCode 安装目录里的任何文件。底栏显示期间,右侧内容区的底部内边距会增加 24px,会话卡片相应变矮,给底栏腾出位置;切到还没发过消息的新会话时底栏隐藏,布局恢复原样。调试端口只对本机开放,本机上的其他程序可以借它控制 ZCode 界面。

## 配置 `config.json`

| 项 | 含义 | 默认值 |
| --- | --- | --- |
| `port` | ZCode 的本机调试端口 | 9333 |
| `lockPort` | 常驻程序的单实例端口 | 9334 |
| `tickMs` | 刷新间隔(毫秒) | 1000 |
| `defaultContextWindow` | 模型配置里查不到上下文窗口时使用的值 | 200000 |
| `runningStaleMinutes` | 未结束的轮超过多少分钟没有新记录就视为已停止 | 30 |
| `idleExitMinutes` | 连不上 ZCode 多少分钟后常驻程序自动退出,0 表示不退出 | 0 |
| `zcodeExe` | ZCode 程序路径 | `%LOCALAPPDATA%\Programs\ZCode\ZCode.exe` |

## 排查

- 日志:`daemon.log`。
- 手动看某会话的指标:`node stats.mjs <会话ID>`(不带参数时取最近一次请求所属的会话)。
- 速率是每个模型请求结束时才更新一次的精确值;模型正在输出的过程中,用量库里没有进行中的数据。

## 卸载

1. 撤销安装脚本的修改(恢复 ZCode 快捷方式,删除开机启动项和「ZCode（速率栏）」快捷方式):

   ```
   powershell -NoProfile -ExecutionPolicy Bypass -File "%USERPROFILE%\.zcode\zcode-bar\install.ps1" -Restore
   ```

2. 结束常驻程序:任务管理器里结束命令行含 `zcode-bar\daemon.mjs` 的 `node.exe`(或重启电脑)。
3. 删除 `~/.zcode/zcode-bar` 目录。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
