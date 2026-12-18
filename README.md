# CLM for DeepSeek Harness

[中文说明](https://github.com/xiehanlong834-gif/dsh-plugin-clm/blob/main/README.zh.md) · [Releases](https://github.com/xiehanlong834-gif/dsh-plugin-clm/releases) · [MIT](https://github.com/xiehanlong834-gif/dsh-plugin-clm/blob/main/LICENSE)

**Keep working while earlier turns are summarized.** CLM adds an optional coding preset to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It starts an early summary when a long session is approaching its context limit. New turns can continue while the summary runs.

## Try the beta

Tested on Windows with DSH **0.2.2-rc.1**, **0.3.0-rc.3** and Desktop **0.3.0-rc.4**. Use the Node.js version required by your DSH release. Install by either route below. Git installations need access to GitHub.

**Add directly.** In DSH Desktop or Web, open **Plugins → Add plugin** and paste the tagged Git source.

```text
git+https://github.com/xiehanlong834-gif/dsh-plugin-clm.git#v0.1.0-beta.2
```

**Browse in Discover.** Enable **Custom plugin indexes** under experimental plugins, then open **Discover → Add index source** and paste this [community index](https://raw.githubusercontent.com/xiehanlong834-gif/dsh-plugin-clm/main/market/index.json).

```text
https://raw.githubusercontent.com/xiehanlong834-gif/dsh-plugin-clm/main/market/index.json
```

Search for **CLM**, verify the repository and pinned commit, and confirm installation. DSH documents [how custom indexes work](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.md). This index is maintained by the plugin author.

Start a **new conversation** and select **CLM**. Restart DSH if prompted. The preset includes file access, search, a platform shell, tool-result pruning and manual `/compact`. Check the tool permissions for your workspace. Other presets keep their own settings. To stop using CLM, choose your normal preset for a new session. Remove the bundle from **Installed** to uninstall.

## When does it help?

1. At 85% of DSH's calculated compaction threshold, CLM takes a snapshot of eligible older messages. It leaves recent turns and tool-call pairs intact.
2. DSH's summarizer processes the snapshot in the background. More messages can arrive in the meantime.
3. At a later pressure check, CLM verifies that the old span and request configuration still match. DSH writes the summary in place of that span, leaving newer turns in the conversation.

If a large tool result fills the window first, the next request can still wait. An edited prefix or a model change can invalidate prepared work. The preset uses `prepareRatio: 0.85`, `headroomTokens: 4096` and `maxTokens: 2048` for compaction. The early threshold is relative to DSH's compaction trigger, which depends on model and output budgets.

**Privacy and cost.** DSH sends older content to the configured summarization model, which may run remotely. Background calls can use additional tokens and incur charges even when their results are discarded. The plugin adds no telemetry. Summaries can omit details. Keep important instructions in project files. This community plugin implements application-level compaction only. It requires no dedicated accelerator or changes to the inference server.

## Development

In a source checkout, set `DSH_PACKAGE` to the installed `@deepseek-ai/dsh` package directory, then run the tests. For a global npm install in PowerShell use

```powershell
$env:DSH_PACKAGE = Join-Path (npm root -g) '@deepseek-ai/dsh'
npm test
```

Tests use a local model adapter. They exercise concurrent turns, invalidation, failure recovery, tool pairing and session replay. They do not measure live-provider latency or summary accuracy.
