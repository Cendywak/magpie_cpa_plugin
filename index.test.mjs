import { test, before, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import zlib from "node:zlib"
import { CpaCodexPlugin } from "./index.mjs"
import { baseOf, durationName, creditsOf, prefixIn, bareIDs, prefixFor, withPrefix, relay } from "./cpa.mjs"

const KEY = "mgmt-secret"
const API_KEYS = ["sk-client-one-1111", "sk-client-two-2222"]
const NOW = Math.floor(Date.now() / 1000)
const UNTIL = new Date(Date.now() + 20 * 86400e3).toISOString()

// CPA's GET /v0/management/auth-files, as buildAuthFileEntryLocked writes it
const FILES = [
  { id: "codex-alice.json", auth_index: "a1b2", name: "codex-alice.json", type: "codex", provider: "codex", email: "alice@example.com", disabled: false,
    id_token: { chatgpt_account_id: "acct-alice", plan_type: "plus", chatgpt_subscription_active_until: UNTIL } },
  { id: "codex-bob.json", auth_index: "c3d4", name: "codex-bob.json", type: "codex", provider: "codex", email: "bob@example.com", disabled: false,
    id_token: { chatgpt_account_id: "acct-bob", plan_type: "pro" } },
  { id: "codex-off.json", auth_index: "e5f6", name: "codex-off.json", type: "codex", provider: "codex", email: "off@example.com", disabled: true, id_token: {} },
  { id: "claude-x.json", auth_index: "zz", name: "claude-x.json", type: "claude", provider: "claude", email: "x@example.com" },
]
const MODELS = ["gpt-6.1-sol", "gpt-5.5"]
// GET /v0/management/model-definitions/codex (models.json's codex-pro)
const DEFS = [
  { id: "gpt-6.1-sol", display_name: "GPT 6.1 Sol", context_length: 272000, max_completion_tokens: 128000,
    thinking: { levels: ["low", "medium", "high", "xhigh", "max"] }, supportedInputModalities: ["text", "image"] },
]

// chatgpt.com/backend-api/wham/usage, per account
const USAGE = {
  "acct-alice": {
    plan_type: "plus",
    rate_limit: {
      allowed: true,
      primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: NOW + 3600 },
      secondary_window: { used_percent: 7.5, limit_window_seconds: 604800, reset_after_seconds: 86400, reset_at: NOW + 86400 },
    },
    credits: { has_credits: true, unlimited: false, balance: "1234.567" },
    rate_limit_reset_credits: { available_count: 2 },
  },
  "acct-bob": { status: 401, body: { error: { message: "token expired" } } },
}

let cpa // the fake CPA's state, fresh for each test
const calls = []
let server, url

beforeEach(() => {
  cpa = { prefixes: { "codex-bob.json": "bob" }, force: false, apiKeys: [...API_KEYS], patched: [], relayed: [] }
  calls.length = 0
})

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const wire = Buffer.concat(chunks)
      // as CPA's handlers.ReadRequestBody reads it
      const raw = (req.headers["content-encoding"] === "zstd" ? zlib.zstdDecompressSync(wire) : wire).toString()
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
      }
      const u = new URL(req.url, "http://x")
      if (u.pathname.startsWith("/v1/")) {
        if (cpa.apiKeys.length && !cpa.apiKeys.includes((req.headers.authorization ?? "").replace("Bearer ", ""))) return send(401, { error: "bad api key" })
        cpa.relayed.push({ path: u.pathname, headers: req.headers, body: JSON.parse(raw), wire: wire.length, size: raw.length })
        return send(200, { id: "resp_1", model: "gpt-6.1-sol", output: [] })
      }
      if (req.headers.authorization !== "Bearer " + KEY) return send(401, { error: "invalid management key" })
      const route = req.method + " " + u.pathname
      if (route === "GET /v0/management/auth-files") return send(200, { files: FILES })
      if (route === "GET /v0/management/auth-files/models") {
        const p = cpa.prefixes[u.searchParams.get("name")]
        return send(200, { models: MODELS.flatMap((id) => (p ? [id, `${p}/${id}`] : [id])).map((id) => ({ id })) })
      }
      if (route === "GET /v0/management/model-definitions/codex") return send(200, { channel: "codex", models: DEFS })
      if (route === "GET /v0/management/api-keys") return send(200, { "api-keys": cpa.apiKeys })
      if (route === "GET /v0/management/force-model-prefix") return send(200, { "force-model-prefix": cpa.force })
      if (route === "PATCH /v0/management/auth-files/fields") {
        const b = JSON.parse(raw)
        cpa.patched.push(b)
        cpa.prefixes[b.name] = b.prefix
        return send(200, { status: "ok" })
      }
      if (route === "POST /v0/management/api-call") {
        const b = JSON.parse(raw)
        calls.push(b)
        const acct = b.header["Chatgpt-Account-Id"]
        if (b.url.endsWith("/wham/rate-limit-reset-credits")) {
          return send(200, { status_code: 200, header: {}, body: JSON.stringify({ available_count: 2, credits: [
            { id: "r2", status: "available", expires_at: "2027-03-01T00:00:00Z" },
            { id: "r1", status: "available", expires_at: "2027-01-01T00:00:00Z" },
            { id: "r0", status: "redeemed", expires_at: "2026-01-01T00:00:00Z" },
          ] }) })
        }
        const usage = USAGE[acct]
        if (!usage) return send(200, { status_code: 404, header: {}, body: "{}" })
        if (usage.status) return send(200, { status_code: usage.status, header: {}, body: JSON.stringify(usage.body) })
        return send(200, { status_code: 200, header: {}, body: JSON.stringify(usage) })
      }
      send(404, { error: "not found" })
    })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  url = `http://127.0.0.1:${server.address().port}`
})

after(() => server.close())

async function plugin() {
  return CpaCodexPlugin({})
}

// the sign-in as magpie's host keeps it: the answers, then the result's
// metadata over them, as JSON
async function signIn(hooks, account, extra = {}) {
  const inputs = { url: url + "/management.html", managementKey: KEY, account, ...extra }
  const r = await hooks.auth.methods[0].authorize(inputs)
  assert.equal(r.type, "success", r.error)
  const auth = JSON.parse(JSON.stringify({ type: "api", key: r.key, metadata: { ...inputs, ...r.metadata } }))
  return { auth, getAuth: async () => auth }
}

test("baseOf takes the address as typed", () => {
  assert.equal(baseOf("127.0.0.1:8317"), "http://127.0.0.1:8317")
  assert.equal(baseOf("http://h:8317/"), "http://h:8317")
  assert.equal(baseOf("https://cpa.example.com/management.html"), "https://cpa.example.com")
  assert.equal(baseOf("https://cpa.example.com/v0/management/"), "https://cpa.example.com")
  assert.equal(baseOf("https://x.com/cpa/v1"), "https://x.com/cpa")
  assert.throws(() => baseOf(""))
  assert.throws(() => baseOf("http://u:p@h"))
})

test("window names and credits are magpie's own", () => {
  assert.equal(durationName(18000), "5 hours")
  assert.equal(durationName(604800), "7 days")
  assert.equal(durationName(0), "Allowance")
  assert.equal(creditsOf({ has_credits: true, balance: "1234.567" }), "1234.57 credits")
  assert.equal(creditsOf({ has_credits: true, balance: "50" }), "50 credits")
  assert.equal(creditsOf({ has_credits: true, unlimited: true, balance: "50" }), "")
  assert.equal(creditsOf({ has_credits: true, balance: "0" }), "")
})

test("prefixes: read off the model ids, made from the email, kept apart", () => {
  assert.equal(prefixIn(["gpt-5.5", "bob/gpt-5.5"]), "bob")
  assert.equal(prefixIn(["gpt-5.5"]), "")
  assert.deepEqual(bareIDs(["gpt-5.5", "bob/gpt-5.5", "gpt-6"], "bob"), ["gpt-5.5", "gpt-6"])
  assert.equal(prefixFor({ email: "Alice.Smith+x@example.com", name: "a.json" }, new Set()), "alice-smith-x")
  assert.equal(prefixFor({ email: "alice@a.com", name: "a.json" }, new Set(["alice", "alice-2"])), "alice-3")
  assert.equal(prefixFor({ email: "", name: "codex-123.json" }, new Set()), "codex-123")
  assert.equal(withPrefix('{"model":"gpt-5.5","input":[]}', "alice"), '{"model":"alice/gpt-5.5","input":[]}')
  assert.equal(withPrefix('{"model":"alice/gpt-5.5"}', "alice"), '{"model":"alice/gpt-5.5"}')
  assert.equal(withPrefix("not json", "alice"), "not json")
  assert.equal(withPrefix('{"input":[]}', "alice"), '{"input":[]}')
})

test("the sign-in asks the address, the key, the account, then which API key", async () => {
  const m = (await plugin()).auth.methods[0]
  assert.equal(m.type, "api")
  assert.equal(m.keyless, true)
  assert.equal((await m.ask({})).key, "url")
  const q2 = await m.ask({ url })
  assert.equal(q2.key, "managementKey")
  assert.equal(q2.type, "password")
  const q3 = await m.ask({ url, managementKey: KEY })
  assert.equal(q3.type, "select")
  assert.deepEqual(q3.options.map((o) => o.value), ["codex-alice.json", "codex-bob.json", "codex-off.json", "*"])
  assert.equal(q3.options[0].label, "alice@example.com")
  assert.match(q3.options[2].hint, /已停用/)
  assert.equal(q3.options[3].hint, "2 个启用中")
  const q4 = await m.ask({ url, managementKey: KEY, account: "codex-alice.json" })
  assert.equal(q4.key, "apiKey")
  assert.deepEqual(q4.options.map((o) => o.value), ["#0", "#1"])
  assert.ok(q4.options.every((o, i) => !o.label.includes(API_KEYS[i])), "keys are shown masked")
  assert.equal(await m.ask({ url, managementKey: KEY, account: "codex-alice.json", apiKey: "#1" }), null)
  assert.equal(await m.ask({ url, managementKey: KEY, account: "*" }), null)
  cpa.apiKeys = ["only-one-key-0000"]
  assert.equal(await m.ask({ url, managementKey: KEY, account: "codex-alice.json" }), null)
  cpa.apiKeys = []
  assert.equal((await m.ask({ url, managementKey: KEY, account: "codex-alice.json" })).type, "password")
  await assert.rejects(m.ask({ url, managementKey: "wrong" }), /拒绝了管理密钥/)
})

test("signing in to an account gives its credential a prefix in CPA", async () => {
  const hooks = await plugin()
  const { auth } = await signIn(hooks, "codex-alice.json", { apiKey: "#1" })
  assert.deepEqual(cpa.patched, [{ name: "codex-alice.json", prefix: "alice" }])
  assert.equal(auth.key, KEY)
  assert.equal(auth.metadata.prefix, "alice")
  assert.equal(auth.metadata.apiKey, API_KEYS[1])
  assert.equal(auth.metadata.email, "alice@example.com")
  assert.equal("managementKey" in auth.metadata, false)
})

test("a credential with a prefix already keeps it", async () => {
  const { auth } = await signIn(await plugin(), "codex-bob.json")
  assert.deepEqual(cpa.patched, [])
  assert.equal(auth.metadata.prefix, "bob")
  assert.equal(auth.metadata.apiKey, API_KEYS[0])
})

test("with force-model-prefix on, no prefix is set and the sign-in says why", async () => {
  cpa.force = true
  const r = await (await plugin()).auth.methods[0].authorize({ url, managementKey: KEY, account: "codex-alice.json" })
  assert.equal(r.type, "failed")
  assert.match(r.error, /force-model-prefix/)
  assert.deepEqual(cpa.patched, [])
})

test("the all-accounts card sets no prefix", async () => {
  const { auth } = await signIn(await plugin(), "*")
  assert.deepEqual(cpa.patched, [])
  assert.equal(auth.metadata.prefix, undefined)
  assert.deepEqual(await (await plugin()).auth.loader(async () => auth), {})
})

test("an account's models are its credential's, bare, with CPA's definitions", async () => {
  const hooks = await plugin()
  const { auth } = await signIn(hooks, "codex-bob.json")
  const ms = await hooks.provider.models({}, { auth })
  assert.deepEqual(Object.keys(ms), ["gpt-6.1-sol", "gpt-5.5"])
  const sol = ms["gpt-6.1-sol"]
  assert.equal(sol.name, "GPT 6.1 Sol")
  assert.deepEqual(sol.api, { id: "gpt-6.1-sol", url: url + "/v1", npm: "@ai-sdk/openai" })
  assert.deepEqual(sol.limit, { context: 272000, output: 128000 })
  assert.deepEqual(Object.keys(sol.variants), ["low", "medium", "high", "xhigh", "max"])
  assert.equal(sol.capabilities.reasoning, true)
  assert.equal(sol.capabilities.input.image, true)
  assert.deepEqual(sol.serviceTiers, ["priority"])
  // one CPA has no definition of: magpie's catalog fills in its window
  assert.deepEqual(ms["gpt-5.5"].limit, { context: 0, output: 0 })
  const all = await signIn(hooks, "*")
  assert.deepEqual(await hooks.provider.models({}, { auth: all.auth }), {})
})

test("a request goes to CPA pinned to the account, with CPA's API key", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "codex-alice.json", { apiKey: "#1" })
  const o = await hooks.auth.loader(getAuth)
  assert.equal(o.baseURL, url + "/v1")
  const res = await o.fetch(o.baseURL + "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer cpa", "x-magpie-work-dir": "x" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "high" }, service_tier: "priority" }),
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).model, "gpt-6.1-sol")
  const [r] = cpa.relayed
  assert.equal(r.path, "/v1/responses")
  assert.equal(r.body.model, "alice/gpt-6.1-sol")
  assert.deepEqual(r.body.reasoning, { effort: "high" })
  assert.equal(r.body.service_tier, "priority")
  assert.equal(r.headers.authorization, "Bearer " + API_KEYS[1])
  assert.equal(r.headers["x-magpie-work-dir"], undefined)
  // a small turn isn't worth compressing
  assert.equal(r.headers["content-encoding"], undefined)
  await assert.rejects(o.fetch("https://evil.example.com/v1/responses", { method: "POST", body: "{}" }), /不会把请求发到 CPA 以外/)
})

test("Responses keeps the account, hosted search tool, prior calls and upstream events", async () => {
  const { getAuth } = await signIn(await plugin(), "codex-bob.json")
  const model = "gpt-6.3-astra"
  const previous = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "IANA" } }
  const request = {
    model, stream: true,
    input: [previous, { role: "user", content: "Open the result" }],
    tools: [{ type: "web_search", external_web_access: true }],
    include: ["web_search_call.action.sources"],
  }
  const item = { ...previous, id: "ws_2", action: { type: "open_page", url: "https://www.iana.org/" } }
  const events = [
    { type: "response.web_search_call.completed", item_id: item.id },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { model, output: [item] } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")
  const sent = []
  const fetchImpl = async (to, init) => {
    sent.push({ url: to.href, body: JSON.parse(init.body) })
    return new Response(events, { headers: { "content-type": "text/event-stream" } })
  }
  const hooks = await CpaCodexPlugin({}, { fetchImpl })
  const o = await hooks.auth.loader(getAuth)
  const res = await o.fetch(o.baseURL + "/responses", { method: "POST", body: JSON.stringify(request) })
  assert.deepEqual(sent, [{ url: url + "/v1/responses", body: { ...request, model: `bob/${model}` } }])
  assert.equal(res.headers.get("content-type"), "text/event-stream")
  assert.equal(await res.text(), events)
})

test("standalone search keeps commands and results, stripping only the selected account prefix", async () => {
  const base = url + "/cpa"
  const model = "gpt-6.3-astra"
  const request = {
    model, id: "turn1", settings: { external_web_access: true },
    commands: {
      search_query: [{ q: "IANA example domains" }],
      open: [{ ref_id: "turn0search0" }],
      find: [{ ref_id: "turn1view0", pattern: "illustrative" }],
      click: [{ ref_id: "turn1view0", id: 6 }],
    },
  }
  const reply = { encrypted_output: "opaque", results: [{ ref_id: "turn2view0" }], output: "RFC 2606" }
  const sent = []
  const fetchImpl = async (to, init) => {
    sent.push({ url: to.href, body: JSON.parse(init.body) })
    return Response.json(reply)
  }
  const hooks = await CpaCodexPlugin({}, { fetchImpl })
  const o = await hooks.auth.loader(async () => ({ type: "api", metadata: { url: base, prefix: "bob" } }))
  for (const [path, input, expected] of [
    ["/cpa/v1/alpha/search", model, model],
    ["/cpa/v1/alpha/search/?x=1", `bob/${model}`, model],
    ["/cpa/v1/alpha/search", `other/${model}`, `other/${model}`],
    ["/cpa/v1/alpha/search/extra", model, `bob/${model}`],
    ["/other/v1/alpha/search", model, `bob/${model}`],
  ]) {
    const res = await o.fetch(url + path, { method: "POST", body: JSON.stringify({ ...request, model: input }) })
    assert.deepEqual(sent.splice(0), [{ url: url + path, body: { ...request, model: expected } }])
    assert.deepEqual(await res.json(), reply)
  }
})

// a long session's turn: its history, as Codex sends it every turn
function longTurn(model = "gpt-6.1-sol") {
  const input = Array.from({ length: 400 }, (_, i) => ({
    type: "message",
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "input_text", text: `turn ${i}: read src/app.ts and run the tests again, then tell me what failed` }],
  }))
  return JSON.stringify({ model, input, stream: true })
}

test("a long turn goes to CPA zstd-compressed, pinned all the same", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "codex-alice.json", { apiKey: "#0" })
  const o = await hooks.auth.loader(getAuth)
  for (const path of ["/responses", "/responses/compact"]) {
    const res = await o.fetch(o.baseURL + path, { method: "POST", headers: { "content-type": "application/json" }, body: longTurn() })
    assert.equal(res.status, 200)
  }
  assert.equal(cpa.relayed.length, 2)
  for (const r of cpa.relayed) {
    assert.equal(r.headers["content-encoding"], "zstd")
    assert.equal(r.body.model, "alice/gpt-6.1-sol")
    assert.equal(r.body.input.length, 400)
    assert.ok(r.wire * 5 < r.size, `${r.wire} bytes on the wire for ${r.size}`)
  }
})

test("a long body to another path goes plain", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "codex-alice.json", { apiKey: "#0" })
  const o = await hooks.auth.loader(getAuth)
  await o.fetch(o.baseURL + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: longTurn() })
  const [r] = cpa.relayed
  assert.equal(r.headers["content-encoding"], undefined)
  assert.equal(r.body.model, "alice/gpt-6.1-sol")
})

test("a CPA that can't read zstd gets the turn again plain, and plain after", async () => {
  const base = "http://old-cpa.example"
  const sent = []
  const fetchImpl = async (to, init) => {
    const zstd = init.headers.get("content-encoding") === "zstd"
    sent.push(zstd ? "zstd" : "plain")
    const raw = zstd ? zlib.zstdDecompressSync(init.body).toString() : init.body
    assert.equal(JSON.parse(raw).model, "bob/gpt-5.5")
    // a CPA from before zstd reads the compressed bytes as JSON
    return zstd ? new Response('{"error":"invalid JSON"}', { status: 400 }) : new Response("{}", { status: 200 })
  }
  const go = () => relay({ base, prefix: "bob", apiKey: "k", fetchImpl }, base + "/v1/responses", { method: "POST", body: longTurn("gpt-5.5") })
  assert.equal((await go()).status, 200)
  assert.deepEqual(sent, ["zstd", "plain"])
  assert.equal((await go()).status, 200)
  assert.deepEqual(sent, ["zstd", "plain", "plain"])
})

test("a turn CPA refuses plain too is CPA's answer, and zstd is kept", async () => {
  const base = "http://picky-cpa.example"
  const sent = []
  const fetchImpl = async (to, init) => {
    sent.push(init.headers.get("content-encoding") === "zstd" ? "zstd" : "plain")
    return new Response('{"error":"model not found"}', { status: 400 })
  }
  const go = () => relay({ base, prefix: "bob", apiKey: "k", fetchImpl }, base + "/v1/responses", { method: "POST", body: longTurn() })
  const res = await go()
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, "model not found")
  await go()
  assert.deepEqual(sent, ["zstd", "plain", "zstd", "plain"])
})

test("one account's usage is the native Codex card's", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "codex-alice.json")
  calls.length = 0
  const u = await hooks.auth.usage(getAuth)
  assert.equal(u.error, undefined)
  assert.equal(u.plan, "plus")
  // the card keeps magpie's name for the account, which its calls are logged under
  assert.equal(u.user, undefined)
  assert.equal(u.balance, "1234.57 credits")
  assert.equal(u.until, UNTIL)
  assert.equal(u.signIn, "kept")
  assert.deepEqual(u.windows, [
    { name: "5 hours", used: 42, resetSecs: 3600, span: 18000, resetsAt: NOW + 3600 },
    { name: "7 days", used: 7.5, resetSecs: 86400, span: 604800, resetsAt: NOW + 86400 },
  ])
  assert.deepEqual(u.resets, { count: 2, until: "2027-01-01T00:00:00Z", each: [{ until: "2027-01-01T00:00:00Z" }, { until: "2027-03-01T00:00:00Z" }] })
  const usage = calls.find((c) => c.url.endsWith("/wham/usage"))
  assert.equal(usage.auth_index, "a1b2")
  assert.equal(usage.method, "GET")
  assert.equal(usage.header.Authorization, "Bearer $TOKEN$")
  assert.equal(usage.header["Chatgpt-Account-Id"], "acct-alice")
})

test("a Codex token CPA can't use is said, and doesn't sign this out", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "codex-bob.json")
  const u = await hooks.auth.usage(getAuth)
  assert.match(u.error, /HTTP 401/)
  assert.match(u.error, /CPA 里重新登录/)
  assert.equal(u.signIn, "kept")
  // magpie's signInGone would mark the CPA sign-in lapsed on these words
  assert.doesNotMatch(u.error, /sign-in has (expired|lapsed)|sign in again/i)
})

test("all accounts share one card, each under its name", async () => {
  const hooks = await plugin()
  const { getAuth } = await signIn(hooks, "*")
  const u = await hooks.auth.usage(getAuth)
  assert.equal(u.error, undefined)
  assert.match(u.plan, /^2 个 Codex 账号（另有 1 个已停用）/)
  assert.equal(u.user, new URL(url).host)
  assert.deepEqual(u.windows.map((w) => w.name), ["alice@example.com · 5 hours", "alice@example.com · 7 days", "bob@example.com"])
  assert.ok(u.windows.every((w) => w.aside))
  assert.match(u.windows[2].display, /^读取失败：.*HTTP 401/)
})

test("a management key CPA turns away asks for a new sign-in", async () => {
  const u = await (await plugin()).auth.usage(async () => ({ type: "api", key: "changed", metadata: { url, account: "*" } }))
  assert.match(u.error, /拒绝了管理密钥（HTTP 401/)
  assert.equal(u.signIn, "expired")
})

test("CPA unreachable is said, the sign-in kept", async () => {
  const u = await (await plugin()).auth.usage(async () => ({ type: "api", key: KEY, metadata: { url: "http://127.0.0.1:1", account: "*" } }))
  assert.match(u.error, /连不上 CPA/)
  assert.equal(u.signIn, "kept")
})

test("config names the provider and speaks Responses", async () => {
  const cfg = {}
  await (await plugin()).config(cfg)
  assert.deepEqual(cfg.provider["cpa-codex"], { name: "CPA Codex", npm: "@ai-sdk/openai", searches: true, models: {} })
})

test("an explicit opt-out of hosted search survives the config hook", async () => {
  const cfg = { provider: { "cpa-codex": { searches: false } } }
  await (await plugin()).config(cfg)
  assert.equal(cfg.provider["cpa-codex"].searches, false)
})
