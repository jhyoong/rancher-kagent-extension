<script lang="ts">
// One tool call as a collapsed row (name, summary, state); expands to the
// arguments and the result. All values are shown as text only.
import { defineComponent, PropType } from 'vue';
import { ToolItem } from '../utils/transcript';

export default defineComponent({
  name: 'ToolStep',

  props: {
    item: {
      type:     Object as PropType<ToolItem>,
      required: true,
    },
  },

  computed: {
    running(): boolean {
      return this.item.result === undefined;
    },

    stateLabel(): string {
      if (this.running) {
        return 'Running';
      }

      return this.item.isError ? 'Failed' : 'Done';
    },
  },
});
</script>

<template>
  <details
    class="tool"
    :class="{ 'tool-error': item.isError, running }"
  >
    <summary>
      <span
        v-if="running"
        class="spinner"
        role="status"
        :aria-label="stateLabel"
      />
      <span
        v-else-if="item.isError"
        class="state err"
        :aria-label="stateLabel"
      >&#10007;</span>
      <span
        v-else
        class="state ok"
        :aria-label="stateLabel"
      >&#10003;</span>
      <span class="tool-name">{{ item.name }}</span>
      <span
        v-if="item.summary"
        class="muted"
      > &middot; {{ item.summary }}</span>
    </summary>
    <pre v-if="item.args">{{ item.args }}</pre>
    <pre
      v-if="item.result !== undefined"
      class="result"
    >{{ item.result }}</pre>
  </details>
</template>

<style lang="scss" scoped>
.tool {
  margin: 4px 10% 4px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--border);

  summary {
    cursor: pointer;
  }

  .tool-name {
    font-family: monospace;
  }

  .muted {
    color: var(--muted);
  }

  .state {
    display: inline-block;
    width: 1.2em;
  }

  .state.err {
    color: var(--error);
  }

  .spinner {
    display: inline-block;
    box-sizing: border-box;
    width: 0.9em;
    height: 0.9em;
    margin-right: 0.3em;
    vertical-align: -0.1em;
    border: 2px solid var(--border);
    border-top-color: var(--body-text);
    border-radius: 50%;
    animation: tool-spin 0.9s linear infinite;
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

.tool-error {
  border-left-color: var(--error);

  pre.result {
    color: var(--error);
  }
}

@keyframes tool-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .tool .spinner {
    animation-duration: 3s;
  }
}
</style>
