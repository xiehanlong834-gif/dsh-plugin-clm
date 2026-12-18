# CLM · DeepSeek Harness 后台压缩插件

[English](https://github.com/xiehanlong834-gif/dsh-plugin-clm#readme) · [版本下载](https://github.com/xiehanlong834-gif/dsh-plugin-clm/releases) · [MIT 许可](https://github.com/xiehanlong834-gif/dsh-plugin-clm/blob/main/LICENSE)

**一边继续对话，一边整理较早的上下文。** CLM 为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）增加一个可选的编程会话预设。长对话接近压缩阈值时，它会提前生成摘要，让后续请求有机会直接使用已经准备好的上下文。

## 安装测试版

已在 Windows 上测试 DSH **0.2.2-rc.1**、**0.3.0-rc.3** 和桌面版 **0.3.0-rc.4**。请使用对应 DSH 版本要求的 Node.js。以下两种方式任选其一，安装时需能访问 GitHub。

**直接添加插件**　在 DSH 桌面版或 Web 版打开「插件 → 添加插件」，粘贴固定版本的 Git 地址。

```text
git+https://github.com/xiehanlong834-gif/dsh-plugin-clm.git#v0.1.0-beta.2
```

**通过「发现」安装**　在「插件 → 实验性插件」开启「自定义插件索引」，进入「发现 → 添加索引源」，粘贴以下地址。

```text
https://raw.githubusercontent.com/xiehanlong834-gif/dsh-plugin-clm/main/market/index.json
```

搜索 **CLM**，核对仓库和提交后确认安装。该索引由插件作者维护，详见 [DSH 自定义插件索引说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)。

安装后**新建会话，选择 CLM 预设**。若提示重启，请先重启 DSH。预设包含文件读写、搜索、系统终端、工具结果裁剪和手动 `/compact`。使用前请检查工作区权限。原有预设保持不变。要停用 CLM，新建会话时切回原预设即可。要卸载，可在「已安装」中移除该插件。

## 哪些情况下可以减少等待

1. 上下文用量达到 DSH 实际压缩阈值的 85% 时，CLM 选取可以整理的早期消息，保留近期对话，避免拆开工具调用和返回结果。
2. DSH 在后台为这段历史生成摘要。只要还有空间，用户就能继续对话。
3. 后续检查时，CLM 核对原有消息和请求配置是否仍然匹配。通过后，DSH 只替换对应的早期历史，保留期间新增的消息。

如果一次工具调用返回大量内容，空间提前耗尽，用户仍可能等待。改写历史或切换模型后，已准备的摘要可能作废。预设的压缩参数为 `prepareRatio: 0.85`、`headroomTokens: 4096` 和 `maxTokens: 2048`。其中 85% 以 DSH 根据模型窗口与输出预算计算出的压缩阈值为基准。

**隐私与费用**　DSH 会将较早的对话交给配置的摘要模型处理，可能涉及远程服务。被丢弃的后台请求也可能消耗额度并产生费用。插件自身不增加遥测。摘要可能遗漏细节，重要约束建议写入项目文件。这个社区插件只实现应用层后台压缩，无需专用加速卡或推理服务改造。

## 开发与验证

在源码目录中，将 `DSH_PACKAGE` 指向已安装的 `@deepseek-ai/dsh` 包目录。如果通过 npm 全局安装了 DSH，可在 PowerShell 中运行

```powershell
$env:DSH_PACKAGE = Join-Path (npm root -g) '@deepseek-ai/dsh'
npm test
```

测试使用本地模拟模型，覆盖并行对话、历史改写、失败恢复、工具配对以及会话回放。真实模型的等待时间和摘要质量取决于服务与工作负载。
