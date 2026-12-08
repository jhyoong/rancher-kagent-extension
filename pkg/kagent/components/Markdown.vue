<script lang="ts">
// Renders agent text through the vendored markdown.js, which builds DOM nodes
// only (no HTML strings), so the text can never inject markup.
import { defineComponent } from 'vue';
import Markdown from '../utils/markdown';

export default defineComponent({
  name: 'AgentMarkdown',

  props: {
    text: {
      type:     String,
      required: true,
    },
  },

  watch: {
    text() {
      this.draw();
    },
  },

  mounted() {
    this.draw();
  },

  methods: {
    draw() {
      const host = this.$refs.host as HTMLElement | undefined;

      if (!host) {
        return;
      }
      host.replaceChildren(Markdown.render(this.text, document));
    },
  },
});
</script>

<template>
  <div
    ref="host"
    class="md"
  />
</template>

<style lang="scss" scoped>
.md {
  overflow-wrap: anywhere;

  :deep(> :last-child) {
    margin-bottom: 0;
  }

  :deep(> :first-child) {
    margin-top: 0;
  }

  :deep(p),
  :deep(ul),
  :deep(ol),
  :deep(pre),
  :deep(table),
  :deep(blockquote) {
    margin: 0 0 12px;
  }

  :deep(h1),
  :deep(h2),
  :deep(h3) {
    margin: 16px 0 8px;
    font-size: 1.05rem;
  }

  :deep(h1) {
    font-size: 1.25rem;
  }

  :deep(h2) {
    font-size: 1.15rem;
  }

  :deep(ul),
  :deep(ol) {
    padding-left: 1.4em;
  }

  :deep(li + li) {
    margin-top: 4px;
  }

  :deep(code) {
    padding: 1px 5px;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
  }

  :deep(pre) {
    padding: 10px 12px;
    overflow-x: auto;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
  }

  :deep(pre code) {
    padding: 0;
    background: none;
    border: 0;
    white-space: pre;
    overflow-wrap: normal;
  }

  :deep(.md-code) {
    position: relative;
    margin: 0 0 12px;
  }

  :deep(.md-code pre) {
    margin: 0;
    padding-top: 30px;
  }

  :deep(.md-copy) {
    position: absolute;
    top: 4px;
    right: 6px;
    padding: 2px 8px;
    font: inherit;
    font-size: 12px;
    color: var(--body-text);
    background: var(--box-bg);
    border: 1px solid var(--border);
    border-radius: var(--border-radius);
    cursor: pointer;
  }

  :deep(table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    border-collapse: collapse;
  }

  :deep(th),
  :deep(td) {
    padding: 6px 10px;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }

  :deep(th) {
    font-weight: 600;
    color: var(--muted);
  }

  :deep(blockquote) {
    padding-left: 12px;
    color: var(--muted);
    border-left: 3px solid var(--border);
  }
}
</style>
