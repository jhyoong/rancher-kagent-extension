# kagent Rancher UI Extension (spike)

A Rancher UI Extension that adds a **kagent** page to each cluster in Rancher. The page calls kagent through Rancher's cluster proxy with the user's own Rancher session, so no server component of ours is involved. See [plan.md](plan.md) for the feasibility study.

This is the **spike** from [plan.md § Next step](plan.md#next-step-spike). It shows that:

- the browser can call kagent through `/k8s/clusters/<id>/…/services/http:kagent-controller:8083/proxy`, and
- a `message/stream` reply arrives incrementally in the browser.

It is not the full chat: there's no history, no tool approval (HITL) and no markdown rendering.

Targets Rancher **2.13.5+ / 2.14.1+**, kagent **0.9.6**, `@rancher/shell` **3.0.8** (pinned).

## What the page does

Cluster menu → **kagent** → **Chat** (`/dashboard/c/<cluster>/kagent`):

| Section | What it shows |
| --- | --- |
| **Target** | Controller namespace/service and agent namespace/name. Defaults: `kagent`, `http:kagent-controller:8083`, `kagent/k8s-agent`. Saved in the browser's localStorage. |
| **Run checks** | 1. CSRF cookie found. 2. `SelfSubjectAccessReview` POST for `create services/proxy` (also proves a **POST with `x-api-csrf` is accepted** by `/k8s/clusters`). 3. `GET /version`. 4. Agent card. |
| **Conversation** | Sends `message/stream`, renders text as it streams, plus tool calls and results. Turns that end in `input-required` show a "waiting for approval" banner. |
| **Stream diagnostics** | HTTP status, content type, time to headers, time to first event, event count, **longest silent gap**, live "current silence" counter, elapsed time, and how the stream ended (final event, dropped without a final event, stopped, error). |
| **Event log** | One line per SSE event with arrival time, gap since the previous event, and its *shape* (kinds and metadata keys only). Raw JSON (which contains chat content) is hidden unless you tick the box. |

All output is rendered as text (`{{ }}`), with no `v-html`.

## Code layout

```
pkg/kagent/
  index.ts             plugin entry: registers product + route
  product.ts           cluster-level product "kagent" with a "Chat" nav entry
  routing.ts           /c/:cluster/kagent  (route name c-cluster-kagent)
  pages/Chat.vue       the spike page
  utils/kagent.ts      proxy paths, CSRF, SSAR, version, agent card, message/stream
  utils/sse.ts         incremental SSE parser over fetch's ReadableStream (1 MiB/event cap)
  utils/events.ts      A2A event parser (port of RANK-proxy-webapp internal/a2a)
  utils/transcript.ts  folds events into text/tool items (partial → complete replacement)
  __tests__/           jest unit tests for the utils
```

## Develop

Needs Node **20** (shell 3.0.8 requires >= 20) and yarn 1.22 (`corepack enable`).

```sh
yarn install
yarn test              # unit tests
yarn lint
yarn build-pkg kagent  # -> dist-pkg/kagent-0.1.0/
```

`yarn install` needs the npm registry or a mirror of it.

## Testing on the lab Rancher

### Option A: developer load (fastest, no image)

1. In Rancher: avatar → **Preferences** → enable **Extension developer features**.
2. On the build machine: `yarn build-pkg kagent && yarn serve-pkgs` (serves `dist-pkg` on port 4500).
3. Rancher → **Extensions** → ⋮ → **Developer Load**. URL: `http://localhost:4500/kagent-0.1.0/kagent-0.1.0.umd.min.js`. Tick "persist" if you want it to survive reloads.

The browser itself fetches this URL, so run `serve-pkgs` on the machine where the browser runs. An `http://` URL other than localhost will probably be blocked as mixed content on an https Rancher.

### Option B: Extension Catalog Image (the real air-gapped path)

Needs docker, helm, jq and yq as well.

```sh
yarn publish-pkgs -c -r <registry> -o <org>        # build image
yarn publish-pkgs -c -p -r <registry> -o <org>     # build and push
```

- **Image:** `<registry>/<org>/ui-extension-kagent:0.1.0`
- **Chart endpoint baked in:** `http://ui-extension-kagent-svc.cattle-ui-plugin-system:8080/plugin/kagent-0.1.0`

The build needs at least one git commit, because the image script runs `git rev-parse`. When mirroring, keep the image name `ui-extension-kagent` and change only the registry part.

Then in Rancher (admin): **Extensions** → ⋮ → **Manage Extension Catalogs** → **Import Extension Catalog** (image, registry, pull secret) → **Available** → Reload → Install. Follow [plan.md § Packaging](plan.md#packaging-and-air-gapped-install) for prerequisites, the 2.14.1 `compressedEndpoint` known issue, and upgrades.

To test an upgrade, bump `version` in **both** `package.json` and `pkg/kagent/package.json`, rebuild and push the new tag, then edit the catalog Deployment's image tag in `cattle-ui-plugin-system`.

## Spike checklist

From [plan.md § Next step](plan.md#next-step-spike). Record results per site and version.

- [ ] **Install:** the extension installs from the private registry with no outbound internet. The kagent menu entry appears in a downstream cluster.
- [ ] **Run checks:** all rows OK. The SSAR row proves the `x-api-csrf` POST is accepted.
- [ ] **Streaming:** send "Which pods are not Ready?". *First event after* is well below the total time, and events arrive with small gaps (text appears progressively).
- [ ] **Ingress timeouts:** ask for something that runs a slow tool (5+ min). Watch *current silence*. Pass: *End* says `final event`. Fail: `stream ended WITHOUT a final event` near 60 s (2.14 default ingress) or another fixed limit.
- [ ] **Upgrade:** bump to 0.1.1, rebuild, swap the catalog image tag, update. The new version loads after a browser reload.
- [ ] Repeat on 2.14.x.

## Notes

- **No user id is sent.** kagent's `unsecure` mode stores sessions under `admin@kagent.dev`, so history is shared per cluster, the same as the portal (plan.md).
- **Stream recovery is not implemented.** If the stream drops, the agent keeps working. The full build should poll `/api/sessions/<id>/tasks` for that turn.
- **Rancher's typings don't match runtime for `addProduct`.** Its TypeScript types want a function, but at runtime it calls the module's `init()`, so `index.ts` uses `require('./product')` like the docs.
