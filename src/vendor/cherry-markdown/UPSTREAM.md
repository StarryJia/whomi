# Cherry MarkdownCore

来源：CherryHQ/cherry-studio，固定提交 f19aa72f969b782ed72f81be80976b237ae26605，packages/ui/src/components/composites/markdown。文件末尾空行统一为一个换行。

packages/ui/package.json 声明本界面包为 MIT，作者为 Cherry Studio；根应用业务代码采用另一许可，不能混同。本目录保留 MarkdownCore、静态及流式入口、上下文、消毒规则和内部转换插件的依赖闭包。来源可按文件相对路径在固定提交下核查。

本地差异：internal.tsx 将三个插件导入改为直接路径，避免桶入口带入不使用的高亮、数学及图表插件。渲染样式由 Whomi 的 answer-content.css 映射。Whomi 的 React 环境中直接重复渲染 Streamdown 2.5，最终快照替换片段时可复现旧文字残留；从 streaming 切到 static 则会重建正文。AnswerContent 复用同版本 remend 片段补全和 parseMarkdownIntoBlocks 分块，每个稳定编号的区块交给原 MarkdownCore static 渲染，内容变化时刷新该区块，保留未变化区块的节点及局部横向滚动位置；终态仅停止片段补全。没有自行解析 Markdown，也没有修改依赖安装文件。自动滚动观察正文实际高度。对应回归同时检查最终快照替换、表格节点保留与上下滚动。

Whomi 固定使用 Streamdown 2.6.0 和 remend 1.3.1。该版 Streamdown 已移除对 Mermaid 的直接依赖，Whomi 未启用图表或数学插件。升级时需重跑最终快照替换、流式补全、停止保留位置和危险链接用例。

Cherry 上游的 patches/streamdown@2.5.0.patch 调整动画插件对 inline code 的跳过及 AST 数组更新，并限制高亮插件过期异步回调。Whomi 关闭动画并覆盖 code/pre，不使用高亮插件，故未应用这两处补丁。启用相关能力前必须重新核查。保留上游清理、URL 协议限制和标题编号逻辑。本地不自动加载模型给出的远程图片，也不开放文件链接协议。

固定阅读输入见 [阅读夹具](../../../tests/fixtures/reading/conversation-reading-acceptance.md)，完整交互回归见 [桌面阅读测试](../../../tests/desktop/reading-polish.spec.mjs)。复用不包含 Cherry 全局状态、模型请求、数学、图表、附件或代码高亮服务。
