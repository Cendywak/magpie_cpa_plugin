# magpie CPA Codex 插件

把 **CLIProxyAPI（CPA）里的 Codex 账号**接进 magpie，用起来和 magpie 自带的 Codex 账号一样：

- **额度卡片**：每个账号一张，格式和原生 Codex 卡片相同。包括 5 hours / 7 days 窗口、剩余百分比、重置时间、套餐、剩余 credits、重置卡数量。
- **配速、剩余额度走势图**：magpie 根据额度读数自动计算。走势图刚装上时是空的，需要积累一段时间的读数。
- **整窗 ≈ tokens ≈ $**：magpie 用这个窗口里经过它发出的请求来估算整个窗口能用多少。
- **按额度路由**：一个账号用完了，magpie 会自动换下一个账号。

## 原理

**查额度**：CPA 的管理接口 `POST /v0/management/api-call` 会用某个凭证的令牌替你请求 `chatgpt.com/backend-api/wham/usage`，CPA 网页面板查额度用的也是这个接口。插件拿到结果后，按 magpie 原生 Codex 卡片的格式转换。

**发请求**：每个 magpie 账号对应 CPA 里的一个 Codex 凭证，靠凭证的 `prefix` 锁定：

```
magpie: cpa-codex/gpt-6.1-sol          （账号 alice@…）
  → 插件发给 CPA /v1/responses：alice/gpt-6.1-sol
    → CPA 只用 alice 的凭证，去掉前缀，以 gpt-6.1-sol 发给 OpenAI
```

前缀只在插件和 CPA 之间使用。magpie 记录的模型名、计费、OpenAI 那边的额度都还是 `gpt-6.1-sol`，前缀不会出现在这些地方。

**联网搜索**  插件默认在 `cpa-codex` 提供商上声明 `searches: true`。在 magpie 关闭全局代搜（`searchAll`）时，Codex 的 `web_search` 随 `/v1/responses` 交给 CPA，沿用推理账号前缀。具体可用操作取决于上游模型和 CPA 版本。若上游不支持，可在提供商配置中显式设为 `searches: false`。

独立 `web.run` 使用另一条路由。magpie 0.1.6358 的 `upstreamSearches` 排除了插件提供商。如果宿主将 `POST /v1/alpha/search` 交给插件，插件会保留搜索指令和结果，并从 JSON 的 `model` 中去掉当前账号前缀。此时由 CPA 选择账号，可能与推理账号不同。

**压缩**：发往 CPA `/v1/responses` 和 `/v1/responses/compact` 的请求体超过 8 KB 时，插件会先用 zstd（级别 3）压缩，和 Codex 官方客户端直连 ChatGPT 时的做法一样。Codex 每轮都会把整段对话重新发一遍，长会话时一轮有几百 KB，压缩后通常只剩几分之一，能缩短经过代理、Cloudflare 这类慢线路的上传时间。CPA 收到后会自己解压。如果 CPA 版本太旧、不认 zstd，插件会改发不压缩的版本，之后发给这个 CPA 的请求都不再压缩，直到 magpie 重启。

## 前提

- CPA 开着管理 API：`config.yaml` 里设了 `remote-management.secret-key`。如果 magpie 和 CPA 不在同一台机器，还要设 `remote-management.allow-remote: true`。
- CPA 的 `force-model-prefix` 保持默认的 `false`。如果是 `true`，给凭证加前缀会让它不再接不带前缀的请求，所以这种情况下插件不会自动设前缀，而是报错说明原因。

## 安装（Windows，GUI）

1. 把 `package.json`、`index.mjs`、`cpa.mjs` 三个文件放进一个文件夹，比如 `C:\magpie-plugins\cpa-codex`。装好以后不要移动这个文件夹。
2. 打开 magpie 的 **插件 → 发现**，滚到最下面的 **「已有想装的？」**，点 📁 选中这个文件夹，然后点 **安装**。
   - 如果装过旧版（只查额度的那版）：先用新文件替换文件夹里的旧文件，在插件列表里移除插件后重新安装。用旧版登录的单个账号没有保存前缀，只能查额度、不会发请求，所以要在 Providers 里删掉这些账号，再重新登录。
3. 在 **Providers** 里找到 **CPA Codex**，点登录。会依次问：
   1. **CPA 地址**：直接粘贴网页面板的地址（`.../management.html`）也可以。
   2. **CPA 管理密钥**：登录网页面板用的那个。
   3. **选择账号**：
      - 选**一个 Codex 账号**：插件会给它在 CPA 里设一个前缀（取邮箱 @ 前面那段，比如 `alice`；和别的凭证重名时自动加 `-2`）。如果它已经有前缀，就沿用原来的。有几个账号就登录几次。
      - 选**全部 Codex 账号**：只生成一张汇总额度的卡片，不发请求，也不设前缀。
   4. **CPA API key**：插件从 CPA 自动读取。只有一个时直接使用；有多个时让你选（列表里只显示 key 的头尾）；一个都没有时可以留空。
4. 到 **Agents** 页，把 Codex 的模型改成 `cpa-codex/gpt-6.1-sol` 这类模型。magpie 会在你登录过的 CPA Codex 账号之间按剩余额度挑选。
5. 打开 **用量** 页就能看到每个账号的卡片。

## 会影响什么

- **OpenAI 额度**：不影响。上游收到的模型名不带前缀，扣的还是这个账号原来的额度。
- **CPA 原来的用法**：不影响，前提是 `force-model-prefix` 为 `false`。不带前缀的请求照样在所有账号间轮换。
- **CPA 的统计**：按账号的统计不变。用量记录里，`Model` 字段是不带前缀的上游模型名，`Alias` 字段是带前缀的请求名，所以按 alias 分组的统计工具会把带前缀的请求单独显示成一行。
- **magpie 自己的统计**：以前的记录在原来那个 CPA provider 名下，以后的记录在 `cpa-codex` 名下，两边分开显示。
- 只统计经过 magpie 发出的请求。其他客户端直接打到 CPA 的请求，magpie 看不到，整窗估算会偏低（原生 Codex 也有同样的限制）。

## 出错时显示的内容

| 提示 | 原因 |
|---|---|
| CPA 拒绝了管理密钥（HTTP 401/403） | 管理密钥错了或改了，重新登录即可 |
| 连不上 CPA | 地址不对、CPA 没启动，或者没开 `allow-remote` |
| chatgpt.com 拒绝了这个 Codex 账号的令牌…请在 CPA 里重新登录它 | 这个 Codex 账号在 CPA 里的登录过期了，去 CPA 里重新登录；magpie 这边不用动 |
| CPA 开着 force-model-prefix… | 见上面「前提」 |
| CPA 上已经没有 xxx 这个 Codex 账号 | 凭证从 CPA 里删掉了 |

如果你之后在 CPA 里手动改了某个凭证的前缀，在 magpie 里重新登录这个账号就行。

## 文件

- `index.mjs`：登录流程、模型列表、请求转发（`loader`）、额度（`auth.usage`）
- `cpa.mjs`：CPA 管理 API 客户端、前缀处理、原生 Codex 格式转换、请求转发和压缩
- `index.test.mjs`：测试，用的是模拟 CPA。运行 `node --test`

登录信息保存在 magpie 的 `plugin-auth.json` 里。管理密钥和 CPA API key 各保存一份。
