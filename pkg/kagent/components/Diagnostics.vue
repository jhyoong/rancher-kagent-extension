<script lang="ts">
// Collapsed technical detail: the access check, the last reply's timings and
// the event log. The log shows event shapes only unless "show raw" is ticked,
// since raw events contain chat content.
import { defineComponent, PropType } from 'vue';
import { CheckResult } from '../utils/check';
import { ReplyOutcome } from '../utils/reply';
import { StreamItem } from '../utils/kagent';

interface LogRow {
  n: number;
  at: number;
  gap: number;
  shape: string;
  raw: string;
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) {
    return '–';
  }

  return ms < 10000 ? `${ ms } ms` : `${ (ms / 1000).toFixed(1) } s`;
}

export default defineComponent({
  name: 'KagentDiagnostics',

  props: {
    check: {
      type:    Object as PropType<CheckResult | null>,
      default: null,
    },
    outcome: {
      type:    Object as PropType<ReplyOutcome | null>,
      default: null,
    },
    log: {
      type:     Array as PropType<StreamItem[]>,
      required: true,
    },
  },

  data() {
    return { showRaw: false };
  },

  computed: {
    rows(): LogRow[] {
      return this.log.map((it, i) => ({
        n:     i + 1,
        at:    it.at,
        gap:   i === 0 ? it.at : it.at - this.log[i - 1].at,
        shape: it.event?.shape ?? `unparsed: ${ it.parseError }`,
        raw:   it.raw,
      }));
    },
  },

  methods: { fmt: fmtMs },
});
</script>

<template>
  <details class="diagnostics">
    <summary>Diagnostics</summary>

    <h4>Access check</h4>
    <table
      v-if="check"
      class="kv"
    >
      <tr><td>Outcome</td><td>{{ check.outcome }}</td></tr>
      <tr><td>Message</td><td>{{ check.message }}</td></tr>
      <tr v-if="check.detail">
        <td>Detail</td><td>{{ check.detail }}</td>
      </tr>
      <tr><td>Permission check</td><td>{{ fmt(check.ssarMs) }}</td></tr>
      <tr><td>Agent card</td><td>{{ fmt(check.cardMs) }}</td></tr>
      <tr v-if="check.card">
        <td>Card</td><td>{{ check.card.name }} v{{ check.card.version || '?' }}, streaming={{ check.card.streaming }}</td>
      </tr>
    </table>
    <p
      v-else
      class="muted"
    >
      Checking…
    </p>

    <h4>Last reply</h4>
    <table
      v-if="outcome"
      class="kv"
    >
      <tr><td>Result</td><td>{{ outcome.result }}{{ outcome.running ? ' (agent may still be running)' : '' }}</td></tr>
      <tr><td>State</td><td>{{ outcome.state || '–' }}</td></tr>
      <tr><td>Task</td><td>{{ outcome.taskId || '–' }}</td></tr>
      <tr><td>HTTP status</td><td>{{ outcome.diag.status || '–' }}</td></tr>
      <tr><td>Response headers after</td><td>{{ fmt(outcome.diag.headersMs) }}</td></tr>
      <tr><td>First event after</td><td>{{ fmt(outcome.diag.firstEventMs) }}</td></tr>
      <tr><td>Events received</td><td>{{ outcome.diag.events }}</td></tr>
      <tr><td>Longest silent gap</td><td>{{ fmt(outcome.diag.longestGapMs) }}</td></tr>
      <tr><td>Total</td><td>{{ fmt(outcome.diag.totalMs) }}</td></tr>
    </table>
    <p
      v-else
      class="muted"
    >
      No finished reply yet.
    </p>

    <h4>Event log ({{ rows.length }})</h4>
    <label class="raw-toggle"><input
      v-model="showRaw"
      type="checkbox"
    > show raw JSON (contains chat content)</label>
    <table class="kv mono">
      <tr
        v-for="r in rows"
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
</template>

<style lang="scss" scoped>
.diagnostics {
  border: 1px solid var(--border);
  border-radius: var(--border-radius);
  padding: 8px 16px;
  margin: 12px 0;
  color: var(--body-text);

  h4 {
    margin: 12px 0 4px;
  }
}

.kv {
  width: 100%;

  td {
    padding: 2px 8px;
    vertical-align: top;
    word-break: break-word;
  }
}

.mono {
  font-family: monospace;
  font-size: 12px;
}

.muted {
  color: var(--muted);
}

.raw-toggle {
  display: block;
  margin: 6px 0;
}

pre {
  white-space: pre-wrap;
  word-break: break-all;
  margin: 4px 0;
}
</style>
