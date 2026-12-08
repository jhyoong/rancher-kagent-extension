<script lang="ts">
// Chat page: picks the agent, checks access, and drives one streamed reply at
// a time through Rancher's cluster proxy. Everything is rendered as text
// ({{ }} interpolation); no v-html anywhere.
import { defineComponent } from 'vue';
// @components/* isn't mapped for TypeScript in this package; same file.
import { Banner } from '@shell/rancher-components/Banner';
import AgentPicker from '../components/AgentPicker.vue';
import Composer from '../components/Composer.vue';
import AgentTurn from '../components/AgentTurn.vue';
import Diagnostics from '../components/Diagnostics.vue';
import PauseCard from '../components/PauseCard.vue';
import { QUERY_AGENT, QUERY_CONVERSATION } from '../config';
import {
  AgentRef, DEFAULT_TARGET, KagentTarget, StreamItem,
  newId, openStream, parseRef, readCsrfCookie, refString, streamBody
} from '../utils/kagent';
import { AgentOption, buildAgentList, listAgents } from '../utils/agents';
import { CheckResult, runCheck } from '../utils/check';
import { ReplyOutcome, runReply } from '../utils/reply';
import { Turn } from '../utils/transcript';
import { Choice } from '../utils/decide';
import { Pause } from '../utils/pause';
import { decidedItems, prepareResume } from '../utils/resume';

const MAX_LOG = 1000;
const STORAGE_PREFIX = 'kagent.agent.';
const CHECKING_MSG = 'Checking kagent access…';

const DEFAULT_AGENT: AgentRef = { namespace: DEFAULT_TARGET.agentNamespace, name: DEFAULT_TARGET.agentName };

/** A turn plus the page's error line for it (outcome.error), and the step
 *  it paused on while that waits for the user. */
interface ChatTurn extends Turn {
  error: string;
  /** set while the turn waits on a decision */
  pause: Pause | null;
  taskId: string;
  /** why the last decision on this turn's step wasn't sent */
  pauseMsg: string;
}

function readStored(key: string): string {
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode, quota): the query still holds it
  }
}

export default defineComponent({
  name: 'KagentChat',

  components: {
    Banner, AgentPicker, Composer, AgentTurn, Diagnostics, PauseCard
  },

  data() {
    return {
      agent:       { ...DEFAULT_AGENT } as AgentRef,
      /** ready agents from kagent; null if the list failed or isn't loaded */
      live:        null as AgentOption[] | null,
      check:       null as CheckResult | null,
      checkSeq:    0,
      /** bumped whenever the conversation is reset; a reply that outlives
       *  its conversation doesn't touch the page */
      epoch:       0,
      contextId:   '',
      turns:       [] as ChatTurn[],
      busy:        false,
      abort:       null as AbortController | null,
      outcome:     null as ReplyOutcome | null,
      log:         [] as StreamItem[],
      checkingMsg: CHECKING_MSG,
    };
  },

  computed: {
    clusterId(): string {
      return this.$route.params.cluster as string;
    },

    target(): KagentTarget {
      return {
        clusterId:      this.clusterId,
        namespace:      DEFAULT_TARGET.namespace,
        service:        DEFAULT_TARGET.service,
        agentNamespace: this.agent.namespace,
        agentName:      this.agent.name,
      };
    },

    storageKey(): string {
      return `${ STORAGE_PREFIX }${ this.clusterId }`;
    },

    options(): AgentOption[] {
      return buildAgentList(this.live, this.agent, DEFAULT_AGENT);
    },

    ready(): boolean {
      return this.check?.outcome === 'ready';
    },
  },

  watch: {
    clusterId() {
      this.init();
    },
  },

  mounted() {
    this.init();
  },

  beforeUnmount() {
    this.abort?.abort();
  },

  methods: {
    csrf(): string {
      // Same source the dashboard's axios plugin uses, with a direct cookie read as fallback.
      const fromStore = this.$store.getters['cookies/get']?.({ key: 'CSRF', options: { parseJSON: false } });

      return fromStore || readCsrfCookie();
    },

    /** ?agent=ns/name, else the stored choice for this cluster, else the default. */
    initialAgent(): AgentRef {
      const q = this.$route.query[QUERY_AGENT];
      const fromQuery = typeof q === 'string' ? parseRef(q) : null;

      return fromQuery || parseRef(readStored(this.storageKey)) || { ...DEFAULT_AGENT };
    },

    init() {
      this.abort?.abort();
      this.agent = this.initialAgent();
      this.live = null;
      this.reset();
      this.loadAgents();
      this.refreshCheck();
    },

    async loadAgents() {
      const clusterId = this.clusterId;
      let live: AgentOption[] | null;

      try {
        const agents = await listAgents(this.target, this.csrf());

        live = agents.filter((a) => a.ready).map((a) => ({ ref: { namespace: a.namespace, name: a.name }, description: a.description }));
      } catch {
        live = null;
      }
      if (clusterId === this.clusterId) {
        this.live = live;
      }
    },

    async refreshCheck() {
      const seq = ++this.checkSeq;
      const isDefault = refString(this.agent) === refString(DEFAULT_AGENT);

      this.check = null;
      const result = await runCheck(this.target, this.csrf(), isDefault);

      // A newer check (agent or cluster changed meanwhile) wins.
      if (seq === this.checkSeq) {
        this.check = result;
      }
    },

    onAgent(ref: AgentRef) {
      if (this.busy || refString(ref) === refString(this.agent)) {
        return;
      }
      this.agent = ref;
      writeStored(this.storageKey, refString(ref));
      const query = { ...this.$route.query };

      query[QUERY_AGENT] = refString(ref);
      delete query[QUERY_CONVERSATION];
      this.$router.replace({ query }).catch(() => undefined);
      this.newConversation();
      this.refreshCheck();
    },

    newConversation() {
      if (!this.busy) {
        this.reset();
      }
    },

    reset() {
      this.epoch++;
      this.contextId = '';
      this.turns = [];
      this.outcome = null;
      this.log = [];
    },

    stop() {
      this.abort?.abort();
    },

    async send(text: string) {
      if (this.busy || !this.ready) {
        return;
      }
      if (!this.contextId) {
        this.contextId = newId();
      }
      const contextId = this.contextId;
      const body = streamBody({ text, contextId });

      await this.reply(text, body);
    },

    /**
     * Decides the step turns[i] paused on. The step is re-read from kagent
     * and the decision checked against that before anything is sent; busy
     * locks the card and the composer meanwhile.
     */
    async decide(i: number, choices: Record<string, Choice>, answers: string[][] | null) {
      const t = this.turns[i];

      if (this.busy || !this.ready || !t || !t.pause) {
        return;
      }
      const epoch = this.epoch;
      const target = this.target;
      const csrf = this.csrf();
      const contextId = this.contextId;

      this.busy = true;
      t.pauseMsg = '';
      let res: Awaited<ReturnType<typeof prepareResume>>;

      try {
        res = await prepareResume(target, csrf, contextId, t.taskId, choices, answers);
      } finally {
        this.busy = false;
      }
      if (epoch !== this.epoch) {
        return; // conversation changed meanwhile
      }
      if ('refusal' in res) {
        t.pauseMsg = res.message;
        // A bad request leaves the card for the user to fix, and a failed
        // history read for a retry; stale, forbidden and expired mean this
        // card can't be decided from here any more.
        if (res.refusal !== 'bad-request' && res.refusal !== 'failed') {
          t.pause = null;
        }
        if (res.refusal === 'expired' || res.refusal === 'forbidden') {
          this.check = { outcome: res.refusal === 'expired' ? 'expired' : 'no-access', message: res.message };
        }

        return;
      }
      // The card becomes the decided items, as validated; the resumed reply
      // follows as a turn without a user line.
      t.pause = null;
      t.items.push(...decidedItems(res.pause, choices, answers));
      await this.reply('', res.body);
    },

    /** Runs one streamed reply into a new turn showing user (empty for a
     *  resumed step). */
    async reply(user: string, body: object) {
      const target = this.target;
      const csrf = this.csrf();
      const epoch = this.epoch;

      this.busy = true;
      this.outcome = null;
      this.log = [];
      this.turns.push({
        user, items: [], state: '', error: '', pause: null, taskId: '', pauseMsg: ''
      });
      // The reactive proxy, not the raw object: runReply mutates turn.items
      // in place and those changes must render while the reply streams.
      const turn = this.turns[this.turns.length - 1];
      const abort = new AbortController();

      this.abort = abort;
      try {
        const outcome = await runReply(
          (signal) => openStream(target, csrf, body, signal),
          turn,
          {
            signal:   abort.signal,
            onChange: () => undefined, // turn is reactive
            onItem:   (it) => {
              if (epoch === this.epoch && this.log.length < MAX_LOG) {
                this.log.push(it);
              }
            },
          }
        );

        if (epoch !== this.epoch) {
          return; // cluster changed mid-reply
        }
        this.outcome = outcome;
        turn.error = outcome.error || '';
        if (outcome.pause) {
          turn.pause = outcome.pause;
          turn.taskId = outcome.taskId;
        }
        // The session or the role went away: block the composer like the
        // access check would, instead of letting every send fail.
        if (outcome.result === 'expired' || outcome.result === 'no-access') {
          this.check = { outcome: outcome.result, message: outcome.error || '' };
        }
        // outcome.running (kagent may still be working): following the stored
        // transcript comes with history (Task 10); for now the error is shown
        // and the composer re-enabled.
      } finally {
        if (this.abort === abort) {
          this.abort = null;
        }
        this.busy = false;
      }
    },
  },
});
</script>

<template>
  <div class="kagent-chat">
    <div class="head">
      <h1>kagent <span class="muted">· {{ clusterId }}</span></h1>
      <AgentPicker
        :options="options"
        :model-value="agent"
        :disabled="busy"
        @update:model-value="onAgent"
      />
      <button
        class="btn btn-sm role-secondary"
        :disabled="busy"
        @click="newConversation"
      >
        New conversation
      </button>
    </div>

    <Banner
      v-if="!check"
      color="info"
    >
      {{ checkingMsg }}
    </Banner>
    <Banner
      v-else-if="!ready"
      color="error"
    >
      {{ check.message }}
    </Banner>

    <div class="conversation">
      <template
        v-for="(t, i) in turns"
        :key="i"
      >
        <AgentTurn :turn="t" />
        <div
          v-if="t.error"
          class="turn-error"
        >
          {{ t.error }}
        </div>
        <PauseCard
          v-if="t.pause"
          :pause="t.pause"
          :busy="busy || !ready"
          @decide="(choices, answers) => decide(i, choices, answers)"
        />
        <div
          v-if="t.pauseMsg"
          class="turn-error"
        >
          {{ t.pauseMsg }}
        </div>
      </template>
    </div>

    <Composer
      :disabled="!ready"
      :busy="busy"
      @send="send"
      @stop="stop"
    />

    <Diagnostics
      :check="check"
      :outcome="outcome"
      :log="log"
    />
  </div>
</template>

<style lang="scss" scoped>
.kagent-chat {
  max-width: 1100px;
  color: var(--body-text);
}

.head {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 12px;

  h1 {
    margin: 0;
    flex: 1 1 auto;
  }
}

.muted {
  color: var(--muted);
}

.conversation {
  margin: 12px 0;
}

.turn-error {
  color: var(--error);
  border-left: 3px solid var(--error);
  padding: 4px 12px;
  margin: 4px 10% 12px 0;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
