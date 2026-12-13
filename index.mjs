// magpie plugin: the Codex accounts a CLIProxyAPI (CPA) relay holds, as
// magpie's own Codex accounts are: each account's allowance on the Usage
// page as the built-in Codex card shows it, and requests sent through the
// account, pinned to it in CPA by a prefix the sign-in gives it, so magpie
// knows what each window holds and routes by what is left.
//
// It signs in to CPA's management API (address and management key). One
// sign-in is one Codex account of CPA's; one of all of them is a card of
// their allowances alone, which serves no models.

import {
  ALL, CpaError, NPM, allUsage, baseOf, bareIDs, codexUsage, cpaClient, ensurePrefix, labelOf, modelOf, prefixIn, relay,
} from "./cpa.mjs"

const ID = "cpa-codex"

const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#10a37f"/>' +
      '<text x="32" y="41" font-family="Arial,Helvetica,sans-serif" font-size="22" font-weight="700" fill="#fff" text-anchor="middle">CPA</text></svg>',
  ).toString("base64")

const PROMPTS = [
  {
    type: "text",
    key: "url",
    message: "CPA 地址",
    placeholder: "http://127.0.0.1:8317",
    validate: (v) => {
      try {
        baseOf(v)
      } catch (e) {
        return e.message
      }
    },
  },
  {
    type: "password",
    key: "managementKey",
    message: "CPA 管理密钥（config.yaml 里 remote-management.secret-key 的明文）",
    placeholder: "登录 CPA 网页面板用的那个密钥",
    validate: (v) => (v && v.trim() ? undefined : "请填写管理密钥"),
  },
]

function question(p) {
  return { type: p.type, key: p.key, message: p.message, placeholder: p.placeholder ?? "" }
}

function masked(k) {
  return k.length > 8 ? `${k.slice(0, 3)}…${k.slice(-4)}` : "•".repeat(k.length)
}

// keyOf is the CPA API key the sign-in picked: "#n" the nth CPA lists, a
// key typed, else the only one CPA has
function keyOf(answer, keys) {
  if (typeof answer === "string" && /^#\d+$/.test(answer)) return keys[Number(answer.slice(1))] ?? ""
  if (typeof answer === "string") return answer.trim()
  return keys[0] ?? ""
}

export async function CpaCodexPlugin(_input, options) {
  const fetchImpl = options?.fetchImpl ?? fetch
  const clientOf = (url, key) => cpaClient({ base: baseOf(url), key: String(key ?? "").trim(), fetchImpl })

  async function accountsAt(client) {
    const accounts = await client.codexAccounts()
    if (!accounts.length) throw new CpaError("CPA 上没有 Codex 账号（auth-files 里没有 type 为 codex 的凭证）")
    return accounts
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      const p = (config.provider[ID] ??= {})
      p.name ??= "CPA Codex"
      p.npm ??= NPM
      // Let CPA run the Responses web_search tool before magpie can replace it.
      p.searches ??= true
      p.models ??= {}
    },
    provider: {
      id: ID,
      // each account's own models: the ones CPA serves with its credential
      async models(_provider, { auth } = {}) {
        const md = auth?.metadata
        if (auth?.type !== "api" || !md?.prefix || md.account === ALL) return {}
        const client = clientOf(md.url, auth.key)
        const [ids, defs] = await Promise.all([client.modelIDs(md.account), client.definitions()])
        const url = baseOf(md.url) + "/v1"
        const bare = bareIDs(ids, prefixIn(ids) || md.prefix)
        return Object.fromEntries(bare.map((id) => [id, modelOf(ID, id, defs[id], url)]))
      },
    },
    auth: {
      provider: ID,
      icon: ICON,
      methods: [
        {
          type: "api",
          label: "CPA 管理密钥",
          // magpie's own: the key is asked as a prompt, so the key field isn't
          keyless: true,
          prompts: PROMPTS,
          // magpie asks the questions one by one through this, so the later
          // ones can list what the address and key just reached
          async ask(inputs = {}) {
            for (const p of PROMPTS) if (!(p.key in inputs)) return question(p)
            const client = clientOf(inputs.url, inputs.managementKey)
            if (!("account" in inputs)) {
              const accounts = await accountsAt(client)
              const on = accounts.filter((a) => !a.disabled).length
              return {
                type: "select",
                key: "account",
                message: "添加哪个 Codex 账号？选一个账号：查额度，也让 magpie 通过它发请求",
                options: [
                  ...accounts.map((a) => ({
                    label: labelOf(a),
                    value: a.name,
                    hint: [a.plan, a.disabled ? "已停用" : "", a.email ? a.name : ""].filter(Boolean).join(" · "),
                  })),
                  { label: "全部 Codex 账号（一张汇总卡片，只看额度）", value: ALL, hint: `${on} 个启用中` },
                ],
              }
            }
            if (inputs.account === ALL || "apiKey" in inputs) return null
            const keys = await client.apiKeys()
            if (keys.length === 1) return null
            if (keys.length > 1) {
              return {
                type: "select",
                key: "apiKey",
                message: "用 CPA 的哪个 API key 发请求？",
                options: keys.map((k, i) => ({ label: masked(k), value: `#${i}` })),
              }
            }
            return { type: "password", key: "apiKey", message: "CPA API key（CPA 的 api-keys 没有设就留空）", placeholder: "调用模型用的 key，不是管理密钥" }
          },
          async authorize(inputs = {}) {
            try {
              const base = baseOf(inputs.url)
              const client = clientOf(inputs.url, inputs.managementKey)
              const accounts = await accountsAt(client)
              const account = inputs.account || ALL
              const done = (metadata) => ({
                type: "success",
                key: String(inputs.managementKey).trim(),
                // the keys are kept once each, not again among the answers
                // magpie keeps as metadata
                metadata: { url: base, account, managementKey: undefined, ...metadata },
              })
              if (account === ALL) return done({ email: `全部 Codex 账号 @ ${new URL(base).host}` })
              const a = accounts.find((x) => x.name === account)
              if (!a) return { type: "failed", error: `CPA 上没有 ${account}` }
              const apiKey = keyOf(inputs.apiKey, await client.apiKeys())
              const { prefix } = await ensurePrefix(client, a, accounts)
              return done({ email: labelOf(a), prefix, apiKey })
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
          },
        },
      ],
      // requests go to CPA's /v1, the account's credential named by prefix
      async loader(getAuth) {
        const a = await getAuth()
        const md = a?.metadata
        if (a?.type !== "api" || !md?.prefix || !md.url) return {}
        const base = baseOf(md.url)
        return {
          baseURL: base + "/v1",
          apiKey: "cpa",
          fetch: (input, init) => relay({ base, prefix: md.prefix, apiKey: md.apiKey ?? "", fetchImpl }, input, init),
        }
      },
      async usage(getAuth) {
        const a = await getAuth()
        const md = a?.metadata ?? {}
        if (a?.type !== "api" || !md.url) return { error: "没有 CPA 地址，请重新添加这个账号", signIn: "expired" }
        try {
          const client = clientOf(md.url, a.key)
          const accounts = await client.codexAccounts()
          const account = md.account || ALL
          if (account === ALL) return { ...(await allUsage(client, accounts)), signIn: "kept" }
          const one = accounts.find((x) => x.name === account) ?? accounts.find((x) => md.email && labelOf(x) === md.email)
          if (!one) return { error: `CPA 上已经没有 ${account} 这个 Codex 账号`, signIn: "kept" }
          // the card keeps the account's name as magpie lists it, which
          // its calls are logged under: no user of its own
          const { user: _user, ...u } = await codexUsage(client, one)
          return { ...u, signIn: "kept" }
        } catch (e) {
          // a management key CPA turns away is this sign-in's to fix; any
          // other failure (CPA down, the Codex token in CPA lapsed) isn't
          return { error: e?.message ?? String(e), signIn: e?.kind === "key" ? "expired" : "kept" }
        }
      },
    },
  }
}
