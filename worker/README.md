# FieldMap 转发服务（Cloudflare Worker）：NIH RePORTER + Claude

浏览器不能直接调用 NIH RePORTER：它的跨域预检请求会返回 HTTP 405（2026-12-04 检查）。`reporter-proxy.js` 就是为解决这个问题写的小转发服务：

- 只接受 POST 请求，并且只转发到 `https://api.reporter.nih.gov/v2/projects/search` 这一个地址。
- 只响应 `ALLOWED_ORIGINS` 里列出的网站。
- 不存任何数据。

姓名和机构的核对都在浏览器里完成，代码在 `dist/js/reporter.js`。

同一个 Worker 还提供两个 AI 接口（2026-12-05 新增），通过 OpenRouter 调用 Claude Sonnet 5.5（`anthropic/claude-sonnet-5.5`）：

- `POST /ai/concepts`：把一句话描述、CV（PDF 或 TXT）或现有概念转成检索概念 / 补全同义词。
- `POST /ai/explain`：根据页面发来的证据（论文、NIH 项目、合作路径）写带出处的推荐理由。

提示词固定写在 Worker 里，网页只能请求这几种任务，所以 OpenRouter key 不会被当成通用聊天接口使用。key 只作为 Cloudflare 的加密变量（Secret）保存，不出现在网页或代码仓库中。

## 部署前，你需要准备两个值

| 值 | 现在知道吗 | 在哪里找 |
|---|---|---|
| **【网站地址】**：FieldMap 网页的公开地址，只取 `https://域名` 部分，不要带后面的路径 | 不知道，需要你提供 | 在浏览器里打开你已发布的 FieldMap 网页，复制地址栏开头的 `https://……` 部分。项目当前推送到 `git.chatgpt-team.site`，由 OpenAI 的托管服务发布，不是 GitHub Pages |
| **【Worker 地址】**：例如 `https://fieldmap-reporter.abc123.workers.dev` | 部署后才有 | 部署完成后，Cloudflare 页面上会显示这个地址。中间的 `abc123` 是注册时 Cloudflare 分配给你的子域名 |

## 部署步骤（在 Cloudflare 网页后台操作，不需要安装任何工具）

1. 在 [https://dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) 注册免费账号。免费额度是每天 10 万次请求。
2. 进入 **Workers & Pages → Create → Create Worker**，名称填 `fieldmap-reporter`，点 **Deploy**。
3. 点 **Edit code**，删掉示例代码，粘贴 `reporter-proxy.js` 的全部内容，再点 **Deploy**。
4. 进入 **Settings → Variables and Secrets**，新建一个文本变量：
   - 名称：`ALLOWED_ORIGINS`
   - 值：`【网站地址】,http://localhost:8000`
   - 例子：如果网站地址是 `https://fieldmap.example.com`，就填 `https://fieldmap.example.com,http://localhost:8000`

   保存后再部署一次。
5. 复制页面上显示的 **【Worker 地址】**。
6. 把它填进 `dist/js/config.js`，例如：`export const REPORTER_PROXY = 'https://fieldmap-reporter.abc123.workers.dev';`

   也可以直接把地址发给 Claude，让它代为填写。
7. （启用 AI 功能）在 **Settings → Variables and Secrets** 新建一个 **Secret**（类型选 Secret，不要选 Text）：
   - 名称：`OPENROUTER_API_KEY`
   - 值：你在 [openrouter.ai/keys](https://openrouter.ai/keys) 创建的 key

   可选：新建文本变量 `AI_MODEL` 换模型，例如 `anthropic/claude-haiku-5.5`（更便宜）。不填时使用 `anthropic/claude-sonnet-5.5`。
   保存后再部署一次。

   **建议在 OpenRouter 为这个 key 设置额度上限（Credit limit），例如 5 美元。** 网站公开后，任何能打开网页的人都能触发 AI 请求，额度上限可以防止意外花费。按 Sonnet 5.5 的价格（每百万 token 输入 2 美元、输出 10 美元），一次生成概念或推荐理由通常不到 1 美分，上传 CV 约 1–3 美分。

Cloudflare 后台的按钮名称可能和上面略有不同。

## 没有配置时会怎样

如果 `REPORTER_PROXY` 为空，或者转发服务出错，网页上的“资助证据”会显示“未计分”或“失败”，并且不计入总分。其他评分照常工作，剩余权重会自动重新分配。

2026-12-05 更新：网页会在请求里带上界面语言（`lang: en / zh`），Worker 用它决定 AI 说明文字的语言。需要把最新的 `reporter-proxy.js` 重新粘贴并部署一次；未更新时 AI 说明文字仍是中文，其他功能不受影响。

2026-12-05 再次更新：新增 `/ai/hiring`（收藏列表里的“查招聘”）。它用 OpenRouter 的 Exa 网页搜索查两次（一次通用、一次限定 linkedin.com），再由 Worker 打开每个页面核对引用原文。每次约 0.05 美元（估算）。需要重新粘贴部署 `reporter-proxy.js`。注意：Cloudflare 免费版每次请求的 CPU 时间有限，核对很大的页面时可能超时，超时的结果会显示为“未核实”。

没有配置 `OPENROUTER_API_KEY` 时，AI 按钮会提示“Worker 中尚未配置 OPENROUTER_API_KEY”，手动搜索和其他功能不受影响。
