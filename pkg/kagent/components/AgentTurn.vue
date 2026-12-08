<script lang="ts">
// One exchange: the user's message and the agent's items, rendered by type.
// Agent text goes through Markdown (DOM nodes only), tool calls through
// ToolStep; decided approvals and questions as text. A turn that resumes a
// paused step has no user line.
import { defineComponent, PropType } from 'vue';
import { ApprovalItem, Turn } from '../utils/transcript';
import Markdown from './Markdown.vue';
import ToolStep from './ToolStep.vue';

const NO_ANSWER = '(no answer)';

export default defineComponent({
  name: 'AgentTurn',

  components: { Markdown, ToolStep },

  props: {
    turn: {
      type:     Object as PropType<Turn>,
      required: true,
    },
  },

  methods: {
    /** "Approved <name>" or "Rejected <name>: <reason>". */
    approvalLine(it: ApprovalItem): string {
      if (it.approved) {
        return `Approved ${ it.name }`;
      }

      return it.reason ? `Rejected ${ it.name }: ${ it.reason }` : `Rejected ${ it.name }`;
    },

    answerText(answers: string[][] | undefined, k: number): string {
      const a = (answers && answers[k]) || [];

      return a.length ? a.join(', ') : NO_ANSWER;
    },
  },
});
</script>

<template>
  <div class="turn">
    <div
      v-if="turn.user"
      class="msg user"
    >
      {{ turn.user }}
    </div>
    <template
      v-for="(it, j) in turn.items"
      :key="j"
    >
      <div
        v-if="it.type === 'text'"
        class="msg agent"
        :class="{ partial: it.partial }"
      >
        <Markdown :text="it.text" />
      </div>
      <ToolStep
        v-else-if="it.type === 'tool'"
        :item="it"
      />
      <div
        v-else-if="it.type === 'notice'"
        class="notice muted"
      >
        {{ it.text }}
      </div>
      <details
        v-else-if="it.type === 'approval'"
        class="decided"
        :class="it.approved ? 'approved' : 'rejected'"
      >
        <summary>
          {{ approvalLine(it) }}<span
            v-if="it.subagent"
            class="muted"
          > via {{ it.subagent }}</span>
        </summary>
        <pre v-if="it.args">{{ it.args }}</pre>
      </details>
      <div
        v-else-if="it.type === 'ask'"
        class="decided"
        :class="{ rejected: it.skipped }"
      >
        <p class="ask-title">
          Questions
          <span
            v-if="it.subagent"
            class="muted"
          > via {{ it.subagent }}</span>
          <span class="muted"> · {{ it.skipped ? 'Skipped' : 'Answered' }}</span>
        </p>
        <div
          v-for="(q, k) in it.questions"
          :key="k"
          class="ask-q"
        >
          <p class="ask-question">
            {{ q.question || `Question ${ k + 1 }` }}
          </p>
          <p
            v-if="!it.skipped"
            class="ask-answer"
          >
            {{ answerText(it.answers, k) }}
          </p>
        </div>
      </div>
    </template>
  </div>
</template>

<style lang="scss" scoped>
.turn {
  margin: 12px 0;
}

.msg {
  white-space: pre-wrap;
  word-break: break-word;
  padding: 8px 12px;
  border-radius: var(--border-radius);
  margin: 4px 0;
  color: var(--body-text);
}

.msg.user {
  background: var(--primary-light-bg, var(--box-bg));
  margin-left: 20%;
}

.msg.agent {
  white-space: normal;
  background: var(--box-bg);
  margin-right: 10%;
}

.msg.partial {
  opacity: 0.75;
}

.muted {
  color: var(--muted);
}

.notice {
  margin: 4px 0;
  font-size: 12px;
}

.decided {
  margin: 4px 10% 4px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--success, var(--border));
  word-break: break-word;

  &.rejected {
    border-left-color: var(--error);
  }

  summary {
    cursor: pointer;
  }

  p {
    margin: 2px 0;
  }

  pre {
    margin: 6px 0 0;
    padding: 8px 10px;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 300px;
    overflow: auto;
    background: var(--input-bg);
    border-radius: var(--border-radius);
  }
}

.ask-question {
  font-weight: 600;
}
</style>
