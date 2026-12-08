<script lang="ts">
// The agent's past conversations, grouped by day. Titles come from kagent
// (and so from the agent): rendered as text only.
import { defineComponent, PropType } from 'vue';
import { Conversation, DayLabel } from '../utils/history';

const NOT_LISTED = "kagent didn't list conversations for this agent.";
const LOADING = 'Loading conversations…';
const EMPTY = 'No conversations yet.';

export default defineComponent({
  name: 'KagentHistoryList',

  props: {
    groups: {
      type:    Array as PropType<{ label: DayLabel; items: Conversation[] }[]>,
      default: () => [],
    },
    selectedId: {
      type:    String,
      default: '',
    },
    loading: {
      type:    Boolean,
      default: false,
    },
    notListed: {
      type:    Boolean,
      default: false,
    },
    error: {
      type:    String,
      default: '',
    },
  },

  emits: ['open', 'new'],

  data() {
    return {
      notListedMsg: NOT_LISTED,
      loadingMsg:   LOADING,
      emptyMsg:     EMPTY,
    };
  },
});
</script>

<template>
  <nav class="history">
    <button
      class="btn btn-sm role-secondary new"
      @click="$emit('new')"
    >
      New conversation
    </button>

    <p
      v-if="error"
      class="msg error"
    >
      {{ error }}
    </p>
    <p
      v-else-if="notListed"
      class="msg"
    >
      {{ notListedMsg }}
    </p>
    <p
      v-else-if="loading && !groups.length"
      class="msg"
    >
      {{ loadingMsg }}
    </p>
    <p
      v-else-if="!groups.length"
      class="msg"
    >
      {{ emptyMsg }}
    </p>

    <template
      v-for="g in groups"
      :key="g.label"
    >
      <h3 class="group">
        {{ g.label }}
      </h3>
      <ul>
        <li
          v-for="c in g.items"
          :key="c.id"
        >
          <a
            href="#"
            :class="{ selected: c.id === selectedId }"
            :title="c.title"
            :aria-current="c.id === selectedId ? 'page' : undefined"
            @click.prevent="$emit('open', c.id)"
          >{{ c.title }}</a>
        </li>
      </ul>
    </template>
  </nav>
</template>

<style lang="scss" scoped>
.history {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.new {
  margin-bottom: 8px;
}

.msg {
  color: var(--muted);
  margin: 4px 0;

  &.error {
    color: var(--error);
  }
}

.group {
  font-size: 12px;
  text-transform: uppercase;
  color: var(--muted);
  margin: 12px 0 4px;
}

ul {
  list-style: none;
  margin: 0;
  padding: 0;
}

a {
  display: block;
  padding: 4px 8px;
  border-radius: 4px;
  color: var(--body-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:hover {
    background: var(--accent-btn);
  }

  &.selected {
    background: var(--primary);
    color: var(--primary-text);
  }
}
</style>
