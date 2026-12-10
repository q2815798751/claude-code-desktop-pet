ClaudePet 桌宠 - 快速上手
================================

一个透明桌面宠物，实时显示 Claude Code CLI 在做什么、在等谁、用了多少 token。

【环境要求】
  · Windows 10/11
  · Node.js >= 18      （nodejs.org 下载，装完重开终端）
  · Claude Code CLI    （npm i -g @anthropic-ai/claude-code）
  · Microsoft Edge     （Win10/11 自带，提供 WebView2 运行时）

【安装】
  推荐：双击 ClaudePet-Setup.exe（自动检测 node/claude，缺失会提示并可手动指定路径；免管理员）
  手动：双击 install.bat，复制完成后会生成 "Claude Pet" 快捷方式
  然后双击桌面 "Claude Pet" → 终端启动 claude + 右下角出现桌宠

【使用】
  · 拖动悬浮球 / 面板标题行   移动桌宠（位置会记住）
  · 左键单击或悬停约 1 秒     展开为全面板；面板右上 ⇲ 收起
  · 右键                      主题 / 字号 / 终端 / 置顶 / 透明度 / 退出
  · 双击面板空白处            聚焦 claude 终端
  · 点用量瘦条或 ▤           打开用量页（本次 / 今日 / 累计）
  · 点会话行                  把该会话固定为「本次」，跟随最新可还原
  · 键盘                      T=切换主题   +/- =调整字号
  · 关闭终端                  桌宠 5 秒内自动退出

【卸载】
  运行 %LOCALAPPDATA%\ClaudePet\uninstall.bat，或在「应用和功能」中卸载。

【遇到问题】
  运行 check-env.bat 查看环境自检报告，缺什么装什么。
  缺少必须环境（node/claude）时启动会弹窗提示；首次启动会自动编译 host 窗口。
