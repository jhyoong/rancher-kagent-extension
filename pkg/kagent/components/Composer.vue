<script lang="ts">
import { defineComponent } from 'vue';
import { byteLen, MAX_MESSAGE_BYTES } from '../utils/limits';

const PLACEHOLDER = 'Message the agent (Enter to send, Shift+Enter for a new line)';

export default defineComponent({
  name: 'KagentComposer',

  props: {
    disabled: {
      type:    Boolean,
      default: false,
    },
    busy: {
      type:    Boolean,
      default: false,
    },
    /** placeholder in place of the default one, e.g. while a step waits */
    hint: {
      type:    String,
      default: '',
    },
  },

  emits: ['send', 'stop'],

  data() {
    return {
      draft:       '',
      placeholder: PLACEHOLDER,
      max:         MAX_MESSAGE_BYTES,
    };
  },

  computed: {
    bytes(): number {
      return byteLen(this.draft);
    },

    tooLong(): boolean {
      return this.bytes > MAX_MESSAGE_BYTES;
    },

    canSend(): boolean {
      return !this.disabled && !this.busy && !this.tooLong && this.draft.trim() !== '';
    },
  },

  methods: {
    send() {
      if (!this.canSend) {
        return;
      }
      const text = this.draft.trim();

      this.draft = '';
      this.$emit('send', text);
    },

    onKey(e: KeyboardEvent) {
      // isComposing: Enter that confirms an IME composition doesn't send.
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send();
      }
    },
  },
});
</script>

<template>
  <div class="composer">
    <textarea
      v-model="draft"
      rows="3"
      :placeholder="hint || placeholder"
      :disabled="disabled || busy"
      @keydown="onKey"
    />
    <div class="side">
      <span
        class="count"
        :class="{ over: tooLong }"
      >{{ bytes }} / {{ max }}</span>
      <button
        v-if="busy"
        class="btn role-secondary"
        @click="$emit('stop')"
      >
        Stop
      </button>
      <button
        v-else
        class="btn role-primary"
        :disabled="!canSend"
        @click="send"
      >
        Send
      </button>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.composer {
  display: flex;
  gap: 8px;
  align-items: flex-end;

  textarea {
    flex: 1;
    background: var(--input-bg);
    color: var(--body-text);
    border: 1px solid var(--border);
  }
}

.side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
}

.count {
  font-size: 12px;
  color: var(--muted);

  &.over {
    color: var(--error);
  }
}
</style>
