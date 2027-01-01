# 第三方声明

`dsh-ego-panel` 的宿主、工作进程和界面代码移植自开源项目：

- 上游项目：[2308087369/dsh-egolite](https://github.com/2308087369/dsh-egolite)
- 上游版本/提交：`1.4.3`（提交 `f7d0679`）
- 上游作者：Bo Chen
- 许可证：MIT，完整许可证文本和版权声明见本仓库 `LICENSE`（保留了上游的 `Copyright (c) 2026 Bo Chen`）

## 本仓库相对上游的改动

- 去掉 `egolite` 工具、任务空间下拉框和手动映射、默认空间、嵌入／只读切换、受控特效开关、分辨率徽标和 `Page.bringToFront`；
- 改为只跟随助手实际使用的浏览器空间，不新建空间和页面；
- 去掉请求体、输入事件和队列的截断上限；
- 适配 DeepSeek Harness 0.3.0-rc.5 的右侧栏、本机路由和插件数据目录，包名改为 `dsh-ego-panel`，路由前缀改为 `/dsh-ego-panel`；
- 按本仓库的公开版本约定统一了环境变量和临时目录名（`WORKBENCH_*`、`dsh-ego-*`）。

## 运行期依赖（不随本仓库分发）

- `ego-browser`（ego lite）由使用者另行安装，本仓库不包含其本体或技能文件；
- DeepSeek Harness 0.3.0-rc.5 及其官方客户端 UI 包（`@deepseek-ai/dsh-client-ui-*`）由 Harness 提供，本仓库不重新分发。
