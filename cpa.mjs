// CLIProxyAPI (CPA) management API client, and the Codex allowance it reads
// through CPA, shaped as magpie's own Codex card shapes it
// (internal/provider/subscription_usage.go: codexWindows).
//
// CPA holds the Codex sign-ins, so magpie can't call chatgpt.com itself.
// CPA's management API makes the call for it: POST /v0/management/api-call
// with an auth_index sends the request with that credential's access token
// in place of $TOKEN$, the way CPA's own web panel reads the quota.
//
// Inference requests go to CPA's /v1 with a client API key, each pinned to one
// credential by its prefix (alice/gpt-5.5): CPA serves a prefixed model
// with that credential alone and sends the model upstream without it. So
// magpie knows which account served each call, as it does for its own
// Codex accounts, and can tell what a whole window holds.

import zlib from "node:zlib"
import { promisify } from "node:util"

export const ALL = "*"

const MGMT = "/v0/management"
export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
export const RESETS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
// the headers CPA's web panel reads Codex's quota with
const CODEX_HEADERS = {
  Authorization: "Bearer $TOKEN$",
  Accept: "application/json",
  "Content-Type": "application/json",
  "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)",
}
const TIMEOUT = 15_000
const RESETS_TIMEOUT = 4_000 // as magpie's codexResetDetailsTimeout
const PARALLEL = 4

// CpaError is a failure CPA itself answered: kind "key" when it turned the
// management key away, "upstream" when chatgpt.com answered the call badly.
export class CpaError extends Error {
  constructor(message, kind = "", status = 0) {
    super(message)
    this.kind = kind
    this.status = status
  }
}

// baseOf is the CPA address the user typed, as its origin and path prefix:
// "127.0.0.1:8317", ".../management.html" and ".../v0/management" are all
// the same server.
export function baseOf(input) {
  let s = String(input ?? "").trim()
  if (!s) throw new CpaError("请填写 CPA 地址")
  if (!/^https?:\/\//i.test(s)) s = "http://" + s
  let u
  try {
    u = new URL(s)
  } catch {
    throw new CpaError(`CPA 地址无效：${input}`)
  }
  if (u.username || u.password) throw new CpaError("CPA 地址里不要带用户名或密码")
  let path = u.pathname.replace(/\/+$/, "")
  path = path.replace(/\/management\.html$/i, "").replace(/\/v\d+\/management(\/.*)?$/i, "").replace(/\/v1$/i, "")
  return u.origin + path.replace(/\/+$/, "")
}

export function cpaClient({ base, key, fetchImpl = fetch }) {
  async function mgmt(path, init = {}) {
    let res
    try {
      res = await fetchImpl(base + MGMT + path, {
        ...init,
        headers: { Authorization: "Bearer " + key, Accept: "application/json", ...(init.headers ?? {}) },
        signal: init.signal ?? AbortSignal.timeout(TIMEOUT),
        redirect: "error",
      })
    } catch (e) {
      throw new CpaError(`连不上 CPA（${base}）：${e?.cause?.message ?? e?.message ?? e}`)
    }
    const text = await res.text()
    let body
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = null
    }
    if (res.status === 401 || res.status === 403) {
      const why = typeof body?.error === "string" ? body.error : ""
      throw new CpaError(`CPA 拒绝了管理密钥（HTTP ${res.status}${why ? "：" + why : ""}）`, "key", res.status)
    }
    if (res.status === 404) throw new CpaError(`CPA 上没有 ${MGMT}${path}：确认地址是 CPA 的，且管理 API 已开启（remote-management）`, "", 404)
    if (!res.ok) throw new CpaError(`CPA 返回 HTTP ${res.status}${body?.error ? "：" + body.error : ""}`, "", res.status)
    if (body === null) throw new CpaError("CPA 返回的不是 JSON")
    return body
  }

  return {
    base,
    // codexAccounts are CPA's Codex credentials, by file name
    async codexAccounts() {
      const body = await mgmt("/auth-files")
      const files = Array.isArray(body?.files) ? body.files : []
      return files.filter(isCodex).map(accountOf).filter((a) => a.authIndex)
    },
    // modelIDs are the models CPA serves with the credential: each bare id,
    // and prefix/id beside it when the credential has a prefix
    async modelIDs(name) {
      const body = await mgmt("/auth-files/models?name=" + encodeURIComponent(name))
      return (Array.isArray(body?.models) ? body.models : []).map((m) => str(m?.id)).filter(Boolean)
    },
    // definitions are CPA's own Codex model definitions, by id: context,
    // output and reasoning levels
    async definitions() {
      try {
        const body = await mgmt("/model-definitions/codex")
        return Object.fromEntries((Array.isArray(body?.models) ? body.models : []).filter((m) => m?.id).map((m) => [m.id, m]))
      } catch (e) {
        if (e.kind === "key") throw e
        return {} // an older CPA without them: magpie's catalog fills in
      }
    },
    // apiKeys are the keys CPA's clients send, the ones its /v1 takes
    async apiKeys() {
      const body = await mgmt("/api-keys")
      const ks = body?.["api-keys"] ?? body?.items ?? []
      return (Array.isArray(ks) ? ks : []).map((k) => str(typeof k === "string" ? k : k?.["api-key"] ?? k?.key)).filter(Boolean)
    },
    // forcesPrefix is CPA's force-model-prefix: true when a credential with a
    // prefix serves only requests that name it; null when CPA doesn't say
    async forcesPrefix() {
      try {
        const body = await mgmt("/force-model-prefix")
        return body?.["force-model-prefix"] === true
      } catch (e) {
        if (e.kind === "key") throw e
        return null
      }
    },
    async setPrefix(name, prefix) {
      await mgmt("/auth-files/fields", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, prefix }),
      })
    },
    // apiCall sends one request through CPA with the credential's token
    async apiCall(authIndex, url, { timeout = TIMEOUT, header = {} } = {}) {
      const r = await mgmt("/api-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auth_index: authIndex, method: "GET", url, header: { ...CODEX_HEADERS, ...header } }),
        signal: AbortSignal.timeout(timeout),
      })
      const status = Number(r?.status_code ?? 0)
      const raw = typeof r?.body === "string" ? r.body : JSON.stringify(r?.body ?? null)
      let json = null
      try {
        json = typeof r?.body === "string" ? JSON.parse(r.body) : r?.body ?? null
      } catch {}
      return { status, json, raw }
    },
  }
}

function isCodex(f) {
  return [f?.provider, f?.type].some((v) => String(v ?? "").trim().toLowerCase() === "codex")
}

// claims are the id token's, given decoded (CPA's id_token object) or as
// the JWT itself
function claimsOf(f) {
  const t = f?.id_token
  if (t && typeof t === "object") return t
  if (typeof t === "string" && t.split(".").length === 3) {
    try {
      const p = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"))
      const auth = p?.["https://api.openai.com/auth"] ?? {}
      return { ...auth, email: p.email }
    } catch {}
  }
  return {}
}

function str(...vs) {
  for (const v of vs) if (typeof v === "string" && v.trim()) return v.trim()
  return ""
}

function accountOf(f) {
  const c = claimsOf(f)
  return {
    name: str(f.name, f.id),
    authIndex: str(f.auth_index, f.authIndex, String(f.auth_index ?? "")),
    email: str(f.email, f.account, c.email, f.label),
    accountId: str(c.chatgpt_account_id, f.chatgpt_account_id, f.metadata?.chatgpt_account_id, f.attributes?.chatgpt_account_id),
    plan: str(c.plan_type, c.chatgpt_plan_type, f.plan_type),
    until: c.chatgpt_subscription_active_until ?? null,
    disabled: f.disabled === true || String(f.status ?? "").toLowerCase() === "disabled",
  }
}

export function labelOf(a) {
  return a.email || a.name
}

// prefixIn is the prefix a credential's model ids show (alice/gpt-5.5 beside
// gpt-5.5), "" when it has none
export function prefixIn(ids) {
  const bare = new Set(ids.filter((id) => !id.includes("/")))
  for (const id of ids) {
    const i = id.indexOf("/")
    if (i > 0 && bare.has(id.slice(i + 1))) return id.slice(0, i)
  }
  return ""
}

// bareIDs are a credential's models without their prefixed twins
export function bareIDs(ids, prefix) {
  const out = new Set()
  for (const id of ids) out.add(prefix && id.startsWith(prefix + "/") ? id.slice(prefix.length + 1) : id)
  return [...out]
}

// prefixFor is the prefix the account is given: its email's name, in
// lowercase letters, digits and dashes, apart from every prefix in taken
export function prefixFor(a, taken) {
  const word = (a.email ? a.email.split("@")[0] : a.name.replace(/\.json$/i, ""))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "codex"
  let p = word
  for (let n = 2; taken.has(p); n++) p = `${word}-${n}`
  return p
}

// ensurePrefix is the prefix of CPA's credential a, set to one of its own
// when it has none. CPA's force-model-prefix on would take such a
// credential out of the requests that name no prefix, so it is left alone
// then and the user is told.
export async function ensurePrefix(client, a, accounts) {
  const prefixes = await pool(accounts, PARALLEL, async (x) => prefixIn(await client.modelIDs(x.name).catch(() => [])))
  const own = prefixes[accounts.indexOf(a)] ?? ""
  if (own) return { prefix: own, set: false }
  if ((await client.forcesPrefix()) === true) {
    throw new CpaError(`CPA 开着 force-model-prefix：给 ${labelOf(a)} 加前缀会让它不再接不带前缀的请求，所以没有自动设置。请在 CPA 里给它设一个 prefix 后再登录`)
  }
  const prefix = prefixFor(a, new Set(prefixes.filter(Boolean)))
  await client.setPrefix(a.name, prefix)
  return { prefix, set: true }
}

// durationName is magpie's quotaDurationName: "5 hours", "7 days"
export function durationName(secs) {
  const s = Number(secs) || 0
  if (s > 0 && s % 86400 === 0) return `${s / 86400} days`
  if (s > 0 && s % 3600 === 0) return `${s / 3600} hours`
  return "Allowance"
}

// windowOf is one of /wham/usage's rate-limit windows as magpie's card has it
export function windowOf(w) {
  const span = Number(w?.limit_window_seconds) || 0
  const out = { name: durationName(span), used: Number(w?.used_percent) || 0, resetSecs: Number(w?.reset_after_seconds) || 0, span }
  if (Number(w?.reset_at) > 0) out.resetsAt = Number(w.reset_at) // seconds; the host reads them so
  return out
}

// creditsOf is what is left of the credits the account bought, as the
// native card words it ("1234.5 credits"), "" with none or unlimited
export function creditsOf(c) {
  if (!c || !c.has_credits || c.unlimited) return ""
  const n = Number(String(c.balance ?? "").trim())
  if (!Number.isFinite(n) || n <= 0) return ""
  return `${compact(Math.round(n * 100) / 100)} credits`
}

// compact is magpie's compactNumber: a whole number as it is, else to two places
function compact(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

// futureTime is t when it names a time still to come, as codexUntil keeps
// only a plan paid until later
function futureTime(t, now = Date.now()) {
  if (t === null || t === undefined || t === "") return undefined
  const d = new Date(typeof t === "number" && t < 1e11 ? t * 1000 : t)
  return isNaN(d) || d.getTime() <= now ? undefined : d.toISOString()
}

// resetsOf are the rate-limit resets the account holds: the count usage
// gave, and when they run out, asked best effort as the native card does
async function resetsOf(client, a, count) {
  if (!(count > 0)) return undefined
  const out = { count }
  try {
    const r = await client.apiCall(a.authIndex, RESETS_URL, { timeout: RESETS_TIMEOUT, header: accountHeader(a) })
    const each = (Array.isArray(r.json?.credits) ? r.json.credits : [])
      .filter((c) => c?.status === "available" && c.id)
      .map((c) => ({ until: c.expires_at ?? undefined }))
      .sort((x, y) => (x.until ? Date.parse(x.until) : Infinity) - (y.until ? Date.parse(y.until) : Infinity))
    if (r.status >= 200 && r.status < 300) {
      if (each[0]?.until) out.until = each[0].until
      if (each.length === count) out.each = each
    }
  } catch {}
  return out
}

function accountHeader(a) {
  return a.accountId ? { "Chatgpt-Account-Id": a.accountId } : {}
}

function upstreamError(r) {
  const j = r.json
  const why = str(j?.error?.message, j?.detail?.message, typeof j?.detail === "string" ? j.detail : "", j?.message, typeof j?.error === "string" ? j.error : "")
  if (r.status === 401 || r.status === 403) {
    return new CpaError(`chatgpt.com 拒绝了这个 Codex 账号的令牌（HTTP ${r.status}），请在 CPA 里重新登录它${why ? "：" + why : ""}`, "upstream", r.status)
  }
  return new CpaError(`chatgpt.com 返回 HTTP ${r.status}${why ? "：" + why : ""}`, "upstream", r.status)
}

// codexUsage is one Codex account's allowance, as magpie's auth.usage takes it
export async function codexUsage(client, a, now = Date.now()) {
  const r = await client.apiCall(a.authIndex, USAGE_URL, { header: accountHeader(a) })
  if (r.status < 200 || r.status >= 300) throw upstreamError(r)
  const d = r.json
  if (!d || typeof d !== "object") throw new CpaError("chatgpt.com 返回的额度不是 JSON")
  const windows = []
  if (d.rate_limit?.primary_window) windows.push(windowOf(d.rate_limit.primary_window))
  if (d.rate_limit?.secondary_window) windows.push(windowOf(d.rate_limit.secondary_window))
  const out = { plan: str(d.plan_type, a.plan), user: labelOf(a), balance: creditsOf(d.credits), windows }
  const until = futureTime(a.until, now)
  if (until) out.until = until
  const resets = await resetsOf(client, a, Number(d.rate_limit_reset_credits?.available_count) || 0)
  if (resets) out.resets = resets
  return out
}

// allUsage is every Codex account CPA has on, on one card: each account's
// windows under its name. They are set aside, since one account used up
// doesn't stop CPA, which goes on with the next.
export async function allUsage(client, accounts, now = Date.now()) {
  const on = accounts.filter((a) => !a.disabled)
  const results = await pool(on, PARALLEL, (a) => codexUsage(client, a, now).then((u) => ({ a, u }), (e) => ({ a, e })))
  const windows = []
  const plans = new Set()
  for (const { a, u, e } of results) {
    const who = labelOf(a)
    if (e) {
      windows.push({ name: who, display: `读取失败：${e.message}`, aside: true })
      continue
    }
    if (u.plan) plans.add(u.plan)
    for (const w of u.windows) windows.push({ ...w, name: `${who} · ${w.name}`, aside: true })
  }
  const off = accounts.length - on.length
  return {
    plan: `${on.length} 个 Codex 账号${off ? `（另有 ${off} 个已停用）` : ""}${plans.size ? " · " + [...plans].join("/") : ""}`,
    user: new URL(client.base).host,
    windows,
  }
}

export const NPM = "@ai-sdk/openai" // OpenAI's Responses, which Codex speaks

// modelOf is one of the credential's models as the plugin host lists it,
// from CPA's definition of it where CPA has one. Every Codex model CPA
// knows serves Fast (service_tier "priority", codex_client_models.json).
export function modelOf(providerID, id, def, url) {
  const levels = Array.isArray(def?.thinking?.levels) ? def.thinking.levels : []
  const inputs = Array.isArray(def?.supportedInputModalities) ? def.supportedInputModalities : ["text", "image"]
  return {
    id,
    providerID,
    name: str(def?.display_name, def?.name, id),
    api: { id, url, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // 0 leaves the window to magpie's catalog
    limit: { context: Number(def?.context_length) || 0, output: Number(def?.max_completion_tokens) || 0 },
    capabilities: {
      temperature: false,
      reasoning: levels.length > 0 || !def,
      attachment: inputs.includes("image"),
      toolcall: true,
      input: { text: true, image: inputs.includes("image"), audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: Object.fromEntries(levels.map((l) => [l, { reasoningEffort: l }])),
    serviceTiers: ["priority"],
  }
}

// Inference, including hosted web_search, uses prefix/model to pin the
// credential. CPA's standalone search endpoint expects the bare model ID.
export function withPrefix(text, prefix, { standaloneSearch = false } = {}) {
  if (!prefix || !text) return text
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object" || typeof body.model !== "string" || !body.model) return text
  const tag = prefix + "/"
  if (standaloneSearch) {
    if (!body.model.startsWith(tag)) return text
    body.model = body.model.slice(tag.length)
  } else {
    if (body.model.startsWith(tag)) return text
    body.model = tag + body.model
  }
  return JSON.stringify(body)
}

// headers a relayed request doesn't carry on: the hop's own, magpie's,
// and the sign-in, which is CPA's API key here
const DROPPED = new Set(["authorization", "x-api-key", "cookie", "proxy-authorization", "content-length", "host", "connection",
  "transfer-encoding", "upgrade", "te", "trailer", "proxy-connection", "keep-alive"])

// A turn goes to CPA zstd-compressed, as Codex's own client sends it to
// chatgpt.com (level 3, codex-rs http-client request.rs) and magpie its
// own Codex accounts' turns: a long session's turn is hundreds of KB of
// JSON, and the leg to CPA (the user's uplink, a proxy, Cloudflare) is the
// slow one. CPA reads zstd on /responses and /responses/compact
// (handlers.ReadRequestBody). A small body goes plain, as does every body
// on a runtime without zstd (Node before 22.15).
const zstd = typeof zlib.zstdCompress === "function" ? promisify(zlib.zstdCompress) : null
const ZSTD_LEVEL = zlib.constants?.ZSTD_c_compressionLevel
const ZSTD_MIN = 8 << 10
const ZSTD_PATHS = ["/v1/responses", "/v1/responses/compact"]
// what a CPA that can't read zstd answers it: it reads the bytes as JSON
const ZSTD_REFUSED = new Set([400, 415, 422])
// the CPAs that refused a zstd body and took it plain, sent plain since
const plainOnly = new Set()

async function zstdOf(base, endpoint, text) {
  if (!zstd || plainOnly.has(base) || Buffer.byteLength(text) < ZSTD_MIN) return null
  if (!ZSTD_PATHS.includes(endpoint)) return null
  try {
    return await zstd(text, ZSTD_LEVEL === undefined ? {} : { params: { [ZSTD_LEVEL]: 3 } })
  } catch {
    return null
  }
}

// relay forwards the gateway's request and streams CPA's response back.
export async function relay({ base, prefix, apiKey, fetchImpl = fetch }, input, init) {
  const req = new Request(input, init)
  const to = new URL(req.url)
  const baseURL = new URL(base)
  if (to.origin !== baseURL.origin || to.username || to.password) throw new CpaError(`不会把请求发到 CPA 以外的地方：${to.origin}`)
  const headers = new Headers(req.headers)
  for (const k of [...headers.keys()]) if (DROPPED.has(k) || k.startsWith("x-magpie-")) headers.delete(k)
  if (apiKey) headers.set("Authorization", "Bearer " + apiKey)
  let body, packed
  if (req.method !== "GET" && req.method !== "HEAD" && req.body) {
    if (headers.has("content-encoding")) {
      // An encoded body can't be read for its model.
      body = await req.arrayBuffer()
    } else {
      const basePath = baseURL.pathname.replace(/\/+$/, "")
      const endpoint = to.pathname.startsWith(basePath + "/") ? to.pathname.slice(basePath.length) : ""
      const standaloneSearch = req.method === "POST" && endpoint.replace(/\/$/, "") === "/v1/alpha/search"
      body = withPrefix(await req.text(), prefix, { standaloneSearch })
      packed = await zstdOf(base, endpoint, body)
    }
  }
  const send = (b, encoding) => {
    const h = new Headers(headers)
    if (encoding) h.set("Content-Encoding", encoding)
    return fetchImpl(to, { method: req.method, headers: h, body: b, signal: req.signal, redirect: "error" })
  }
  let res = await (packed ? send(packed, "zstd") : send(body))
  if (packed && ZSTD_REFUSED.has(res.status)) {
    // a CPA from before zstd: the turn again plain, and every turn after it
    // when plain is taken
    await res.body?.cancel().catch(() => {})
    res = await send(body)
    if (!ZSTD_REFUSED.has(res.status)) plainOnly.add(base)
  }
  const out = new Headers(res.headers)
  // fetch decoded the body; the wire's encoding and length no longer hold
  out.delete("content-encoding")
  out.delete("content-length")
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
}

async function pool(items, n, fn) {
  const out = new Array(items.length)
  let next = 0
  const work = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, work))
  return out
}
