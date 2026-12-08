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
import HistoryList from '../components/HistoryList.vue';
import { QUERY_AGENT, QUERY_CONVERSATION } from '../config';
import {
  AgentRef, DEFAULT_TARGET, KagentTarget, StreamItem,
  newId, openStream, parseRef, readCsrfCookie, refString, streamBody
} from '../utils/kagent';
import { AgentOption, buildAgentList, listAgents } from '../utils/agents';
import { CheckResult, runCheck, EXPIRED_MSG } from '../utils/check';
import { ReplyOutcome, runReply } from '../utils/reply';
import { Turn } from '../utils/transcript';
import { Choice } from '../utils/decide';
import { Pause, validUuid } from '../utils/pause';
import { decidedItems, FORBIDDEN_MSG, prepareResume } from '../utils/resume';
import {
  Conversation, FOLLOW_INTERVAL_MS, FOLLOW_TRIES, HistoryError,
  followTranscript, getTranscript, groupByDay, listConversations, retryFailed
} from '../utils/history';
import { Transcript } from '../utils/normalise';
import { MAX_REPLY_MS } from '../utils/limits';

const MAX_LOG = 1000;
const STORAGE_PREFIX = 'kagent.agent.';
const CHECKING_MSG = 'Checking kagent access…';
const WORKING_MSG = 'kagent is still working on this reply…';
const LOADING_CONV_MSG = 'Loading conversation…';
const LIST_FAILED_MSG = "Couldn't load conversations.";
const CONV_NOT_FOUND_MSG = 'Conversation not found. Start a new conversation.';
const CONV_FAILED_MSG = "Couldn't load conversation history. Open it again to retry.";
const PENDING_MSG = 'Answer the request above to continue';
const RELOAD_FAILED_MSG = "Couldn't reload this conversation after the decision failed; it may not have reached kagent. Open the conversation again to see where it is.";
const FOLLOW_FAILED_MSG = "Couldn't follow this reply; kagent may still be working on it. Open the conversation again to see where it is.";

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

/** The page's turns for a stored transcript; the last one carries what the
 *  conversation is waiting on, if anything. */
function chatTurns(tr: Transcript): ChatTurn[] {
  const turns: ChatTurn[] = tr.turns.map((t) => ({
    ...t, error: '', pause: null, taskId: '', pauseMsg: ''
  }));

  if (tr.pending) {
    if (!turns.length) {
      turns.push({
        user: '', items: [], state: '', error: '', pause: null, taskId: '', pauseMsg: ''
      });
    }
    const last = turns[turns.length - 1];

    last.pause = tr.pending.pause;
    last.taskId = tr.pending.taskId;
  }

  return turns;
}

function historyCode(e: unknown): string {
  return e instanceof HistoryError ? e.code : 'failed';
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
    Banner, AgentPicker, Composer, AgentTurn, Diagnostics, PauseCard, HistoryList
  },

  data() {
    return {
      agent:          { ...DEFAULT_AGENT } as AgentRef,
      /** ready agents from kagent; null if the list failed or isn't loaded */
      live:           null as AgentOption[] | null,
      check:          null as CheckResult | null,
      checkSeq:       0,
      /** bumped whenever the conversation is reset; a reply that outlives
       *  its conversation doesn't touch the page */
      epoch:          0,
      contextId:      '',
      turns:          [] as ChatTurn[],
      busy:           false,
      abort:          null as AbortController | null,
      outcome:        null as ReplyOutcome | null,
      log:            [] as StreamItem[],
      checkingMsg:    CHECKING_MSG,
      workingMsg:     WORKING_MSG,
      loadingConvMsg: LOADING_CONV_MSG,
      pendingMsg:     PENDING_MSG,

      // Sidebar: the agent's conversations as last listed, at listedAt.
      conversations:  [] as Conversation[],
      listedAt:       0,
      notListed:      false,
      historyLoading: false,
      historyError:   '',
      historySeq:     0,

      /** opening a stored conversation */
      loadingConv: false,
      /** following a turn kagent hasn't finished; no new message meanwhile */
      following:   false,
      followAbort: null as AbortController | null,
      /** why the open conversation couldn't be loaded or followed */
      convMsg:     '',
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

    /** no new message or decision: a reply streams, or kagent may still be
     *  working on the conversation's last turn */
    held(): boolean {
      return this.busy || this.following || this.loadingConv;
    },

    /** the last turn waits on a decision (an unsupported one too): only its
     *  card takes input, as in kagent's own UI. A new message would start a
     *  task beside the paused one. */
    pending(): boolean {
      const last = this.turns[this.turns.length - 1];

      return !!last && !!last.pause;
    },

    groups(): ReturnType<typeof groupByDay> {
      return groupByDay(this.conversations, this.listedAt);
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
    // The epoch first: an aborted reply ends cancelled with running:true and
    // would otherwise start a follow on the unmounted page.
    this.epoch++;
    this.abort?.abort();
    this.stopFollowing();
    this.historySeq++;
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
      this.loadHistory();
      const c = this.$route.query[QUERY_CONVERSATION];

      if (typeof c === 'string' && validUuid(c)) {
        this.openConversation(c);
      }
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
      this.reset();
      this.refreshCheck();
      this.loadHistory();
    },

    newConversation() {
      if (!this.busy) {
        this.reset();
        this.setQueryConversation('');
      }
    },

    reset() {
      this.epoch++;
      this.stopFollowing();
      this.contextId = '';
      this.turns = [];
      this.outcome = null;
      this.log = [];
      this.loadingConv = false;
      this.convMsg = '';
    },

    /** Sets ?c= to id, or drops it for ''. */
    setQueryConversation(id: string) {
      const query = { ...this.$route.query };

      if ((query[QUERY_CONVERSATION] || '') === id) {
        return;
      }
      if (id) {
        query[QUERY_CONVERSATION] = id;
      } else {
        delete query[QUERY_CONVERSATION];
      }
      this.$router.replace({ query }).catch(() => undefined);
    },

    /** The session or the role went away: block the page like the access
     *  check would. */
    lostAccess(code: string): boolean {
      if (code === 'expired') {
        this.check = { outcome: 'expired', message: EXPIRED_MSG };
      } else if (code === 'forbidden') {
        this.check = { outcome: 'no-access', message: FORBIDDEN_MSG };
      } else {
        return false;
      }

      return true;
    },

    /** Lists the agent's conversations for the sidebar. A conversation
     *  started here gets its ?c= once kagent lists it. */
    async loadHistory() {
      const seq = ++this.historySeq;
      const target = this.target;
      const csrf = this.csrf();

      this.historyLoading = true;
      this.historyError = '';
      try {
        const { list, notListed } = await listConversations(target, csrf);

        if (seq !== this.historySeq) {
          return;
        }
        this.conversations = list;
        this.notListed = notListed;
        this.listedAt = Date.now();
        if (this.contextId && list.some((c) => c.id === this.contextId)) {
          this.setQueryConversation(this.contextId);
        }
      } catch (e) {
        if (seq !== this.historySeq) {
          return;
        }
        const code = historyCode(e);

        this.conversations = [];
        this.notListed = false;
        this.historyError = code === 'expired' ? EXPIRED_MSG : code === 'forbidden' ? FORBIDDEN_MSG : LIST_FAILED_MSG;
      } finally {
        if (seq === this.historySeq) {
          this.historyLoading = false;
        }
      }
    },

    /** Replaces the turns with conversation id as kagent stored it, and
     *  follows it if its last turn is still running. */
    async openConversation(id: string) {
      if (this.busy || !validUuid(id)) {
        return;
      }
      this.reset();
      this.contextId = id;
      this.setQueryConversation(id);
      const epoch = this.epoch;
      const target = this.target;
      const csrf = this.csrf();

      this.loadingConv = true;
      let tr: Transcript;

      try {
        tr = await getTranscript(target, csrf, id);
      } catch (e) {
        if (epoch !== this.epoch) {
          return;
        }
        const code = historyCode(e);

        this.loadingConv = false;
        this.contextId = '';
        if (!this.lostAccess(code)) {
          this.convMsg = code === 'not-found' ? CONV_NOT_FOUND_MSG : CONV_FAILED_MSG;
        }
        if (code === 'not-found') {
          this.setQueryConversation('');
        }

        return;
      }
      if (epoch !== this.epoch) {
        return;
      }
      this.loadingConv = false;
      this.turns = chatTurns(tr);
      if (tr.running) {
        this.follow(false);
      }
    },

    stopFollowing() {
      this.followAbort?.abort();
      this.followAbort = null;
      this.following = false;
    },

    /**
     * Re-reads the conversation until kagent is done with its last turn,
     * holding the composer meanwhile. An opened conversation (live false)
     * shows every read; after a live reply the streamed turns stay until the
     * stored transcript settles and replaces them. A conversation kagent
     * never stored (stopped before it got the message) is not-found: the
     * live turns stay and the composer comes back. A failed read (flaky
     * ingress) is retried FOLLOW_TRIES times before the follow gives up.
     */
    async follow(live: boolean) {
      this.stopFollowing();
      const abort = new AbortController();
      const epoch = this.epoch;
      const target = this.target;
      const csrf = this.csrf();
      const contextId = this.contextId;
      let settled: Transcript | null = null;

      this.followAbort = abort;
      this.following = true;
      try {
        const load = retryFailed(() => getTranscript(target, csrf, contextId), {
          tries: FOLLOW_TRIES, intervalMs: FOLLOW_INTERVAL_MS, signal: abort.signal
        });

        settled = await followTranscript(load, {
          intervalMs: FOLLOW_INTERVAL_MS,
          maxMs:      MAX_REPLY_MS,
          signal:     abort.signal,
          onUpdate:   (t) => {
            if (!live && epoch === this.epoch) {
              this.turns = chatTurns(t);
            }
          },
        });
      } catch (e) {
        if (!abort.signal.aborted && epoch === this.epoch) {
          const code = historyCode(e);

          if (code !== 'not-found' && !this.lostAccess(code)) {
            this.convMsg = FOLLOW_FAILED_MSG;
          }
        }
      } finally {
        if (this.followAbort === abort) {
          this.followAbort = null;
          this.following = false;
        }
      }
      if (settled && epoch === this.epoch) {
        this.turns = chatTurns(settled);
        this.loadHistory();
      }
    },

    stop() {
      this.abort?.abort();
    },

    async send(text: string) {
      if (this.held || this.pending || !this.ready) {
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

      if (this.held || !this.ready || !t || !t.pause) {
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
      const out = await this.reply('', res.body);

      // The reply failed before kagent took the decision, or may have: show
      // the conversation as kagent has it, so a still-pending card comes
      // back instead of the decided items. A running reply (cut off,
      // stopped) is followed and settles on its own.
      if (out && !out.running && out.result !== 'completed' && out.result !== 'input-required' && epoch === this.epoch) {
        await this.reload(out.error || '');
      }
    },

    /** Replaces the turns with the conversation as kagent stored it, after a
     *  decision whose reply failed. why goes on a card that comes back. */
    async reload(why: string) {
      const epoch = this.epoch;
      const target = this.target;
      const csrf = this.csrf();
      const contextId = this.contextId;
      let tr: Transcript;

      this.loadingConv = true;
      try {
        tr = await getTranscript(target, csrf, contextId);
      } catch (e) {
        if (epoch === this.epoch) {
          this.loadingConv = false;
          const code = historyCode(e);

          if (code !== 'not-found' && !this.lostAccess(code)) {
            this.convMsg = RELOAD_FAILED_MSG;
          }
        }

        return;
      }
      if (epoch !== this.epoch) {
        return;
      }
      this.loadingConv = false;
      this.turns = chatTurns(tr);
      const last = this.turns[this.turns.length - 1];

      if (last && last.pause) {
        last.pauseMsg = why;
      }
      if (tr.running) {
        this.follow(false);
      }
    },

    /** Runs one streamed reply into a new turn showing user (empty for a
     *  resumed step). Resolves to how it ended, or null if the conversation
     *  changed meanwhile. */
    async reply(user: string, body: object): Promise<ReplyOutcome | null> {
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
      let settle: 'follow' | 'list' | '' = '';
      let result: ReplyOutcome | null = null;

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
          return null; // cluster changed mid-reply
        }
        result = outcome;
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
        } else {
          // kagent may still be working (cut off, stopped): follow the stored
          // transcript before another message goes to this conversation.
          settle = outcome.running ? 'follow' : 'list';
        }
      } finally {
        if (this.abort === abort) {
          this.abort = null;
        }
        // follow() holds the composer before busy drops: no gap for a send.
        if (settle === 'follow' && epoch === this.epoch) {
          this.follow(true);
        }
        this.busy = false;
      }
      if (settle === 'list' && epoch === this.epoch) {
        this.loadHistory();
      }

      return result;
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

    <div class="layout">
      <HistoryList
        class="sidebar"
        :groups="groups"
        :selected-id="contextId"
        :loading="historyLoading"
        :not-listed="notListed"
        :error="historyError"
        @open="openConversation"
        @new="newConversation"
      />

      <div class="main">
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
              :key="`${ t.taskId }:${ t.pause.keys().join(',') }`"
              :pause="t.pause"
              :busy="held || !ready"
              @decide="(choices, answers) => decide(i, choices, answers)"
            />
            <div
              v-if="t.pauseMsg"
              class="turn-error"
            >
              {{ t.pauseMsg }}
            </div>
          </template>
          <div
            v-if="loadingConv"
            class="turn-notice"
          >
            {{ loadingConvMsg }}
          </div>
          <div
            v-if="following"
            class="turn-notice"
          >
            {{ workingMsg }}
          </div>
          <div
            v-if="convMsg"
            class="turn-error"
          >
            {{ convMsg }}
          </div>
        </div>

        <Composer
          :disabled="!ready || following || loadingConv || pending"
          :busy="busy"
          :hint="pending ? pendingMsg : ''"
          @send="send"
          @stop="stop"
        />

        <Diagnostics
          :check="check"
          :outcome="outcome"
          :log="log"
        />
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.kagent-chat {
  max-width: 1360px;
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

.layout {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 24px;
  align-items: start;
}

.sidebar {
  position: sticky;
  top: 0;
  max-height: calc(100vh - 120px);
  overflow-y: auto;
}

.conversation {
  margin: 12px 0;
}

.turn-notice {
  color: var(--muted);
  font-style: italic;
  padding: 4px 12px;
  margin: 4px 0 12px;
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
