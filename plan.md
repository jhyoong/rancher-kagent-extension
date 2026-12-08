# kagent chat as a Rancher UI Extension: feasibility

As of 2026-12-08. Targets Rancher **v2.13** and **v2.14**, kagent **v0.9.6**.

## Summary

**Feasible.** A Rancher UI Extension can give users GUI access to kagent from inside the Rancher UI, without modifying Rancher's source. It:

- works air-gapped
- ships as one container image per release
- is installed once on each Rancher site.

Nothing of ours runs server-side. Rancher serves the extension's JavaScript, and the user's browser calls kagent through Rancher's cluster proxy with the user's existing Rancher session.

This doc is derived from the standalone portal `RANK-proxy-webapp`, which proves the kagent-via-Rancher-proxy approach. That project is unchanged; this is a separate project.

**Proven on the lab** (see [Spike results](#spike-results-2026-12-08)): streaming a kagent reply (SSE) with `fetch` from a browser tab inside Rancher, through the ingress.

**Not yet proven:**

- The full air-gapped flow: build, mirror, import, install, upgrade.
- Replies with a silent gap over 60s. The lab ingress cuts them at the ingress-nginx default; each site's ingress timeout must be raised.

### Evidence labels

| Tag | Meaning |
| --- | --- |
| **[src]** | Read in `@rancher/shell` 3.0.9 / `@rancher/create-extension` 3.1.1 package source (downloaded, not executed), or in Rancher/dashboard source. Some Rancher server code was read on `main`, not on the 2.13/2.14 tags. |
| **[doc]** | Official docs or release notes (URLs in [Sources](#sources)). |
| **[portal]** | Proven live by `RANK-proxy-webapp` (Rancher v2.14.0 lab, kagent 0.9.6). |
| **[inferred]** | Reasoned from the above, not verified. |
| **[spike]** | Proven by this project's spike on the lab Rancher (v2.14.0, kagent 0.9.6), 2026-12-08. |

## Scope

**Goal:** GUI access to kagent (chat, conversation history, tool approval) for users who already use Rancher.

**Accepted trade-offs:**

- Each of the 3 Rancher sites gets its own install, and users see only that site's clusters. There is no combined cross-site list.
- Rancher's own login is used. There is no separate AD login.

## Architecture

```
Browser (Rancher UI + extension JS)
   │ same-origin fetch, R_SESS cookie + x-api-csrf header
   ▼
Rancher site ── /k8s/clusters/<id>/api/v1/namespaces/kagent/services/http:kagent-controller:8083/proxy/...
   │ existing agent tunnel, Rancher impersonates the user
   ▼
Downstream API server ── RBAC: services/proxy (get / create)
   ▼
kagent-controller:8083 ──▶ agent
```

The call path, and the `services/proxy` RBAC gate on it, are the same as in the portal **[portal]**. The only change is the caller: the browser instead of the Go backend.

### Calling kagent from extension code

- **Auth and CSRF.** The Rancher UI sends `withCredentials` and copies the `CSRF` cookie into an `x-api-csrf` header on every request (`shell/plugins/axios.js`) **[src]**. The `CSRF` cookie is readable by JS: the dashboard reads it through its cookie store. The session cookie `R_SESS` is HttpOnly and sent automatically. Rancher's norman API requires the header on non-GET requests, and only sets the `CSRF` cookie for browser user agents. The `/k8s/clusters` proxy does **not** check it: a POST with no header or a wrong one is accepted on v2.14.0 **[spike]**. Send it anyway, in case a later Rancher starts checking.
- **Precedent.** Rancher's own UI already calls service-proxy URLs from the browser: `components/AlertTable.vue`, `pages/c/_cluster/monitoring`, and `pages/c/_cluster/longhorn` **[src]**.
- **Streaming.** The dashboard's axios/store layer does not stream. Use native `fetch(url, { method: 'POST', credentials: 'include', headers: { 'x-api-csrf': csrf, Accept: 'text/event-stream', 'Content-Type': 'application/json' } })` and read `response.body.getReader()` **[inferred]**. SSE through the Rancher proxy works **[portal]**.
- **CSP.** Rancher 2.13/2.14 have no UI Content-Security-Policy setting. One first appears on v2.16 (`ui-csp-policy`), and its default does not restrict `connect-src`. Same-origin calls are unaffected either way **[src]**.
- **Ingress timeouts.** The Rancher ingress read timeout must exceed the longest silent gap in a reply, for example a slow tool call. The portal recommends `proxy-read-timeout` ≥ 10m **[portal]**. The browser now hits that ingress directly.

### What the extension adds to the UI

Use only APIs available on **both** 2.13 and 2.14 **[doc]**:

| API | Min Rancher | Use |
| --- | --- | --- |
| Products, routes, components | 2.7.0 | Cluster-level "kagent" page with a side-nav entry |
| Actions, tabs, panels, cards, table columns | 2.7.2 | Optional: a card on the cluster dashboard linking to the chat |
| Table API, Shell API (`$shell`) | 2.14.0 | **Avoid** (breaks 2.13) |
| Resource API, Product Registration API | 2.15.0 | Not available |

## Packaging and air-gapped install

### Build (CI, needs internet)

1. Create the extension with `npm init @rancher/extension`. **Pin `@rancher/shell` to the 2.13 line (3.0.8)**, because the creator defaults to `latest`, which is 3.0.14 and needs Node 24 **[src]**. Shell 3.0.6–3.0.9 need Node ≥ 20 **[src]**.
2. In `pkg/<name>/package.json`, set the Rancher annotations:
   ```json
   "rancher": { "annotations": {
     "catalog.cattle.io/rancher-version": ">= 2.13.0-0 < 2.15.0-0",
     "catalog.cattle.io/ui-extensions-version": ">= 3.0.0 < 4.0.0"
   } }
   ```
   Rancher won't load an extension without `ui-extensions-version` (mandatory since 2.10) **[doc]**.
3. Build the Extension Catalog Image (ECI) with `yarn publish-pkgs -c -r <registry> -o <org>` (add `-p` to push). It needs node, yarn, jq, yq, helm and docker **[src]**.
   - The image is `<registry>/<org>/ui-extension-<name>:<version>`.
   - The image is `bci-base` with nginx on :8080, running as the non-root `pluginserver` user. It serves the Helm `index.yaml`, chart `.tgz` files, plugin JS and a `files.txt` **[src]**.
   - `helmpatch` sets the chart's `plugin.endpoint` to `http://ui-extension-<name>-svc.cattle-ui-plugin-system:8080/plugin/<pkg>-<ver>`, and always sets `compressedEndpoint` to that plus `.tgz` **[src]**.
4. CI: the creator ships a `.gitlab-ci.yml` that `include`s a remote workflow from GitHub **[src]**. For an internal CI, vendor a copy of that workflow.

### Install on each site (air-gapped, admin only)

1. Mirror the image to the site's private registry. **Keep the image name `ui-extension-<name>` and change only the registry part.** Rancher derives the Service name from the image name, and the endpoint built into the chart expects `ui-extension-<name>-svc` **[src, effect inferred]**.
2. Create the image pull secret in `cattle-ui-plugin-system` if the registry needs auth.
3. Go to Extensions → ⋮ → Manage Extension Catalogs → Import Extension Catalog, and enter the image reference, registry domain and pull secret. Rancher creates these on the **local** cluster **[src]**:
   - Deployment (1 replica, `imagePullPolicy: Always`)
   - Service `<image>-svc:8080`
   - ClusterRepo `<image>-charts`
4. Extensions → Available → Reload → Install. The chart creates a `catalog.cattle.io/v1 UIPlugin` (`name`, `version`, `endpoint`, `compressedEndpoint`, `noCache`, `noAuth`) **[src]**.
5. Rancher downloads the plugin files into `management-state/uiplugin/<name>/<version>` and serves them at `/v1/uiplugins/<name>/<version>/...`, behind login **[src/doc]**. **Browsers never reach the catalog image.**

### Upgrade

1. Bump the versions in the root and `pkg/*` `package.json`, then build and mirror the new image tag.
2. Re-importing fails because the Service already exists. Instead, edit the catalog Deployment's image tag in `cattle-ui-plugin-system` **[src/doc]**.
3. Refresh the `<image>-charts` repo, then Extensions → Updates → Update, then reload the browser. The new version gets a new cache path, so no cache-busting is needed **[inferred]**.

### Prerequisites and gotchas

- The `uiextension` feature flag must be on. Changing it restarts the Rancher pod **[doc]**.
- Only admins see the Extensions page and can install extensions **[doc]**.
- **Minimum patch levels: 2.13.5 / 2.14.1.** These fix CVE-2026-25705 (GHSA-5v3h-x4wf-5c35), a path traversal through `compressedEndpoint`. Since the fix, tarball paths must be relative **[doc]**.
- 2.14.1 has a known issue: in air-gapped installs, `compressedEndpoint` can block installation. The workaround is to remove it from the UIPlugin with `kubectl edit uiplugin <name> -n cattle-ui-plugin-system` **[doc]**. The release note is about Harvester; a custom extension may hit the same issue **[inferred]**.
- Keep every file under **30 MB**. Larger files disable caching and switch to an https-only proxy, which would break the in-cluster `http://` endpoint **[src, effect inferred]**.
- `ui-plugin-operator` is archived and has been built into Rancher since 2.9, so there's nothing extra to install **[doc]**.

## What the extension needs to implement

| Area | From the portal | In the extension |
| --- | --- | --- |
| Login, sessions, token revocation, rate limiting, client IP, config | ~1,300 lines Go | **Dropped**: Rancher handles it |
| Cluster list and kagent access check | `internal/clusters`, `internal/rancher` | **Done.** Cluster comes from the route. Access check: SelfSubjectAccessReview through the same proxy plus an agent card fetch, ported to TS (`utils/check.ts`, `utils/agents.ts`, `utils/kagent.ts`, `components/AgentPicker.vue`) |
| A2A streaming, event parsing | `internal/a2a` (events, tools) | **Done.** Port to TS (`fetch` + stream reader) (`utils/sse.ts`, `utils/events.ts`, `utils/transcript.ts`, `utils/reply.ts`, `utils/tools.ts`) |
| Tool approval / `ask_user` (HITL) | `internal/a2a` (pause, ask, decide), ~880 lines total in `a2a` | **Done.** Port to TS, including the stale-step re-read before resuming (`utils/pause.ts`, `utils/decide.ts`, `utils/resume.ts`, `components/PauseCard.vue`) |
| History | `internal/history` (~550 lines) | **Done.** Port to TS (kagent REST through the proxy) (`utils/history.ts`, `utils/normalise.ts`, `components/HistoryList.vue`; also reopens pending approvals and follows unfinished replies) |
| Chat UI | `static/chat.js` (1,254), `markdown.js` (317), `style.css` | **Done.** Wrapped in Vue 3 components; `markdown.js` reused as is (`pages/Chat.vue`, `components/AgentTurn.vue`, `ToolStep.vue`, `Composer.vue`, `Markdown.vue`, `Diagnostics.vue`, `utils/markdown.js`) |
| Feedback | built-in log or external URL | External form link only. **Not done** (out of scope for 0.2.0) |

The Go tests in the portal describe the expected behaviour and can be used as test cases for the TS port.

**Rough effort:** 1–2 weeks for one developer, plus live testing on each site **[inferred]**.

## Trade-offs versus the standalone portal

**Gained**

- No AD password typed into a separate app, so no login proxying and no AD-lockout logic.
- No server component to run, patch or keep at one replica.
- No session or token storage.

**Lost or changed**

- **No cross-site view.** Each site shows only its own clusters.
- **No server-side audit logs.** The portal's `hitl_decision` and `feedback` log lines go away. Rancher's API audit log, at a level that records request bodies, can stand in for the decisions. Check what that level also captures, such as chat text.
- **No server-enforced limits.** "One reply at a time per user" and message size caps can only be enforced in the browser.
- **Trust.** The extension runs as fully trusted JS on the Rancher origin with the user's full privileges; there's no sandbox **[inferred]**. Any XSS bug acts as that user in Rancher. Markdown rendering and display of tool arguments must stay strictly escaped.
- **Access is unchanged.** RBAC on `services/proxy` still gates kagent. Users who have it can already call kagent directly through Rancher, so no new exposure **[portal]**.
- **History is still shared per cluster.** kagent runs in `unsecure` mode and no user id is sent, same as the portal **[portal]**.
- **Support.** SUSE's position on supporting customer-built extensions is undocumented. Ask SUSE.

## Alternatives considered

| Option | Verdict |
| --- | --- |
| **UI Extension** (this doc) | Chosen: built into Rancher, air-gap friendly, no server component |
| `NavLink` (`ui.cattle.io/v1`) with `toService` to a chat app deployed in each downstream cluster | Opens in a new tab, not inside Rancher's screens; needs a workload in every cluster; XSS in that app runs on the Rancher origin |
| Keep the portal plus a `NavLink` `toURL` on each site | Lowest effort and keeps the cross-site view, but users still log in separately |
| iframe inside Rancher | Not supported; future CSP default sets `frame-ancestors 'self'` |

## Next step: spike

**Status: the spike is done.** See [Spike results](#spike-results-2026-12-08).

On one lab Rancher (preferably **2.13.5+**, the more restrictive target):

1. Create the extension pinned to shell 3.0.8, with one cluster-level page.
2. From that page, `fetch` the agent card, then send one `message/stream` and show events as they arrive.
3. Run a long tool call (5+ min) to confirm the ingress timeouts.
4. Build the ECI, push it to a private registry, import it, install, and upgrade once.
5. Confirm on 2.14.x as well.

**Exit criteria:** events arrive incrementally in the browser, a POST with `x-api-csrf` is accepted, the extension installs from the private registry with no outbound internet, and the upgrade path works.

### Spike results (2026-12-08)

Lab: Rancher **v2.14.0** (below the 2.14.1 floor; fine for a developer load, not for the catalog install), RKE2 ingress-nginx, kagent 0.9.6 on the `local` cluster. Non-admin user with cluster-owner on `local`.

| Step | Result |
| --- | --- |
| 1. Extension, shell 3.0.8, cluster page | Done. Built with Node 24 and yarn 1.22; 24 unit tests pass. |
| 2. Agent card + `message/stream` | **Pass.** Developer load from another machine on the LAN, in the browser. Also checked with curl: `text/event-stream`, 10 events over about 4s, arriving one by one (tool call, tool result, text chunks, `final:true`). |
| POST with `x-api-csrf` | **Pass**, but the proxy doesn't check the header at all (see [Calling kagent](#calling-kagent-from-extension-code)). |
| 3. Long tool call | **Fails at 60s.** A silent stream through the same ingress and proxy was cut at exactly 60.0s. The `rancher` Ingress has no timeout annotations, so it uses ingress-nginx's default `proxy-read-timeout` of 60s. Fix per site: Rancher Helm `ingress.extraAnnotations` with `nginx.ingress.kubernetes.io/proxy-read-timeout` and `proxy-send-timeout` set to `"600"`, then re-test. |
| 4. ECI build, private registry, import, install, upgrade | Not done. Needs 2.14.1+ (or 2.13.5+), a private registry, and jq + yq on the build machine. |
| 5. 2.13.x | Not done. |

**Developer-load gotcha:** Rancher is https, so a developer-load URL that isn't `localhost` must be https too, or the browser blocks it as mixed content. Serve `dist-pkg` over https with a certificate for the build machine's IP, and accept that certificate in the browser once before loading.

## Sources

- Extensions introduction: https://extensions.rancher.io/extensions/next/introduction
- Support matrix (API minimum versions): https://extensions.rancher.io/extensions/next/support-matrix
- Version compatibility / annotations: https://extensions.rancher.io/extensions/next/advanced/version-compatibility
- Publishing: https://extensions.rancher.io/extensions/next/publishing
- Air-gapped environments: https://extensions.rancher.io/extensions/v2/advanced/air-gapped-environments
- `$shell.proxy` / ProxyEndpoint: https://extensions.rancher.io/extensions/next/provisioning/node-driver/proxying
- Rancher v2.14 extensions docs: https://documentation.suse.com/cloudnative/rancher-manager/v2.14/en/integrations/rancher-extensions.html
- v2.14.1 release notes: https://documentation.suse.com/cloudnative/rancher-manager/v2.14/en/release-notes/v2.14.1.html
- GHSA-5v3h-x4wf-5c35: https://github.com/rancher/rancher/security/advisories/GHSA-5v3h-x4wf-5c35
- ECI build files: https://github.com/rancher/dashboard/tree/master/shell/scripts/extension/helm
- Plugin serving/caching: https://github.com/rancher/rancher/blob/main/pkg/api/steve/catalog/plugin.go, https://github.com/rancher/rancher/blob/main/pkg/controllers/dashboard/plugin/fscache.go
- ui-plugin-operator (archived): https://github.com/rancher/ui-plugin-operator
- NavLink types: rancher/rancher `pkg/apis/ui.cattle.io/v1/types.go` (release/v2.14); dashboard `shell/models/ui.cattle.io.navlink.js`
- Package source read locally: `@rancher/shell@3.0.9` (`plugins/axios.js`, `scripts/extension/*`, `pkg/vue.config.js`), `@rancher/create-extension@3.1.1` (`init`, `pkg/pkg.package.json`, `app/files/.gitlab-ci.yml`)
