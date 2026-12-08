<script lang="ts">
import { defineComponent, PropType } from 'vue';
import { AgentRef, parseRef, refString } from '../utils/kagent';
import { AgentOption } from '../utils/agents';

export default defineComponent({
  name: 'AgentPicker',

  props: {
    options: {
      type:     Array as PropType<AgentOption[]>,
      required: true,
    },
    modelValue: {
      type:     Object as PropType<AgentRef>,
      required: true,
    },
    disabled: {
      type:    Boolean,
      default: false,
    },
  },

  emits: ['update:modelValue'],

  computed: {
    selected(): string {
      return refString(this.modelValue);
    },
  },

  methods: {
    refString,

    onChange(e: Event) {
      const ref = parseRef((e.target as HTMLSelectElement).value);

      if (ref && refString(ref) !== this.selected) {
        this.$emit('update:modelValue', ref);
      }
    },
  },
});
</script>

<template>
  <label class="agent-picker">
    <span class="label">Agent</span>
    <select
      :value="selected"
      :disabled="disabled"
      @change="onChange"
    >
      <option
        v-for="o in options"
        :key="refString(o.ref)"
        :value="refString(o.ref)"
        :title="o.description"
      >
        {{ refString(o.ref) }}
      </option>
    </select>
  </label>
</template>

<style lang="scss" scoped>
.agent-picker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;

  .label {
    color: var(--body-text);
  }

  select {
    min-width: 240px;
    background: var(--input-bg);
    color: var(--body-text);
    border: 1px solid var(--border);
  }
}
</style>
