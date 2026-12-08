<script lang="ts">
// Spike page: proves that the browser can reach kagent through Rancher's
// cluster proxy and stream a reply. Everything is rendered as plain text
// ({{ }} interpolation); no v-html anywhere, so agent output cannot inject
// markup into the Rancher origin.
import { defineComponent } from 'vue';
import {
  DEFAULT_TARGET, KagentTarget, HttpError, canProxy, getAgentCard, getVersion,
  newId, readCsrfCookie, openStream, streamBody
} from '../utils/kagent';
import { A2AEvent } from '../utils/events';
import { applyEvent, TurnItem } from '../utils/transcript';

const SETTINGS_KEY = 'kagent-extension.target';
const MAX_LOG = 1000;

interface CheckRow {
  name: string;
  ok: boolean | null;
  detail: string;
}

interface LogRow {
  n: number;
  at: number;
  gap: number;
  shape: string;
  raw: string;
}

interface Turn {
  user: string;
  items: TurnItem[];
  state: string;
  final: boolean;
  error: string;
  confirmation: boolean;
}

interface Diag {
  status: number;
  contentType: string;
  headersMs: number;
  events: number;
  firstEventMs: number | null;
  lastEventMs: number | null;
  longestGapMs: number;
  startedAt: number;
  endedAt: number | null;
  end: string;
}

function errText(e: any): string {
  if (e instanceof HttpError) {
    return `HTTP ${ e.status } from ${ e.url }${ e.body ? `: ${ e.body }` : '' }`;
  }
  if (e?.name === 'AbortError') {
    return 'Stopped by user';
  }

  return e?.message || String(e);
}

function loadSettings(): Omit<KagentTarget, 'clusterId'> {
  try {
    const s = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}');

    return { ...DEFAULT_TARGET, ...s };
  } catch {
    return { ...DEFAULT_TARGET };
  }
}

export default defineComponent({
  name: 'KagentChat',

  data() {
    return {
      settings:     loadSettings(),
      checks:       [] as CheckRow[],
      checking:     false,
      contextId:    newId(),
      taskId:       '',
      turns:        [] as Turn[],
      draft:        '',
      running:      false,
      abort:        null as AbortController | null,
      diag:         null as Diag | null,
      log:          [] as LogRow[],
      showRaw:      false,
      now:          Date.now(),
      timer:        null as ReturnType<typeof setInterval> | null,
    };
  },

  computed: {
    clusterId(): string {
      return this.$route.params.cluster as string;
    },

    target(): KagentTarget {
      return { clusterId: this.clusterId, ...this.settings };
    },

    elapsedMs(): number {
      if (!this.diag) {
        return 0;
      }

      return (this.diag.endedAt ?? this.now) - this.diag.startedAt;
    },

    silenceMs(): number {
      if (!this.diag || this.diag.endedAt) {
        return 0;
      }
      const last = this.diag.lastEventMs ?? this.diag.headersMs;

      return Math.max(0, this.now - this.diag.startedAt - last);
    },
  },

  mounted() {
    this.timer = setInterval(() => {
      this.now = Date.now();
    }, 500);
  },

  beforeUnmount() {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.abort?.abort();
  },

  methods: {
    csrf(): string {
      // Same source the dashboard's axios plugin uses, with a direct cookie read as fallback.
      const fromStore = this.$store.getters['cookies/get']?.({ key: 'CSRF', options: { parseJSON: false } });

      return fromStore || readCsrfCookie();
    },

    saveSettings() {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    },

    resetSettings() {
      this.settings = { ...DEFAULT_TARGET };
      this.saveSettings();
    },

    fmt(ms: number | null): string {
      if (ms === null || ms === undefined) {
        return '–';
      }

      return ms < 10000 ? `${ ms } ms` : `${ (ms / 1000).toFixed(1) } s`;
    },

    async runChecks() {
      this.saveSettings();
      this.checking = true;
      const csrf = this.csrf();
      const rows: CheckRow[] = [{
        name: 'CSRF cookie', ok: !!csrf, detail: csrf ? 'present; sent as x-api-csrf' : 'not found: POSTs may be rejected'
      }];

      this.checks = rows;

      try {
        const r = await canProxy(this.target, csrf);

        rows.push({
          name:   'Permission (SelfSubjectAccessReview POST)',
          ok:     r.value.allowed,
          detail: `HTTP ${ r.status } in ${ this.fmt(r.ms) }: allowed=${ r.value.allowed }${ r.value.reason ? ` (${ r.value.reason })` : '' }`,
        });
      } catch (e) {
        rows.push({
          name: 'Permission (SelfSubjectAccessReview POST)', ok: false, detail: errText(e)
        });
      }

      try {
        const r = await getVersion(this.target, csrf);

        rows.push({
          name: 'kagent controller version', ok: true, detail: `${ JSON.stringify(r.value) } in ${ this.fmt(r.ms) }`
        });
      } catch (e) {
        rows.push({
          name: 'kagent controller version', ok: false, detail: errText(e)
        });
      }

      try {
        const r = await getAgentCard(this.target, csrf);
        const c = r.value || {};

        rows.push({
          name:   'Agent card',
          ok:     true,
          detail: `${ c.name ?? '?' } v${ c.version ?? '?' }, streaming=${ c.capabilities?.streaming ?? '?' } in ${ this.fmt(r.ms) }`,
        });
      } catch (e) {
        rows.push({
          name: 'Agent card', ok: false, detail: errText(e)
        });
      }

      this.checking = false;
    },

    newConversation() {
      if (this.running) {
        return;
      }
      this.contextId = newId();
      this.taskId = '';
      this.turns = [];
      this.diag = null;
      this.log = [];
    },

    stop() {
      this.abort?.abort();
    },

    async send() {
      const text = this.draft.trim();

      if (!text || this.running) {
        return;
      }
      this.saveSettings();
      this.draft = '';
      this.running = true;
      this.log = [];

      this.turns.push({
        user: text, items: [], state: '', final: false, error: '', confirmation: false
      });
      // Use the reactive proxy, not the raw object, so updates render.
      const turn = this.turns[this.turns.length - 1];
      const diag: Diag = {
        status: 0, contentType: '', headersMs: 0, events: 0, firstEventMs: null, lastEventMs: null, longestGapMs: 0, startedAt: Date.now(), endedAt: null, end: 'running'
      };

      this.diag = diag;
      const d = this.diag as Diag;

      this.abort = new AbortController();

      try {
        const open = await openStream(this.target, this.csrf(), streamBody({ text, contextId: this.contextId }), this.abort.signal);

        d.status = open.status;
        d.contentType = open.contentType;
        d.headersMs = open.headersMs;

        for await (const item of open.items) {
          const prev = d.lastEventMs ?? d.headersMs;
          const gap = item.at - prev;

          d.events++;
          d.firstEventMs = d.firstEventMs ?? item.at;
          d.lastEventMs = item.at;
          d.longestGapMs = Math.max(d.longestGapMs, gap);

          if (this.log.length < MAX_LOG) {
            this.log.push({
              n: d.events, at: item.at, gap, shape: item.event?.shape ?? `unparsed: ${ item.parseError }`, raw: item.raw
            });
          }

          const ev = item.event as A2AEvent | undefined;

          if (!ev) {
            continue;
          }
          if (ev.kind === 'error') {
            turn.error = `JSON-RPC error ${ ev.errCode }: ${ ev.errMessage }`;
            continue;
          }
          if (ev.taskId) {
            this.taskId = ev.taskId;
          }
          if (ev.state) {
            turn.state = ev.state;
          }
          if (ev.pause) {
            turn.confirmation = true;
          }
          applyEvent(turn.items, ev);
          if (ev.final) {
            turn.final = true;
          }
        }
        d.end = turn.final ? `final event (state=${ turn.state })` : 'stream ended WITHOUT a final event (timeout or drop in the proxy chain?)';
      } catch (e: any) {
        d.end = e?.name === 'AbortError' ? 'stopped by user' : `error: ${ errText(e) }`;
        if (e?.name !== 'AbortError') {
          turn.error = errText(e);
        }
      } finally {
        d.endedAt = Date.now();
        this.running = false;
        this.abort = null;
      }
    },

    onKey(e: KeyboardEvent) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.send();
      }
    },
  },
});
</script>

<template>
  <div class="kagent-chat">
    <h1>kagent <span class="text-muted">· {{ clusterId }}</span></h1>
    <p class="text-muted">
      Spike build: checks the browser → Rancher cluster proxy → kagent path and streams one agent reply.
    </p>

    <details class="box">
      <summary>Target</summary>
      <div class="settings">
        <label>Controller namespace <input
          v-model="settings.namespace"
          type="text"
        ></label>
        <label>Controller service (proxy name) <input
          v-model="settings.service"
          type="text"
        ></label>
        <label>Agent namespace <input
          v-model="settings.agentNamespace"
          type="text"
        ></label>
        <label>Agent name <input
          v-model="settings.agentName"
          type="text"
        ></label>
      </div>
      <button
        class="btn btn-sm role-secondary"
        @click="resetSettings"
      >
        Reset to defaults
      </button>
    </details>

    <div class="box">
      <div class="row-head">
        <h3>Checks</h3>
        <button
          class="btn role-secondary"
          :disabled="checking"
          @click="runChecks"
        >
          {{ checking ? 'Checking…' : 'Run checks' }}
        </button>
      </div>
      <table
        v-if="checks.length"
        class="checks"
      >
        <tr
          v-for="c in checks"
          :key="c.name"
        >
          <td :class="c.ok ? 'text-success' : 'text-error'">
            {{ c.ok ? 'OK' : 'FAIL' }}
          </td>
          <td>{{ c.name }}</td>
          <td class="detail">
            {{ c.detail }}
          </td>
        </tr>
      </table>
    </div>

    <div class="box">
      <div class="row-head">
        <h3>Conversation</h3>
        <span class="text-muted mono">contextId {{ contextId }}</span>
        <button
          class="btn btn-sm role-secondary"
          :disabled="running"
          @click="newConversation"
        >
          New conversation
        </button>
      </div>

      <div
        v-for="(t, i) in turns"
        :key="i"
        class="turn"
      >
        <div class="msg user">
          {{ t.user }}
        </div>
        <template
          v-for="(it, j) in t.items"
          :key="j"
        >
          <div
            v-if="it.type === 'text'"
            class="msg agent"
            :class="{ partial: it.partial }"
          >
            {{ it.text }}
          </div>
          <details
            v-else
            class="tool"
            :class="{ 'tool-error': it.isError }"
          >
            <summary>
              🔧 {{ it.name }}
              <span class="text-muted">{{ it.result === undefined ? '(running…)' : (it.isError ? '(error)' : '(done)') }}</span>
            </summary>
            <pre v-if="it.args">{{ it.args }}</pre>
            <pre v-if="it.result !== undefined">{{ it.result }}</pre>
          </details>
        </template>
        <div
          v-if="t.confirmation || t.state === 'input-required'"
          class="banner warning"
        >
          The agent is waiting for an approval or answer. Human-in-the-loop is not part of this spike.
        </div>
        <div
          v-if="t.error"
          class="banner error"
        >
          {{ t.error }}
        </div>
        <div class="text-muted small">
          state: {{ t.state || '–' }}{{ t.final ? ' (final)' : '' }}
        </div>
      </div>

      <div class="composer">
        <textarea
          v-model="draft"
          rows="3"
          placeholder="Message the agent (Enter to send, Shift+Enter for a new line)"
          :disabled="running"
          @keydown="onKey"
        />
        <button
          v-if="!running"
          class="btn role-primary"
          :disabled="!draft.trim()"
          @click="send"
        >
          Send
        </button>
        <button
          v-else
          class="btn role-secondary"
          @click="stop"
        >
          Stop
        </button>
      </div>
    </div>

    <div
      v-if="diag"
      class="box"
    >
      <h3>Stream diagnostics</h3>
      <table class="checks">
        <tr><td>HTTP status</td><td>{{ diag.status || '–' }}</td></tr>
        <tr><td>Content-Type</td><td>{{ diag.contentType || '–' }}</td></tr>
        <tr><td>Response headers after</td><td>{{ fmt(diag.headersMs) }}</td></tr>
        <tr><td>First event after</td><td>{{ fmt(diag.firstEventMs) }}</td></tr>
        <tr><td>Events received</td><td>{{ diag.events }}</td></tr>
        <tr><td>Longest silent gap</td><td>{{ fmt(diag.longestGapMs) }}</td></tr>
        <tr v-if="running">
          <td>Current silence</td><td>{{ fmt(silenceMs) }}</td>
        </tr>
        <tr><td>Elapsed</td><td>{{ fmt(elapsedMs) }}</td></tr>
        <tr><td>End</td><td>{{ diag.end }}</td></tr>
      </table>

      <details class="log">
        <summary>Event log ({{ log.length }})</summary>
        <label class="raw-toggle"><input
          v-model="showRaw"
          type="checkbox"
        > show raw JSON (contains chat content)</label>
        <table class="checks mono">
          <tr
            v-for="r in log"
            :key="r.n"
          >
            <td>#{{ r.n }}</td>
            <td>+{{ fmt(r.at) }}</td>
            <td>Δ{{ fmt(r.gap) }}</td>
            <td>
              {{ r.shape }}
              <pre v-if="showRaw">{{ r.raw }}</pre>
            </td>
          </tr>
        </table>
      </details>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.kagent-chat {
  max-width: 1100px;
}
.box {
  border: 1px solid var(--border);
  border-radius: var(--border-radius);
  padding: 12px 16px;
  margin: 12px 0;
}
.row-head {
  display: flex;
  align-items: center;
  gap: 12px;
  h3 { margin: 0; flex: 0 0 auto; }
  .mono { flex: 1; }
}
.settings {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px 16px;
  margin: 8px 0;
  label { display: flex; flex-direction: column; }
}
.checks {
  margin-top: 8px;
  width: 100%;
  td { padding: 2px 8px; vertical-align: top; }
  .detail { word-break: break-word; }
}
.mono { font-family: monospace; font-size: 12px; }
.small { font-size: 12px; }
.turn { margin: 12px 0; }
.msg {
  white-space: pre-wrap;
  word-break: break-word;
  padding: 8px 12px;
  border-radius: var(--border-radius);
  margin: 4px 0;
}
.msg.user { background: var(--primary-light-bg, var(--box-bg)); margin-left: 20%; }
.msg.agent { background: var(--box-bg); margin-right: 10%; }
.msg.partial { opacity: 0.75; }
.tool {
  margin: 4px 10% 4px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--border);
  pre { white-space: pre-wrap; word-break: break-word; max-height: 300px; overflow: auto; }
}
.tool-error { border-left-color: var(--error); }
.composer {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  textarea { flex: 1; }
}
.log pre { white-space: pre-wrap; word-break: break-all; margin: 4px 0; }
.raw-toggle { display: block; margin: 6px 0; }
</style>
