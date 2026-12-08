<script lang="ts">
// One exchange: the user's message and the agent's items, rendered by type.
// Agent text goes through Markdown (DOM nodes only), tool calls through
// ToolStep; ask/approval items get their own rendering with the pause UI
// (Task 9).
import { defineComponent, PropType } from 'vue';
import { Turn } from '../utils/transcript';
import Markdown from './Markdown.vue';
import ToolStep from './ToolStep.vue';

export default defineComponent({
  name: 'AgentTurn',

  components: { Markdown, ToolStep },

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
</style>
