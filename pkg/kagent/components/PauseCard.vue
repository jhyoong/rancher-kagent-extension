<script lang="ts">
// A paused step the user decides: Approve / Reject per tool call (with an
// optional reason on Reject) and the ask_user questions. Emits the decision;
// the page re-reads the step from kagent before sending it. Text only.
// Port of addPause / questionFields in RANK-proxy-webapp's chat.js.
import { defineComponent, PropType } from 'vue';
import { Pause, PauseItem } from '../utils/pause';
import { Choice } from '../utils/decide';
import { byteLen, MAX_REASON_BYTES } from '../utils/limits';
import { NOTICE_CANT_SHOW } from '../utils/normalise';

const MIXED_NOTE = 'Rejecting a tool skips these questions.';
const TOO_LONG_MSG = 'Keep the reason under 1,000 bytes.';
const SUB_NOTE = "Nothing changes until you decide. Approve only what you're comfortable with.";

type Dec = '' | 'approve' | 'reject';

let uid = 0;

export default defineComponent({
  name: 'PauseCard',

  props: {
    pause: {
      type:     Object as PropType<Pause>,
      required: true,
    },
    busy: {
      type:    Boolean,
      default: false,
    },
  },

  emits: ['decide'],

  data() {
    const tools = this.pause.items.filter((it) => it.kind === 'tool');
    const qi = this.pause.items.find((it) => it.kind === 'questions') || null;
    const qs = qi?.questions || [];
    // No prototype: an item key never reads (or misses) an inherited property.
    const decs: Record<string, Dec> = Object.create(null);
    const reasons: Record<string, string> = Object.create(null);

    for (const it of tools) {
      decs[it.key] = '';
      reasons[it.key] = '';
    }

    return {
      name:       `kagent-pause-${ ++uid }`,
      decs,
      reasons,
      /** picked choices per question */
      picks:      qs.map(() => [] as string[]),
      /** free text per question without choices */
      texts:      qs.map(() => ''),
      maxReason:  MAX_REASON_BYTES,
      cantShow:   NOTICE_CANT_SHOW,
      mixedNote:  MIXED_NOTE,
      subNote:    SUB_NOTE,
      tooLongMsg: TOO_LONG_MSG,
    };
  },

  computed: {
    tools(): PauseItem[] {
      return this.pause.items.filter((it) => it.kind === 'tool');
    },

    qi(): PauseItem | null {
      return this.pause.items.find((it) => it.kind === 'questions') || null;
    },

    title(): string {
      const n = this.tools.length;

      if (n === 0) {
        return 'Questions for you';
      }

      return n > 1 ? `kagent wants to run ${ n } tools` : 'kagent wants to run a tool';
    },

    many(): boolean {
      return this.pause.items.length > 1;
    },

    anyReject(): boolean {
      return this.tools.some((it) => this.decs[it.key] === 'reject');
    },

    decided(): boolean {
      return this.tools.every((it) => this.decs[it.key] !== '');
    },

    reasonsOk(): boolean {
      return this.tools.every((it) => !this.tooLong(it.key));
    },

    answers(): string[][] {
      return (this.qi?.questions || []).map((q, i) => {
        if (q.choices && q.choices.length) {
          return q.choices.filter((c) => this.picks[i].includes(c));
        }
        const t = this.texts[i].trim();

        return t ? [t] : [];
      });
    },

    answered(): boolean {
      return this.answers.length > 0 && this.answers.every((a) => a.length > 0);
    },

    canSkip(): boolean {
      return !this.busy && this.decided && this.reasonsOk;
    },

    // A questions item with no questions has nothing to send: only Skip, or
    // a Reject, sends it.
    canSubmit(): boolean {
      return this.canSkip && (!this.qi || this.anyReject || this.answered);
    },

    submitLabel(): string {
      if (this.tools.length === 0) {
        return 'Send answers';
      }

      return this.tools.length > 1 ? 'Send decisions' : 'Send decision';
    },
  },

  methods: {
    bytes(key: string): number {
      return byteLen(this.reasons[key].trim());
    },

    tooLong(key: string): boolean {
      return this.decs[key] === 'reject' && this.bytes(key) > MAX_REASON_BYTES;
    },

    set(key: string, d: Dec) {
      this.decs[key] = d;
      // Leaving Reject drops the reason: a hidden one must not be sent.
      if (d !== 'reject') {
        this.reasons[key] = '';
      }
    },

    setAll(d: Dec) {
      for (const it of this.tools) {
        this.set(it.key, d);
      }
    },

    toggle(i: number, choice: string, multiple: boolean) {
      const cur = this.picks[i];

      if (!multiple) {
        this.picks[i] = [choice];
      } else if (cur.includes(choice)) {
        this.picks[i] = cur.filter((c) => c !== choice);
      } else {
        this.picks[i] = [...cur, choice];
      }
    },

    // isComposing: Enter that confirms an IME composition doesn't send.
    onEnter(e: KeyboardEvent) {
      if (e.key !== 'Enter' || e.isComposing) {
        return;
      }
      e.preventDefault();
      this.emitDecision(false);
    },

    /** Every key, reasons for rejected tools that have one, and the answers
     *  when the questions are answered (not skipped, no tool rejected). */
    emitDecision(skip: boolean) {
      if (skip ? !this.canSkip : !this.canSubmit) {
        return;
      }
      // No prototype, so every key is an own key and is sent.
      const choices: Record<string, Choice> = Object.create(null);
      let answers: string[][] | null = null;

      for (const it of this.tools) {
        const approve = this.decs[it.key] === 'approve';
        const reason = this.reasons[it.key].trim();

        choices[it.key] = !approve && reason ? { approve, reason } : { approve };
      }
      if (this.qi) {
        const approve = !skip && !this.anyReject;

        choices[this.qi.key] = { approve };
        if (approve) {
          answers = this.answers;
        }
      }
      this.$emit('decide', choices, answers);
    },
  },
});
</script>

<template>
  <section
    class="pause"
    :aria-label="title"
  >
    <p class="title">
      {{ title }}
    </p>
    <p
      v-if="tools.length && !pause.unsupported"
      class="muted"
    >
      {{ subNote }}
    </p>

    <div
      v-for="it in tools"
      :key="it.key"
      class="item"
    >
      <p class="name">
        <span class="tool-name">{{ it.name }}</span>
        <span
          v-if="it.subagent"
          class="muted"
        > via {{ it.subagent }}</span>
      </p>
      <pre v-if="it.args">{{ it.args }}</pre>
      <template v-if="!pause.unsupported">
        <div
          class="toggle"
          role="group"
          :aria-label="`Decision for ${ it.name || 'tool' }`"
        >
          <button
            type="button"
            class="btn btn-sm"
            :class="decs[it.key] === 'approve' ? 'role-primary' : 'role-secondary'"
            :aria-pressed="decs[it.key] === 'approve' ? 'true' : 'false'"
            :disabled="busy"
            @click="set(it.key, 'approve')"
          >
            Approve
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :class="decs[it.key] === 'reject' ? 'bg-error' : 'role-secondary'"
            :aria-pressed="decs[it.key] === 'reject' ? 'true' : 'false'"
            :disabled="busy"
            @click="set(it.key, 'reject')"
          >
            Reject
          </button>
        </div>
        <label
          v-if="decs[it.key] === 'reject'"
          class="reason"
        >
          <span class="muted">Reason (optional)</span>
          <input
            v-model="reasons[it.key]"
            type="text"
            placeholder="Tell the agent why"
            :aria-label="`Reason for rejecting ${ it.name || 'tool' } (optional)`"
            :disabled="busy"
            @keydown="onEnter"
          >
          <span
            class="count"
            :class="{ over: tooLong(it.key) }"
          >{{ bytes(it.key) }} / {{ maxReason }}</span>
          <span
            v-if="tooLong(it.key)"
            class="over"
          >{{ tooLongMsg }}</span>
        </label>
      </template>
    </div>

    <div
      v-if="qi"
      class="questions"
    >
      <p
        v-if="tools.length"
        class="title"
      >
        Questions for you
      </p>
      <p
        v-if="qi.subagent"
        class="muted"
      >
        via {{ qi.subagent }}
      </p>
      <p
        v-if="tools.length && anyReject && !pause.unsupported"
        class="muted"
      >
        {{ mixedNote }}
      </p>
      <fieldset
        v-for="(q, i) in qi.questions || []"
        :key="i"
        class="question"
        :disabled="busy || anyReject || !!pause.unsupported"
      >
        <legend>{{ q.question || `Question ${ i + 1 }` }}</legend>
        <template v-if="!pause.unsupported">
          <template v-if="q.choices && q.choices.length">
            <p
              v-if="q.multiple"
              class="muted"
            >
              Choose any that apply
            </p>
            <label
              v-for="(c, j) in q.choices"
              :key="j"
              class="choice"
            >
              <input
                :type="q.multiple ? 'checkbox' : 'radio'"
                :name="`${ name }-q${ i }`"
                :checked="picks[i].includes(c)"
                @change="toggle(i, c, !!q.multiple)"
              >
              {{ c }}
            </label>
          </template>
          <input
            v-else
            v-model="texts[i]"
            type="text"
            placeholder="Your answer"
            :aria-label="`${ q.question || `Question ${ i + 1 }` }: your answer`"
            @keydown="onEnter"
          >
        </template>
      </fieldset>
    </div>

    <p
      v-if="pause.unsupported"
      class="notice"
    >
      {{ cantShow }}
    </p>
    <div
      v-else
      class="actions"
    >
      <template v-if="many && tools.length">
        <button
          type="button"
          class="btn btn-sm role-secondary"
          :disabled="busy"
          @click="setAll('approve')"
        >
          Approve all
        </button>
        <button
          type="button"
          class="btn btn-sm role-secondary"
          :disabled="busy"
          @click="setAll('reject')"
        >
          Reject all
        </button>
      </template>
      <button
        v-if="qi"
        type="button"
        class="btn btn-sm role-secondary"
        :disabled="!canSkip"
        @click="emitDecision(true)"
      >
        Skip
      </button>
      <button
        type="button"
        class="btn btn-sm role-primary"
        :disabled="!canSubmit"
        @click="emitDecision(false)"
      >
        {{ submitLabel }}
      </button>
    </div>
  </section>
</template>

<style lang="scss" scoped>
.pause {
  margin: 8px 10% 8px 0;
  padding: 10px 12px;
  border: 1px solid var(--warning, var(--border));
  border-radius: var(--border-radius);
  background: var(--box-bg);
  color: var(--body-text);
}

.title {
  font-weight: 600;
  margin: 0 0 4px;
}

.muted {
  color: var(--muted);
}

p {
  margin: 4px 0;
}

.item {
  margin: 10px 0;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

.tool-name {
  font-family: monospace;
}

pre {
  margin: 6px 0;
  padding: 8px 10px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 300px;
  overflow: auto;
  background: var(--input-bg);
  border-radius: var(--border-radius);
}

.toggle,
.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
}

.actions {
  justify-content: flex-end;
  margin-top: 12px;
}

.reason {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
}

.count {
  align-self: flex-end;
  font-size: 12px;
  color: var(--muted);

  &.over {
    color: var(--error);
  }
}

.over {
  color: var(--error);
}

.question {
  border: 0;
  padding: 0;
  margin: 8px 0;

  legend {
    font-weight: 600;
    padding: 0;
  }
}

.choice {
  display: block;
  margin: 2px 0;
}

.notice {
  margin-top: 8px;
  color: var(--warning, var(--muted));
}
</style>
