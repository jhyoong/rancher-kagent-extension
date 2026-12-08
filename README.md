# kagent Rancher UI Extension

A Rancher UI Extension that adds a **kagent** page to each cluster in Rancher. The page calls kagent through Rancher's cluster proxy with the user's own Rancher session, so no server component of ours is involved. See [plan.md](plan.md) for the feasibility study.

Version 0.2.0 is the full chat, ported from the standalone portal. Targets Rancher **2.13.5+ / 2.14.1+**, kagent **0.9.6**, `@rancher/shell` **3.0.8** (pinned). Feedback is out of scope.

## What the page does

Cluster menu → **kagent** → **Chat** (`/dashboard/c/<cluster>/kagent`):

- **Agent picker.** Choose an agent; the access check (SelfSubjectAccessReview, then the agent card) runs for it.
- **Chat.** Multi-turn conversation over `message/stream`, with a **Stop** button. Agent text is rendered as markdown (DOM nodes only, no `v-html`); tool calls show as collapsible steps with arguments and result.
- **Tool approval and `ask_user`.** A paused step (`input-required`) shows a card with Approve / Reject (optional reason) per tool call and the questions. Before the decision is sent, the step is re-read from kagent and the decision is checked against that, so a stale decision is refused.
- **History sidebar.** Past conversations of the agent, grouped by day. Opening one loads its transcript; a conversation that is waiting for approval shows its card again, and one still running is followed from the stored transcript.
- **Diagnostics.** Collapsed panel with the access check, the last reply's timings (time to first event, longest silent gap, how it ended) and an event log. The log shows event shapes only; raw JSON (which contains chat content) is hidden unless you tick the box.

### Known limitations

- The one-decision-at-a-time lock is per browser tab. Two tabs can race between the re-read and the send; the re-read refuses most stale cases.
- History is shared per agent per cluster: no user id is sent, so kagent's `unsecure` mode keeps all sessions under one user (same as the portal).
- A reply that is silent for longer than the ingress read timeout (60 s by default on 2.14) is cut by the ingress. The page then recovers the reply from the stored transcript.

## Code layout

```
pkg/kagent/
  index.ts             plugin entry: registers product + route
  product.ts           cluster-level product "kagent" with a "Chat" nav entry
  routing.ts           /c/:cluster/kagent  (route name c-cluster-kagent)
  pages/Chat.vue       the chat page: state, sending, deciding, history, following
  components/          AgentPicker, Composer, AgentTurn, ToolStep, PauseCard,
                       HistoryList, Markdown, Diagnostics
  utils/kagent.ts      proxy paths, CSRF, SSAR, version, agent card, message/stream
  utils/check.ts       access check (SSAR, then agent card)
  utils/agents.ts      the agents offered in the picker
  utils/sse.ts         incremental SSE parser over fetch's ReadableStream (1 MiB/event cap)
  utils/events.ts      A2A event parser (port of RANK-proxy-webapp internal/a2a)
  utils/transcript.ts  folds events into text/tool items (partial -> complete replacement)
  utils/reply.ts       drives one streamed reply: caps, Stop, how it ended
  utils/pause.ts       finds paused steps (approvals, ask_user)
  utils/decide.ts      validates a decision and builds the resume body
  utils/resume.ts      re-reads the paused task, then validates and builds the resume
  utils/history.ts     conversation list and tasks through the proxy
  utils/normalise.ts   stored tasks -> transcript turns
  utils/tools.ts       tool call/result display formatting
  utils/markdown.js    vendored portal renderer (byte-identical)
  utils/limits.ts      size and time limits
  __tests__/           jest unit tests for the utils
```

## Develop

Needs Node **20** (shell 3.0.8 requires >= 20) and yarn 1.22 (`corepack enable`).

```sh
yarn install
yarn test              # unit tests
yarn lint
yarn build-pkg kagent  # -> dist-pkg/kagent-0.2.0/
```

`yarn install` needs the npm registry or a mirror of it.

## Testing on the lab Rancher

### Option A: developer load (fastest, no image)

1. In Rancher: avatar → **Preferences** → enable **Extension developer features**.
2. On the build machine: `yarn build-pkg kagent && yarn serve-pkgs` (serves `dist-pkg` on port 4500).
3. Rancher → **Extensions** → ⋮ → **Developer Load**. URL: `http://localhost:4500/kagent-0.2.0/kagent-0.2.0.umd.min.js`. Tick "persist" if you want it to survive reloads.

The browser itself fetches this URL, so run `serve-pkgs` on the machine where the browser runs. Rancher is https, so a developer-load URL that isn't `localhost` must be https too, or the browser blocks it as mixed content. Serve `dist-pkg` over https with a certificate for the build machine's IP, and accept that certificate in the browser once before loading.

### Option B: Extension Catalog Image (the real air-gapped path)

Needs docker, helm, jq and yq as well.

```sh
yarn publish-pkgs -c -r <registry> -o <org>        # build image
yarn publish-pkgs -c -p -r <registry> -o <org>     # build and push
```

- **Image:** `<registry>/<org>/ui-extension-kagent:0.2.0`
- **Chart endpoint baked in:** `http://ui-extension-kagent-svc.cattle-ui-plugin-system:8080/plugin/kagent-0.2.0`

The build needs at least one git commit, because the image script runs `git rev-parse`. When mirroring, keep the image name `ui-extension-kagent` and change only the registry part.

Then in Rancher (admin): **Extensions** → ⋮ → **Manage Extension Catalogs** → **Import Extension Catalog** (image, registry, pull secret) → **Available** → Reload → Install. Follow [plan.md § Packaging](plan.md#packaging-and-air-gapped-install) for prerequisites, the 2.14.1 `compressedEndpoint` known issue, and upgrades.

To test an upgrade, bump `version` in **both** `package.json` and `pkg/kagent/package.json`, rebuild and push the new tag, then edit the catalog Deployment's image tag in `cattle-ui-plugin-system`.

## Lab checklist

From [plan.md § Next step](plan.md#next-step-spike), extended for the full chat. Record results per site and version. Run the chat items as a non-admin user.

- [ ] **Install:** the extension installs from the private registry with no outbound internet. The kagent menu entry appears in a downstream cluster.
- [ ] **Access check:** pick an agent. The check runs for it; open **Diagnostics** → *Access check* and confirm it passes. This also proves the `x-api-csrf` POST (SelfSubjectAccessReview) is accepted.
- [ ] **Streaming:** send "Which pods are not Ready?". In **Diagnostics**, *First event after* is well below *Total*, and *Longest silent gap* is small (text appears progressively).
- [ ] **Multi-turn and Stop:** send a second message in the same conversation and check it has the first one's context. Start a long reply and press **Stop**; *Result* in Diagnostics says `cancelled`.
- [ ] **Markdown and tool steps:** ask for a table. It renders as a table. Tool calls show as collapsed rows that expand to arguments and result.
- [ ] **Approval:** with `kagent/k8s-hitl-agent`, trigger a tool that needs approval. Test **Approve** and **Reject** with a reason (*Reason (optional)*); the card sends with **Send decision(s)**, or use **Approve all** / **Reject all**.
- [ ] **ask_user:** trigger a question; answer it and use **Send answers**.
- [ ] **History:** the sidebar lists past conversations grouped by day. Open one; reload the page with `?c=<id>` in the URL and the same conversation opens. Leave a conversation waiting for approval, reload, and the pending card shows again.
- [ ] **Ingress timeout:** ask for something that runs a slow tool (5+ min, silent). Near 60 s (2.14 default ingress) the stream is cut; the page must then recover the reply from the stored transcript. Diagnostics shows *Result* and *Longest silent gap*; if *Result* says the agent may still be running, the page is following it.
- [ ] **Upgrade:** build the next version (e.g. 0.2.1), swap the catalog image tag, update. The new version loads after a browser reload.
- [ ] Repeat on 2.14.x.

## Notes

- **Rancher's typings don't match runtime for `addProduct`.** Its TypeScript types want a function, but at runtime it calls the module's `init()`, so `index.ts` uses `require('./product')` like the docs.
