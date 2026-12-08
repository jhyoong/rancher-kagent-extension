<script lang="ts">
// One exchange: the user's message and the agent's items, rendered by type.
// Text is plain {{ }} for now (Markdown arrives in Task 7); ask/approval
// items get their own rendering with the pause UI (Task 9).
import { defineComponent, PropType } from 'vue';
import { Turn } from '../utils/transcript';

export default defineComponent({
  name: 'AgentTurn',

  props: {
    turn: {
      type:     Object as PropType<Turn>,
      required: true,
    },
  },
});
</script>

<template>
  <div class="turn">
    <div class="msg user">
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
        {{ it.text }}
      </div>
      <details
        v-else-if="it.type === 'tool'"
        class="tool"
        :class="{ 'tool-error': it.isError }"
      >
        <summary>
          <span class="tool-name">{{ it.name }}</span>
          <span class="muted"> {{ it.summary }}</span>
          <span class="muted"> {{ it.result === undefined ? '(running…)' : (it.isError ? '(error)' : '(done)') }}</span>
        </summary>
        <pre v-if="it.args">{{ it.args }}</pre>
        <pre v-if="it.result !== undefined">{{ it.result }}</pre>
      </details>
      <div
        v-else-if="it.type === 'notice'"
        class="notice muted"
      >
        {{ it.text }}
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

.tool {
  margin: 4px 10% 4px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--border);

  .tool-name {
    font-family: monospace;
  }

  pre {
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 300px;
    overflow: auto;
  }
}

.tool-error {
  border-left-color: var(--error);
}
</style>
