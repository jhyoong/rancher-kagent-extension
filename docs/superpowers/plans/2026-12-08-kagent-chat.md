# kagent Chat Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the spike page (`pkg/kagent`) into a usable kagent chat inside Rancher: agent picker, multi-turn chat with stop, markdown and tool steps, tool approval / `ask_user` (HITL), and shared conversation history.

**Architecture:** All logic lives in pure, unit-tested TypeScript modules under `pkg/kagent/utils/`, each a port of one portal package (`RANK-proxy-webapp/internal/...`). Vue components under `pkg/kagent/components/` only render state and call those modules; `pages/Chat.vue` orchestrates. The browser calls kagent directly through `/k8s/clusters/<id>/…/services/http:kagent-controller:8083/proxy` with the user's Rancher session (no server component), so every check the portal did server-side (limits, stale-step re-read, one reply at a time) is done in the browser.

**Tech Stack:** TypeScript, Vue 3 (Options API, as the spike), `@rancher/shell` 3.0.8 (pinned), jest 27 + babel (`yarn test`), jsdom for the markdown test, `@rancher/components` (`RcButton`, `Banner`, `LabeledInput`, `TextArea`, `Checkbox`, `Radio`).

**Spec:** [plan.md](../../../plan.md) (§ What the extension needs to implement, § Trade-offs) plus the portal source it names: `/home/thinkjh/projects/RANK-proxy-webapp/internal/{a2a,chat,history,clusters,web}` and `internal/web/static/{chat.js,markdown.js,style.css}`. Where this plan says "port X", the Go file and its `_test.go` are the behavioural spec; port the tests as jest cases.

## Global Constraints

- Rancher **>= 2.13.0 < 2.15.0**; only extension APIs available on both 2.13 and 2.14 (products, routes, components; no Table API, no `$shell`).
- `@rancher/shell` stays pinned at **3.0.8**; no new runtime dependencies. Dev dependencies only if already in `node_modules` (`@vue/test-utils`, `jest-environment-jsdom` are).
- All calls: `fetch(url, { credentials: 'include' })` with `x-api-csrf: <CSRF cookie>` on every request (even though the proxy doesn't check it today).
- **No `v-html` anywhere.** Agent text renders through `markdown.js`'s `render()` (DOM nodes only); everything else through `{{ }}`. Tool args, results, questions, reasons, titles: text only.
- Limits (from portal `config.go` / `web/chat.go`): message **8192 bytes** (UTF-8), reply total cap **30 min**, silence cap **10 min**, rejection reason **1000 bytes**, max **50** pause items, max **50** questions, task id **1–128** chars of `[A-Za-z0-9-_.:]`, conversation list max **50**, SSE event max **1 MiB** (exists), tool args display cap **8 KiB**, tool result cap **64 KiB**.
- History is shared per agent per cluster (kagent `unsecure` mode, no user id). Only open sessions whose id is a lowercase 8-4-4-4-12 UUID.
- User-facing copy is English string constants in the module that produces it (no l10n beyond the existing nav label). Where portal copy says "the portal", say "this page".
- Default target: controller `kagent` / `http:kagent-controller:8083`, default agent `kagent/k8s-agent` (`DEFAULT_TARGET` in `utils/kagent.ts`).
- Every task ends with `yarn test` and `yarn lint` passing (0 errors).

## Review Focus

1. **Silent gaps > 60s on an untuned ingress.** The lab ingress cuts the stream at 60s. Expected: the reply ends as `cut-off` with `running: true`, the page says the connection was cut, follows the stored transcript until the turn finishes, and blocks a new message meanwhile. Not a generic error, not a lost reply. Test: Task 5 `cut-off marks running`; Task 10 `follows a running transcript until it settles`.
2. **Stale decision.** The user approves in one tab after it was already decided in another tab, or after kagent moved on. Expected: the page re-reads the task, sees it no longer matches, shows the stale message and does **not** send. kagent would otherwise approve any key left out, or treat the decision as a new message. Test: Task 9 `prepareResume returns stale when task is no longer last/paused` and `when keys differ`.
3. **Stop mid-reply.** Expected: the fetch aborts, the turn shows "Stopped", and since kagent keeps running, the page follows the transcript before allowing another message in that conversation. Test: Task 5 `user stop is cancelled and running`.
4. **Session expired / no access mid-conversation.** Rancher returns 401 (logged out in another tab) or 403 (role removed). Expected: a clear message ("reload to log in" / "no kagent access"), composer disabled, no retry loop. Test: Task 5 `pre-stream 401/403/404/502/503 map to copy`; Task 8 `list maps 401/403`.
5. **Hostile agent output.** Markdown links with `javascript:` URLs, HTML in text, huge tool results. Expected: links only for `http(s)`, HTML shown as text, results truncated with the marker. Test: Task 7 ported markdown tests incl. `javascript: link is text`; Task 1 `formatResult truncates at 64 KiB on a char boundary`.

---

## File Structure

```
pkg/kagent/
  config.ts                      + route query keys
  utils/
    limits.ts          NEW  all numeric limits above + byteLen()
    tools.ts           NEW  formatArgs / formatArgsFull / formatResult / argsSummary  (port a2a/tools.go)
    pause.ts           NEW  Pause, PauseItem, Question, addPart, validTaskId, validUuid  (port a2a/pause.go, ask.go, a2a.go ValidUUID)
    decide.ts          NEW  Choice, validate, decisionBody, parseDecision, outcome  (port a2a/decide.go, ask.go)
    events.ts          MOD  A2AEvent.pause replaces .confirmation; formatResult moves to tools.ts
    transcript.ts      MOD  Turn type; TurnItem gains notice/ask/approval; tool items get summary
    kagent.ts          MOD  openStream(body) replaces sendMessageStream; getEnvelope(); AgentRef
    agents.ts          NEW  listAgents, buildAgentList  (port clusters/agents.go, rancher.ListAgents)
    check.ts           NEW  runCheck → CheckResult  (port clusters/check.go)
    reply.ts           NEW  runReply: drives one stream, timers, outcome copy  (port chat/chat.go)
    history.ts         NEW  listConversations, getTranscript, getPaused  (port history/history.go)
    normalise.ts       NEW  normalise(tasks) → Transcript  (port history/normalise.go)
    resume.ts          NEW  prepareResume: re-read + validate before deciding  (port web/chat.go decision path)
    markdown.js        NEW  vendored unchanged from portal static/markdown.js
  components/
    AgentPicker.vue    NEW
    Composer.vue       NEW  textarea, byte counter, Send / Stop
    AgentTurn.vue      NEW  one turn: user line + items
    Markdown.vue       NEW  render(parse(text)) into a ref'd element
    ToolStep.vue       NEW  collapsed name + summary; expands to args/result
    PauseCard.vue      NEW  approve/reject (+reason) per item, ask_user questions
    HistoryList.vue    NEW  conversations sidebar, grouped by day
    Diagnostics.vue    NEW  the spike's checks/stream diagnostics/event log, collapsible
  pages/Chat.vue       MOD  orchestration only
  __tests__/           one *.test.ts per utils module (+ markdown.test.ts)
```

---

### Task 1: Limits and tool formatting

**Files:**
- Create: `pkg/kagent/utils/limits.ts`, `pkg/kagent/utils/tools.ts`, `pkg/kagent/__tests__/tools.test.ts`
- Modify: `pkg/kagent/utils/events.ts` (delete `formatResult`), `pkg/kagent/utils/transcript.ts` (import from `tools.ts`), `pkg/kagent/__tests__/events.test.ts` (move `formatResult` cases)

**Interfaces:**
- Produces (`limits.ts`): `MAX_MESSAGE_BYTES = 8192`, `MAX_REPLY_MS = 30 * 60_000`, `IDLE_MS = 10 * 60_000`, `MAX_REASON_BYTES = 1000`, `MAX_PAUSE_ITEMS = 50`, `MAX_QUESTIONS = 50`, `MAX_CONVERSATIONS = 50`, `MAX_ARGS_BYTES = 8 << 10`, `MAX_RESULT_BYTES = 64 << 10`, `TRUNCATED_MARKER = '\n… (truncated)'`, `byteLen(s: string): number`.
- Produces (`tools.ts`): `formatArgs(args: unknown): string`, `formatArgsFull(args: unknown): string`, `formatResult(response: unknown): { text: string; isError: boolean }`, `argsSummary(args: unknown): string`, `truncate(s: string, maxBytes: number): string`.

- [ ] **Step 1: Write failing tests** in `tools.test.ts`, porting `a2a/tools_test.go`. Must include:

```ts
expect(formatArgs(undefined)).toBe('');
expect(formatArgs(null)).toBe('');
expect(formatArgs({ a: 1 })).toBe('{\n  "a": 1\n}');
expect(formatArgs({ s: 'x'.repeat(9000) }).endsWith(TRUNCATED_MARKER)).toBe(true);
expect(formatArgsFull({ s: 'x'.repeat(9000) }).endsWith(TRUNCATED_MARKER)).toBe(false);
expect(formatResult({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }], isError: true }))
  .toEqual({ text: 'a\nb', isError: true });
expect(formatResult({ result: 'ok' })).toEqual({ text: 'ok', isError: false });
expect(formatResult({ result: { n: 1 } }).text).toBe('{\n  "n": 1\n}');
// truncates at 64 KiB on a char boundary
const r = formatResult({ result: 'é'.repeat(40000) }).text;
expect(byteLen(r.slice(0, -TRUNCATED_MARKER.length))).toBeLessThanOrEqual(MAX_RESULT_BYTES);
expect(r).not.toContain('�');
expect(argsSummary({ ns: 'kube-system', n: 3, deep: { x: 1 }, b: true, c: 'z', d: 'w' })).toBe('kube-system, 3, z');
expect([...argsSummary({ a: 'x'.repeat(100) })].length).toBe(60);
expect(argsSummary({ a: 'x'.repeat(100) }).endsWith('…')).toBe(true);
expect(argsSummary([1, 2])).toBe('');
```

- [ ] **Step 2: Run** `yarn test tools` → FAIL (module not found).
- [ ] **Step 3: Implement** `limits.ts` and `tools.ts`. `truncate` measures UTF-8 bytes (`TextEncoder`) and cuts on a code-point boundary. `argsSummary` takes the first 3 top-level string/number values in key order; numbers via `JSON.stringify`. Move `formatResult` out of `events.ts`, add the 64 KiB cap, and update the imports in `transcript.ts` and `events.test.ts`.
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS, 0 errors.
- [ ] **Step 5: Commit** `git commit -m "Port tool formatting and limits from the portal"`

### Task 2: Pause parsing in events

**Files:**
- Create: `pkg/kagent/utils/pause.ts`, `pkg/kagent/__tests__/pause.test.ts`
- Modify: `pkg/kagent/utils/events.ts`, `pkg/kagent/__tests__/events.test.ts`, `pkg/kagent/pages/Chat.vue` (replace `.confirmation` use with `.pause`)

**Interfaces:**
- Consumes: `formatArgsFull`, `MAX_PAUSE_ITEMS` (Task 1).
- Produces (`pause.ts`):
  ```ts
  export interface Question { question: string; choices?: string[]; multiple?: boolean }
  export type ItemKind = 'tool' | 'questions';
  export interface PauseItem { key: string; confId: string; kind: ItemKind; name?: string; args?: string; questions?: Question[]; subagent?: string }
  export type Unsupported = '' | 'empty-id' | 'subagent-without-parts' | 'nested-subagent' | 'multiple-questions' | 'credential' | 'malformed' | 'duplicate-key' | 'invalid-key' | 'too-many-items';
  export class Pause { items: PauseItem[]; unsupported: Unsupported;
    addPart(meta: Record<string, unknown> | null | undefined, data: unknown): boolean;
    empty(): boolean; keys(): string[]; item(key: string): PauseItem | undefined }
  export function validTaskId(s: string): boolean;
  export function validUuid(s: string): boolean;
  export const ASK_USER_TOOL = 'ask_user';
  ```
- Produces (`events.ts`): `A2AEvent.pause?: Pause` (set when non-empty), replacing `confirmation: boolean`.

- [ ] **Step 1: Write failing tests** porting `a2a/pause_test.go` and the pause cases of `a2a/events_test.go`. Must include:
  - Direct tool confirmation: `{metadata:{adk_type:'function_call', adk_is_long_running:true}, data:{id:'c1', name:'adk_request_confirmation', args:{originalFunctionCall:{id:'t1', name:'delete_pod', args:{name:'x'}}}}}` → `items == [{key:'t1', confId:'c1', kind:'tool', name:'delete_pod', args:'{\n  "name": "x"\n}', subagent:''}]`, `unsupported == ''`.
  - `kagent_is_long_running` is accepted too. A part without `is_long_running: true` returns `false` and adds nothing.
  - `ask_user` original call → `kind:'questions'`, `questions` copied, no `args`.
  - `hitl_parts` with `subagent_name:'sub'` → one item per part, each `subagent:'sub'`; a part name containing `__NS__` → `nested-subagent`.
  - `payload.task_id` set with no `hitl_parts` → `subagent-without-parts`.
  - The same `confId` twice → one item, and `addPart` still returns `true`.
  - `adk_request_credential` → `credential`, which wins over any other reason. Unparseable data → `malformed`.
  - Precedence `empty-id` > `duplicate-key` > `invalid-key` > `too-many-items` (51 items) > `subagent-without-parts` > `nested-subagent` > `multiple-questions`.
  - `validTaskId('a'.repeat(128)) === true`, `validTaskId('a'.repeat(129)) === false`, `validTaskId('a b') === false`; `validUuid('0f8fad5b-d9cb-469f-a165-70867728950e') === true`, uppercase → `false`.
  - `parseEvent` of an input-required status-update carrying the part above → `ev.pause.items.length === 1`; an event without one has `ev.pause === undefined`.
- [ ] **Step 2: Run** `yarn test pause events` → FAIL.
- [ ] **Step 3: Implement** `pause.ts` per `a2a/pause.go`. Read metadata as `adk_<key>` first, then `kagent_<key>`. In `parseEvent`, feed each data part to a `Pause` and set `ev.pause` when `!pause.empty()`. Keep `CONFIRMATION_CALL` and remove the `confirmation` field. Update `Chat.vue`'s banner condition to `ev.pause`.
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Parse HITL pauses from A2A events"`

### Task 3: Decisions

**Files:**
- Create: `pkg/kagent/utils/decide.ts`, `pkg/kagent/__tests__/decide.test.ts`

**Interfaces:**
- Consumes: `Pause`, `PauseItem` (Task 2); `newId` (`kagent.ts`).
- Produces:
  ```ts
  export interface Choice { approve: boolean; reason?: string }
  export type DecideError = 'unsupported' | 'keys-mismatch' | 'answers-mismatch' | 'answers-and-reject';
  export function validate(p: Pause, choices: Record<string, Choice>, answers: string[][] | null): DecideError | null;
  export function decisionBody(contextId: string, taskId: string, p: Pause, choices: Record<string, Choice>, answers: string[][] | null): object; // JSON-RPC message/stream body
  export interface Decision { type: string; answers?: string[][]; decisions?: Record<string, string>; reasons?: Record<string, string>; reason?: string }
  export function parseDecision(data: unknown): Decision | null;
  export function outcome(d: Decision, key: string): { approved: boolean; reason: string };
  export const RESUME_TEXT = 'Answered questions', BATCH_TEXT = 'Decided tool approvals';
  ```

- [ ] **Step 1: Write failing tests** porting `a2a/decide_test.go` and `a2a/ask_test.go`. Must include:
  - `validate`: unsupported pause → `'unsupported'`; missing or extra key → `'keys-mismatch'`; an approved questions item with an answer count ≠ question count → `'answers-mismatch'`; answers with no approved questions item → `'answers-mismatch'`; answers plus a rejected tool → `'answers-and-reject'`; valid → `null`.
  - `decisionBody` with answers: `params.message` is `{kind:'message', contextId, taskId, role:'user', parts:[{kind:'data', metadata:{}, data:{decision_type:'approve', ask_user_answers:[{answer:['a']}]}}, {kind:'text', text:'Answered questions'}]}`, with `method:'message/stream'`, `jsonrpc:'2.0'`.
  - `decisionBody` batch: `data == {decision_type:'batch', decisions:{t1:'approve', t2:'reject'}, rejection_reasons:{t2:'no'}}` with text `'Decided tool approvals'`. With no reasons, the `rejection_reasons` key is absent. A reason on an approved item is dropped.
  - `parseDecision({foo:1}) === null`; `outcome` for `reject` → `{approved:false, reason}`; for `batch` with a missing key → approved.
- [ ] **Step 2: Run** `yarn test decide` → FAIL.
- [ ] **Step 3: Implement** per `a2a/decide.go` + `ask.go` (`decisionRequest`).
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Port HITL decision building and validation"`

### Task 4: kagent client: stream body, envelope, agents, access check

**Files:**
- Create: `pkg/kagent/utils/agents.ts`, `pkg/kagent/utils/check.ts`, `pkg/kagent/__tests__/agents.test.ts`, `pkg/kagent/__tests__/check.test.ts`, `pkg/kagent/__tests__/fetchMock.ts` (test helper: queue of `{status, body, headers}` responses, records requests)
- Modify: `pkg/kagent/utils/kagent.ts`, `pkg/kagent/__tests__/kagent.test.ts`, `pkg/kagent/pages/Chat.vue` (call sites)

**Interfaces:**
- Produces (`kagent.ts`):
  ```ts
  export interface AgentRef { namespace: string; name: string }
  export function refString(a: AgentRef): string;               // "ns/name"
  export function parseRef(s: string): AgentRef | null;          // valid k8s names only
  export function validRef(a: AgentRef): boolean;                // ns: DNS-1123 label; name: DNS-1123 subdomain
  export function openStream(t: KagentTarget, csrf: string, body: object, signal?: AbortSignal): Promise<StreamOpen>; // replaces sendMessageStream
  export function getEnvelope<T>(t: KagentTarget, path: string, csrf: string): Promise<T>; // GET {proxyBase}{path}; unwraps {error,data,message}; error:true → throws KagentError(message)
  export class KagentError extends Error {}
  ```
  `streamBody(req)` stays and is passed to `openStream`. `HttpError` stays (status, body, url).
- Produces (`agents.ts`): `interface AgentOption { ref: AgentRef; description: string }`; `listAgents(t, csrf): Promise<{ namespace: string; name: string; description: string; ready: boolean }[]>` (`GET /api/agents`; `ready = deploymentReady && accepted`; entries without ns/name dropped); `buildAgentList(live: AgentOption[] | null, current: AgentRef, def: AgentRef): AgentOption[]` (default first with its description, then the rest sorted by `ns/name`, deduped, invalid refs dropped, current always present).
- Produces (`check.ts`):
  ```ts
  export type Outcome = 'ready' | 'no-access' | 'not-installed' | 'agent-not-found' | 'not-running' | 'unreachable' | 'denied' | 'expired' | 'bad-card' | 'unexpected' | 'check-failed';
  export interface CheckResult { outcome: Outcome; message: string; card?: { name: string; version: string; streaming: boolean }; ssarMs?: number; cardMs?: number; detail?: string }
  export function runCheck(t: KagentTarget, csrf: string, isDefaultAgent: boolean): Promise<CheckResult>;
  export const EXPIRED_MSG = 'Your Rancher session has expired. Reload the page to log in again.';
  ```

- [ ] **Step 1: Write failing tests.** `agents.test.ts` ports `clusters/agents_test.go` (`Live`, `DefaultAndCurrentAlwaysOffered`, `EmptyLiveListIsNotFallback`; with `live === null`, only default + current) and checks the `/api/agents` parse with `deploymentReady:false` → `ready:false`. `check.test.ts` ports `clusters/check_test.go`: SSAR `allowed:false` → `no-access` / "You don't have kagent access on this cluster"; SSAR 401 → `expired` / `EXPIRED_MSG`; SSAR 500 → `check-failed`; card 404 → `not-installed`; card 404 with body `Agent kagent/x not found` and `isDefaultAgent=false` → `agent-not-found`; 503 → `not-running`; 502 → `unreachable`; 403 → `denied`; 418 → `unexpected` / "Unexpected response (HTTP 418)"; card JSON without `name` → `bad-card`; 200 → `ready` with the card. `kagent.test.ts`: `getEnvelope` unwraps `data` and throws `KagentError` on `error:true`; `openStream` sends `x-api-csrf`, `Accept: text/event-stream` and the given body; `parseRef('kagent/k8s-agent')` ok, `parseRef('Bad/x')` → `null`.
- [ ] **Step 2: Run** `yarn test agents check kagent` → FAIL.
- [ ] **Step 3: Implement.** `runCheck` uses the existing `canProxy` + `getAgentCard`, so a successful SSAR means the card fetch runs. The test helper replaces `global.fetch` per test.
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Add agent list, access check and envelope helpers"`

### Task 5: Reply driver

**Files:**
- Create: `pkg/kagent/utils/reply.ts`, `pkg/kagent/__tests__/reply.test.ts`
- Modify: `pkg/kagent/utils/transcript.ts`, `pkg/kagent/__tests__/transcript.test.ts`

**Interfaces:**
- Consumes: `openStream`, `StreamOpen`, `StreamItem`, `HttpError`, `EXPIRED_MSG` (Task 4); `Pause` (Task 2); `formatArgs`, `argsSummary` (Task 1); `IDLE_MS`, `MAX_REPLY_MS`.
- Produces (`transcript.ts`):
  ```ts
  export interface ToolItem { type: 'tool'; id: string; name: string; args: string; summary: string; result?: string; isError?: boolean }
  export interface NoticeItem { type: 'notice'; text: string }
  export interface AskItem { type: 'ask'; questions: Question[]; answers?: string[][]; skipped: boolean; subagent: string }
  export interface ApprovalItem { type: 'approval'; name: string; args: string; subagent: string; approved: boolean; reason: string }
  export type TurnItem = TextItem | ToolItem | NoticeItem | AskItem | ApprovalItem;
  export interface Turn { user: string; items: TurnItem[]; state: string }
  // applyEvent(items, ev) unchanged in signature; tool items now use formatArgs + argsSummary
  ```
- Produces (`reply.ts`):
  ```ts
  export type ReplyResult = 'completed' | 'input-required' | 'error' | 'failed' | 'cut-off' | 'idle-timeout' | 'timeout' | 'unexpected' | 'cancelled' | 'expired' | 'no-access' | 'not-installed' | 'not-running' | 'unreachable';
  export interface ReplyOutcome { result: ReplyResult; state: string; taskId: string; pause?: Pause; error?: string; running: boolean;
    diag: { status: number; headersMs: number; firstEventMs: number; totalMs: number; events: number; longestGapMs: number } }
  export interface ReplyOptions { signal: AbortSignal; onChange: () => void; onItem?: (it: StreamItem) => void; idleMs?: number; maxMs?: number }
  export function runReply(open: (signal: AbortSignal) => Promise<StreamOpen>, turn: Turn, opts: ReplyOptions): Promise<ReplyOutcome>;
  ```
  Error copy (portal `chat.go`, with "portal" → "this page"): 401 `EXPIRED_MSG`; 403 "You don't have kagent access on this cluster"; 404 "kagent or the agent isn't installed on this cluster"; 503 "kagent is installed but not running"; 502 "Cluster unreachable through Rancher"; other status "Unexpected response from the cluster. Try again, or contact your platform team."; cut-off "The connection to the agent was cut before the reply finished"; idle "No response from the agent for 10 minutes, so the reply was stopped"; total "The reply took longer than 30 minutes and was stopped"; bad event "Unexpected event from the agent"; agent error "Agent error: " + first 300 chars; failed/rejected "The agent reported the task failed"; input-required with no pause "The agent is waiting on something this page can't show. Open it in kagent's UI."; cancelled: no error. Instead push `{type:'notice', text:'Stopped.'}`.

- [ ] **Step 1: Write failing tests** porting the relevant `chat/chat_test.go` cases. Use a fake `open` that returns a `StreamOpen` whose `items` generator yields scripted events (or throws / hangs), and jest fake timers. Must include:
  - `completed`: status-update with `final:true, state:'completed'` → `result:'completed', running:false`, turn items are the folded text.
  - `input-required with pause`: a pause in a `working` update and again in the final `input-required` → `result:'input-required'`, `pause.items.length === 1` (the last one kept).
  - `input-required without pause` → `result:'error'` with the can't-show copy.
  - `failed` and `rejected` states → `result:'failed'`.
  - JSON-RPC error event → `error === 'Agent error: ' + msg.slice(0,300)`.
  - `cut-off marks running`: generator ends with no final event → `result:'cut-off', running:true`.
  - `idle-timeout`: the generator hangs and timers advance `idleMs` → `result:'idle-timeout', running:true`, and the signal passed to `open` is aborted.
  - `timeout`: events every 1s and timers advance `maxMs` → `result:'timeout', running:true`.
  - bad event (`parseError` set) after HTTP 200 → `result:'unexpected', running:true`.
  - `user stop is cancelled and running`: abort `opts.signal` mid-stream → `result:'cancelled', running:true`, no `error`, last item `{type:'notice', text:'Stopped.'}`.
  - `pre-stream 401/403/404/502/503 map to copy`: `open` rejects with `HttpError(status)` → result codes `expired`/`no-access`/`not-installed`/`unreachable`/`not-running`, each with `running:false`.
  - `diag.longestGapMs` and `diag.events` are counted. `onChange` is called at least once per event.
  - transcript: tool items carry `summary` (`argsSummary(args)`).
- [ ] **Step 2: Run** `yarn test reply transcript` → FAIL.
- [ ] **Step 3: Implement** `runReply`. It owns an internal `AbortController` linked to `opts.signal`, aborts it on idle, total timeout or stop, and races `items.next()` against the idle timer (reset on each event) and the total timer. `running` is true for `cut-off`, `idle-timeout`, `timeout`, `cancelled`, and for `unexpected` after HTTP 200.
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Port the reply driver: timers, outcomes and copy"`

### Task 6: Chat page (agent picker, multi-turn, stop)

**Files:**
- Create: `pkg/kagent/components/AgentPicker.vue`, `Composer.vue`, `AgentTurn.vue`, `Diagnostics.vue`
- Modify: `pkg/kagent/pages/Chat.vue` (rewrite as orchestrator), `pkg/kagent/config.ts`

**Interfaces:**
- Consumes: `runCheck` (Task 4), `listAgents`/`buildAgentList` (Task 4), `runReply`/`Turn` (Task 5), `streamBody`/`openStream`/`newId`/`readCsrfCookie`/`DEFAULT_TARGET` (`kagent.ts`), `byteLen`/`MAX_MESSAGE_BYTES`.
- Produces: `config.ts` `QUERY_AGENT = 'agent'`, `QUERY_CONVERSATION = 'c'`. Components and props:
  - `AgentPicker` props `{ options: AgentOption[]; modelValue: AgentRef; disabled: boolean }`, emits `update:modelValue`. A native `<select>` labelled "Agent". The option title is the description.
  - `Composer` props `{ disabled: boolean; busy: boolean }`, emits `send(text: string)` and `stop()`. Shows `byteLen / 8192`. Send is disabled when empty, over the limit, or `disabled`. Enter sends, Shift+Enter adds a newline. Shows **Stop** instead of Send while `busy`.
  - `AgentTurn` props `{ turn: Turn }`. Text items are plain `{{ }}` for now (Markdown comes in Task 7). Tool items show name + summary + result. Notices are muted text.
  - `Diagnostics` props `{ check: CheckResult | null; outcome: ReplyOutcome | null; log: StreamItem[] }`. Collapsed by default. Keeps the spike's event log, shape-only unless "show raw" is ticked.
- Page behaviour (`Chat.vue`):
  - On mount and on agent change: `runCheck`. While not `ready`, show a `Banner` with `check.message` and disable the composer.
  - The agent comes from `?agent=ns/name`, else `localStorage['kagent.agent.<clusterId>']`, else the default. Changing it updates the query (router `replace`) and localStorage, and starts a new conversation.
  - `send(text)`: if no `contextId`, set `contextId = newId()`. Push `{user:text, items:[], state:''}`, then `runReply(signal => openStream(target, csrf, streamBody({text, contextId}), signal), turn, …)`. Only one reply at a time: the composer is busy until the outcome. Show `outcome.error` as an error notice under the turn.
  - **New conversation** button: clears turns and `contextId`. It is disabled while busy.
  - Remove the spike's target-editing form; keep the controller ns/service as constants from `DEFAULT_TARGET`.

- [ ] **Step 1: Implement components and page** as above. There are no component unit tests: the logic they call is tested in Tasks 4–5.
- [ ] **Step 2: Run** `yarn lint && yarn test && yarn build-pkg kagent` → 0 lint errors, tests pass, build `Compiled successfully`.
- [ ] **Step 3: Lab check.** Restart the https dev server (see README Option A), reload the extension in Rancher, and on `local` verify:
  1. The picker lists `kagent/k8s-agent` first and `kagent/k8s-hitl-agent`.
  2. Two-turn conversation: the second answer refers to the first (same `contextId`).
  3. Stop during a reply shows "Stopped.".
  4. Switching agent clears the conversation.
  5. Diagnostics still show events arriving one by one.
- [ ] **Step 4: Commit** `git commit -m "Chat page: agent picker, multi-turn chat and stop"`

### Task 7: Markdown and tool steps

**Files:**
- Create: `pkg/kagent/utils/markdown.js` (copy of `RANK-proxy-webapp/internal/web/static/markdown.js`, unchanged), `pkg/kagent/utils/markdown.d.ts`, `pkg/kagent/__tests__/markdown.test.ts`, `pkg/kagent/components/Markdown.vue`, `pkg/kagent/components/ToolStep.vue`
- Modify: `pkg/kagent/components/AgentTurn.vue`, `jest.config.js` (allow `.js` under `pkg/kagent/utils` to be required; no transform needed)

**Interfaces:**
- Produces: `markdown.d.ts` declares `parse(src: string): Block[]` and `render(blocks: Block[], doc: Document): DocumentFragment` (`Block` as `unknown`-typed nodes). `Markdown.vue` props `{ text: string }`: on mount and on `text` change it empties a ref'd `<div class="md">` and appends `render(parse(text), document)`. `ToolStep.vue` props `{ item: ToolItem }`: a collapsed row `name · summary` with a ✓ / ✗ / spinner state. Expanded, it shows `<pre>{{ item.args }}</pre>` and `<pre>{{ item.result }}</pre>`. An `isError` result is styled as an error.

- [ ] **Step 1: Write the failing test** `markdown.test.ts` with `/** @jest-environment jsdom */`. Port every case from `internal/web/jstest/markdown.test.js` (`node:test` → jest `test`, `assert.deepEqual` → `expect().toEqual`). Must include the portal's cases for `javascript:` links rendering as text and HTML tags rendering as literal text. Then add one render case: `render(parse('<img src=x onerror=alert(1)>'), document)` produces no `img` element.
- [ ] **Step 2: Run** `yarn test markdown` → FAIL (file missing).
- [ ] **Step 3: Copy** `markdown.js` unchanged, and add `markdown.d.ts`, `Markdown.vue` and `ToolStep.vue`. `AgentTurn` uses `Markdown` for text items. While `partial`, the text is still re-rendered on each chunk (it's cheap at chat sizes). Port the relevant `.md` / tool styles from `style.css` into scoped styles, using Rancher CSS variables (`--body-text`, `--border`, `--error`, `--input-bg`) in place of the portal's colours.
- [ ] **Step 4: Run** `yarn test && yarn lint && yarn build-pkg kagent` → PASS. Then the lab check: ask k8s-agent for "a table of pods in kube-system", which should render as a table, and confirm tool steps collapse and expand.
- [ ] **Step 5: Commit** `git commit -m "Render agent markdown and collapsible tool steps"`

### Task 8: History module

**Files:**
- Create: `pkg/kagent/utils/history.ts`, `pkg/kagent/utils/normalise.ts`, `pkg/kagent/__tests__/history.test.ts`, `pkg/kagent/__tests__/normalise.test.ts`

**Interfaces:**
- Consumes: `getEnvelope`, `HttpError`, `AgentRef`, `KagentTarget` (Task 4); `Pause`, `validUuid` (Task 2); `parseDecision`, `outcome` (Task 3); `parseDataPart` (`events.ts`); `formatArgs`, `argsSummary`, `formatResult` (Task 1); `Turn`, `TurnItem` (Task 5); `MAX_CONVERSATIONS`, `MAX_REPLY_MS`.
- Produces (`normalise.ts`):
  ```ts
  export interface Pending { taskId: string; pause: Pause }
  export interface Transcript { turns: Turn[]; running: boolean; pending?: Pending }
  export function normalise(tasks: unknown, now: number, maxMs: number): Transcript;
  export function pausedStep(task: unknown): Pause | null;
  export const NOTICE_UNFINISHED = "This reply didn't finish.", NOTICE_UNANSWERED = "This request wasn't answered.",
    NOTICE_CANT_SHOW = "The agent is waiting on something this page can't show. Open it in kagent's UI.";
  ```
- Produces (`history.ts`):
  ```ts
  export interface Conversation { id: string; title: string; updated: number | null } // ms epoch
  export type HistoryErrorCode = 'expired' | 'forbidden' | 'not-found' | 'not-paused' | 'failed';
  export class HistoryError extends Error { code: HistoryErrorCode }
  export function listConversations(t: KagentTarget, csrf: string): Promise<{ list: Conversation[]; notListed: boolean }>; // agent from t
  export function getTranscript(t: KagentTarget, csrf: string, id: string, now?: number): Promise<Transcript>;
  export function getPaused(t: KagentTarget, csrf: string, contextId: string, taskId: string): Promise<Pause>;
  ```
  Paths: list `GET {proxyBase}/api/sessions/agent/<ns>/<name>`; tasks `GET {proxyBase}/api/sessions/<id>/tasks`. A conversation is read only if `listConversations` for the current agent includes its id (else `not-found`). The default title is `"Conversation"`, or `"Conversation · <d MMM yyyy>"` when `updated` is known.

- [ ] **Step 1: Write failing tests** porting `history/history_test.go` and `history/normalise_test.go`. Must include:
  - The list skips non-UUID ids and caps at 50.
  - A list 404 → `{list: [], notListed: true}` with no throw.
  - `list maps 401/403` → `HistoryError` `expired` / `forbidden`.
  - The default title uses the date.
  - `getTranscript` for an id not in the list → `not-found`.
  - `getPaused`: last task not `input-required`, or a different id → `not-paused`.
  - normalise:
    - user text goes on the turn;
    - thought parts (`*_thought: true`) are skipped;
    - repeated `messageId` is skipped;
    - a tool call + result pair up by id;
    - artifact text is used only when there's no text;
    - an unfinished last task within `maxMs` → `running:true`, an older one gets `NOTICE_UNFINISHED`;
    - an `input-required` last task with a pause → `pending`, without one → `NOTICE_CANT_SHOW`, not last → `NOTICE_UNANSWERED`;
    - a decided confirmation followed by a user decision → an `approval` item (approved / rejected with reason) or an `ask` item (answers / skipped).
- [ ] **Step 2: Run** `yarn test history normalise` → FAIL.
- [ ] **Step 3: Implement** per `history/history.go` and `normalise.go`. Map `HttpError` 401 → `expired`, 403 → `forbidden`, 404 on tasks → `not-found`, anything else → `failed`.
- [ ] **Step 4: Run** `yarn test && yarn lint` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Port conversation history and transcript normalisation"`

### Task 9: Tool approval and ask_user

**Files:**
- Create: `pkg/kagent/utils/resume.ts`, `pkg/kagent/__tests__/resume.test.ts`, `pkg/kagent/components/PauseCard.vue`
- Modify: `pkg/kagent/components/AgentTurn.vue` (render `approval` and `ask` items), `pkg/kagent/pages/Chat.vue`

**Interfaces:**
- Consumes: `getPaused`, `HistoryError` (Task 8); `validate`, `decisionBody`, `Choice` (Task 3); `Pause` (Task 2); `runReply` (Task 5); `MAX_REASON_BYTES`, `MAX_QUESTIONS`, `byteLen`.
- Produces (`resume.ts`):
  ```ts
  export type ResumeRefusal = 'stale' | 'forbidden' | 'expired' | 'bad-request' | 'failed';
  export function prepareResume(t: KagentTarget, csrf: string, contextId: string, taskId: string,
    choices: Record<string, Choice>, answers: string[][] | null): Promise<{ body: object; pause: Pause } | { refusal: ResumeRefusal; message: string }>;
  export const STALE_MSG = 'This request has already been decided or has changed. Reopen the conversation to see where it is.';
  ```
  Order: `validTaskId(taskId)` else `bad-request`. Each reason ≤ `MAX_REASON_BYTES`, else `bad-request` with "Reason is too long". Answers: ≤ `MAX_QUESTIONS` lists, each with at least one non-blank answer, else `bad-request`. Then `getPaused` (`not-found` / `not-paused` → `stale`, `forbidden` → `forbidden`, `expired` → `expired`, else `failed` "History unavailable"). Then `validate` against the **re-read** pause (`keys-mismatch` / `unsupported` → `stale`, others → `bad-request`). Then `decisionBody`.
- `PauseCard.vue` props `{ pause: Pause; busy: boolean }`, emits `decide(choices: Record<string, Choice>, answers: string[][] | null)`. Per tool item it shows the name, subagent if any, full args in `<pre>`, Approve / Reject, and a reason field (counted against 1000 bytes) when rejecting. **Approve all** / **Reject all** appear when there's more than one item. A questions item renders each question as radios (single), checkboxes (`multiple`) or free text (no choices), plus **Skip** (which rejects the item, answers `null`). Submit is enabled only when every item is decided and every required answer is filled. If `pause.unsupported` is set, show `NOTICE_CANT_SHOW` instead of controls.
- Page: when an outcome has a `pause`, show `PauseCard` under that turn. On `decide`: `prepareResume`, and on refusal show its message, keeping the card for `bad-request` and replacing it with the message otherwise. On success, start a new turn with no user line (`user: ''`) and run `runReply(signal => openStream(target, csrf, body, signal), …)`. Disable the card while it's being decided (in-tab lock).

- [ ] **Step 1: Write failing tests** `resume.test.ts`, with mocked fetch for the session list + tasks:
  - `prepareResume returns stale when task is no longer last/paused` (two cases).
  - `when keys differ` → `stale`.
  - 403 on tasks → `forbidden`.
  - A 1001-byte reason → `bad-request`.
  - A blank answer list → `bad-request`.
  - Answers while rejecting a tool → `bad-request`.
  - Valid batch → `body.params.message.taskId === taskId` and `data.decision_type === 'batch'`, built from the re-read pause.
- [ ] **Step 2: Run** `yarn test resume` → FAIL.
- [ ] **Step 3: Implement** `resume.ts`, `PauseCard.vue`, the `AgentTurn` items (approval: "Approved <name>" / "Rejected <name>: <reason>"; ask: questions with the given answers, or "Skipped") and the page wiring.
- [ ] **Step 4: Run** `yarn test && yarn lint && yarn build-pkg kagent` → PASS. Then the lab check with `kagent/k8s-hitl-agent`:
  1. A request that needs approval shows the card. Approve → the reply continues.
  2. Reject with a reason → the agent acknowledges it.
  3. Something that triggers `ask_user` → answer → the reply continues.
  4. Open the same pending conversation in a second tab (after Task 10) and decide in one, then the other → the second shows `STALE_MSG`.
- [ ] **Step 5: Commit** `git commit -m "Tool approval and ask_user with stale-step re-read"`

### Task 10: History sidebar, resume pending, follow running

**Files:**
- Create: `pkg/kagent/components/HistoryList.vue`
- Modify: `pkg/kagent/pages/Chat.vue`, plus `pkg/kagent/utils/history.ts` and `__tests__/history.test.ts` (add `groupByDay` and `followTranscript`)

**Interfaces:**
- Consumes: `listConversations`, `getTranscript`, `Transcript` (Task 8); `PauseCard` (Task 9); `QUERY_CONVERSATION` (Task 6).
- Produces (`history.ts`):
  ```ts
  export function groupByDay(list: Conversation[], now: number): { label: 'Today' | 'Yesterday' | 'Earlier'; items: Conversation[] }[]; // empty groups omitted; undated go to Earlier
  export function followTranscript(load: () => Promise<Transcript>, opts: { intervalMs: number; maxMs: number; signal: AbortSignal; onUpdate: (t: Transcript) => void }): Promise<Transcript>; // polls until !running, the maxMs cap, or abort
  export const FOLLOW_INTERVAL_MS = 3000;
  ```
- `HistoryList.vue` props `{ groups; selectedId: string; loading: boolean; notListed: boolean; error: string }`, emits `open(id)` and `new()`. Titles are text only. When `notListed` is set, show "kagent didn't list conversations for this agent."
- Page:
  - Sidebar on the left, loaded on mount, on agent change and after each finished reply.
  - Opening a conversation loads its transcript into the turns, sets `contextId`, and sets `?c=<id>`.
  - If the transcript has `pending`, show `PauseCard`.
  - If it's `running`, call `followTranscript` and keep the composer busy until it settles.
  - Any reply outcome with `running:true` (Review Focus 1 and 3) also starts `followTranscript` for the current `contextId`, and replaces the live turns with the stored transcript when it settles.
  - On load, `?c=` opens that conversation.

- [ ] **Step 1: Write failing tests** for `groupByDay` (today, yesterday, older and undated buckets; empty groups omitted) and `follows a running transcript until it settles` (`load` returns `running:true` twice, then `false` → three calls, resolves to the last value, and `onUpdate` is called each time; abort stops it early). Use fake timers.
- [ ] **Step 2: Run** `yarn test history` → FAIL.
- [ ] **Step 3: Implement** the helpers, `HistoryList.vue` and the page wiring.
- [ ] **Step 4: Run** `yarn test && yarn lint && yarn build-pkg kagent` → PASS. Then the lab check:
  1. Past conversations are listed, and opening one shows its turns, tools and approvals.
  2. Reload with `?c=` → same conversation.
  3. Leave an approval pending, reload, and the card is back.
  4. On the untuned 60s ingress, ask for something slow (the HITL agent waiting > 60s works). The reply shows the cut-off copy, then completes from the stored transcript.
- [ ] **Step 5: Commit** `git commit -m "History sidebar, pending approvals and following running turns"`

### Task 11: Release 0.2.0

**Files:**
- Modify: `package.json`, `pkg/kagent/package.json` (version `0.2.0`), `README.md` (what the page does, code layout, the https dev-load note from plan.md § Spike results), `plan.md` (mark the implemented areas in § What the extension needs to implement)

- [ ] **Step 1: Bump versions and update docs** as listed.
- [ ] **Step 2: Run** `yarn test && yarn lint && yarn build-pkg kagent` → PASS, output in `dist-pkg/kagent-0.2.0/`.
- [ ] **Step 3: Lab regression** on the dev load of 0.2.0: rerun the lab checks from Tasks 6, 7, 9 and 10 in one pass, as the non-admin `test-user`.
- [ ] **Step 4: Commit** `git commit -m "Release 0.2.0: full chat"`

---

## Out of scope (later plans)

The feedback link, a cluster-dashboard card, l10n, the ECI build / air-gapped install / upgrade test (spike step 4, needs Rancher ≥ 2.14.1), 2.13 verification, and raising the ingress timeout (admin task).
