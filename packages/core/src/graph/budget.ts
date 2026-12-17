import { AdapterError } from "../adapter.js";
import { Rolling } from "../rolling.js";
import { MAX_ACCOUNTS } from "../sync/engine.js";
import type {
  GraphMailClient,
  GraphRecentClient,
  GraphRuleClient,
  GraphSentClient,
} from "./client.js";

/**
 * Requests one account may make in a minute. Unit: requests. An `uninstall` of the most rules a lane holds (GRAPH_MAX_RULES = 200)
 * is a list and 200 deletes, and fits. Outlook's own wall is 10,000 requests in 10 minutes per app and mailbox
 * (https://learn.microsoft.com/en-us/graph/throttling-limits, read 2026-10-31): this line is 3,000 of them, so a loop stops here first.
 */
export const GRAPH_REQUESTS_PER_MINUTE = 300;
/**
 * Requests one account may make in 24 hours. Unit: requests. A first import of 5,000 addresses is 50 rules, about 60 requests, and
 * 50 block changes a day are about 100, so this is thirty times what honest use needs.
 */
export const GRAPH_REQUESTS_PER_ACCOUNT_DAY = 5_000;
/**
 * Requests all Microsoft accounts of this app together may make in 24 hours. Unit: requests. At 50 accounts (MAX_ACCOUNTS) of 1,000
 * each, the busy case, that is 50,000, so this is twice that: one runaway account stops at its own line, a bug that runs on every
 * account at this one.
 */
export const GRAPH_REQUESTS_PER_DAY_ALL = 100_000;

/**
 * Requests one account may make in 24 hours to LOOK for new mail. Unit: requests. One poll a minute is 1,440 of one request each, and pages after a
 * burst add little, so this is twice what it needs. Apart from the rule line: a watcher must never eat the budget of a block (the same reason Gmail's poll has its own line).
 */
export const GRAPH_POLL_REQUESTS_PER_ACCOUNT_DAY = 3_000;
/** The same for all Microsoft accounts together. Unit: requests. 50 accounts (MAX_ACCOUNTS) at 3,000 are 150,000. */
export const GRAPH_POLL_REQUESTS_PER_DAY_ALL = 200_000;

/**
 * Requests one account may make for the Recent mail view in 24 hours. Unit: requests. A look is one request; the view keeps what it
 * read for minutes, so 300 is a look every five minutes for a whole day. A line of its own, so looking cannot take the poll's. PROVISIONAL.
 */
export const GRAPH_RECENT_REQUESTS_PER_ACCOUNT_DAY = 300;
/** Requests all accounts together may make for the Recent mail view in 24 hours. Unit: requests. 50 accounts (MAX_ACCOUNTS) at 300 are 15,000. */
export const GRAPH_RECENT_REQUESTS_PER_DAY_ALL = 15_000;

/**
 * Requests one account may make in 24 hours to read its SENT mail ("you wrote to someone you blocked", .task/sent-unblock.md S4). Unit:
 * requests. One delta every fifth poll is 288 a day, and a page after a burst of sent mail adds little; a window of 24 hourly buckets plus
 * the running one holds up to 25 hours (300). 400 leaves a third for pages. A line of its own: Sent must never eat the poll's. PROVISIONAL.
 */
export const GRAPH_SENT_REQUESTS_PER_ACCOUNT_DAY = 400;
/** Requests all accounts together may make for Sent in 24 hours. Unit: requests. 50 accounts (MAX_ACCOUNTS) at 400 are 20,000. */
export const GRAPH_SENT_REQUESTS_PER_DAY_ALL = 20_000;

export type GraphLimit =
  | "minute"
  | "account-day"
  | "all-accounts-day"
  | "poll-account-day"
  | "poll-all-accounts-day"
  | "recent-account-day"
  | "recent-all-accounts-day"
  | "sent-account-day"
  | "sent-all-accounts-day";
export type GraphOp =
  "junk" | "list" | "create" | "update" | "delete" | "delta" | "recent" | "sentDelta";

/** Our own limit was reached, before any request left. A `QUOTA_EXCEEDED`, so the adapter treats it as a rate limit. */
export class GraphBudgetError extends AdapterError {
  readonly limit: GraphLimit;
  readonly used: number;
  readonly cap: number;
  constructor(limit: GraphLimit, used: number, cap: number) {
    super("QUOTA_EXCEEDED", `Senderban's own Microsoft limit is reached (${limit}), later`);
    this.name = "GraphBudgetError";
    this.limit = limit;
    this.used = used;
    this.cap = cap;
  }
}

export interface GraphLimits {
  readonly perMinute: number;
  readonly perAccountDay: number;
  readonly allAccountsDay: number;
}
export const GRAPH_LIMITS: GraphLimits = {
  perMinute: GRAPH_REQUESTS_PER_MINUTE,
  perAccountDay: GRAPH_REQUESTS_PER_ACCOUNT_DAY,
  allAccountsDay: GRAPH_REQUESTS_PER_DAY_ALL,
};

export interface GraphPollLimits {
  readonly perAccountDay: number;
  readonly allAccountsDay: number;
}
export const GRAPH_POLL_LIMITS: GraphPollLimits = {
  perAccountDay: GRAPH_POLL_REQUESTS_PER_ACCOUNT_DAY,
  allAccountsDay: GRAPH_POLL_REQUESTS_PER_DAY_ALL,
};
export const GRAPH_RECENT_LIMITS: GraphPollLimits = {
  perAccountDay: GRAPH_RECENT_REQUESTS_PER_ACCOUNT_DAY,
  allAccountsDay: GRAPH_RECENT_REQUESTS_PER_DAY_ALL,
};
export const GRAPH_SENT_LIMITS: GraphPollLimits = {
  perAccountDay: GRAPH_SENT_REQUESTS_PER_ACCOUNT_DAY,
  allAccountsDay: GRAPH_SENT_REQUESTS_PER_DAY_ALL,
};

/** What the log may learn about a refusal: fixed words and numbers, never an address, a rule id or a token. */
export interface GraphBudgetEvent {
  readonly event: "graph-budget";
  readonly account: string;
  readonly op: GraphOp;
  readonly limit: GraphLimit;
  readonly used: number;
  readonly cap: number;
}

const HOUR_MS = 3_600_000;

interface AccountWindows {
  readonly minute: Rolling;
  readonly day: Rolling;
  readonly pollDay: Rolling;
  readonly recentDay: Rolling;
  readonly sentDay: Rolling;
}

export interface GraphWrapOptions {
  readonly key: string;
  /** The tag the log uses for the account, never an address. */
  readonly account: string;
  readonly log?: (event: GraphBudgetEvent) => void;
}

/**
 * The three client-side limits of the Microsoft lane (global CLAUDE.md item 7): a per-minute cap and a 24-hour quota per account, and
 * one daily ceiling for all accounts. ONE per app. The counters are in memory: a restart begins them again, and Outlook's wall stays.
 */
export class GraphBudgets {
  readonly #limits: GraphLimits;
  readonly #pollLimits: GraphPollLimits;
  readonly #now: () => number;
  readonly #accounts = new Map<string, AccountWindows>();
  readonly #all: Rolling;
  readonly #pollAll: Rolling;
  readonly #recentLimits: GraphPollLimits;
  readonly #recentAll: Rolling;
  readonly #sentLimits: GraphPollLimits;
  readonly #sentAll: Rolling;

  constructor(
    options: {
      readonly limits?: GraphLimits;
      readonly pollLimits?: GraphPollLimits;
      readonly recentLimits?: GraphPollLimits;
      readonly sentLimits?: GraphPollLimits;
      readonly now?: () => number;
    } = {},
  ) {
    this.#limits = options.limits ?? GRAPH_LIMITS;
    this.#pollLimits = options.pollLimits ?? GRAPH_POLL_LIMITS;
    this.#now = options.now ?? Date.now;
    this.#all = new Rolling(HOUR_MS, 24, this.#now);
    this.#pollAll = new Rolling(HOUR_MS, 24, this.#now);
    this.#recentLimits = options.recentLimits ?? GRAPH_RECENT_LIMITS;
    this.#recentAll = new Rolling(HOUR_MS, 24, this.#now);
    this.#sentLimits = options.sentLimits ?? GRAPH_SENT_LIMITS;
    this.#sentAll = new Rolling(HOUR_MS, 24, this.#now);
    for (const value of [
      this.#recentLimits.perAccountDay,
      this.#recentLimits.allAccountsDay,
      this.#sentLimits.perAccountDay,
      this.#sentLimits.allAccountsDay,
    ]) {
      if (!Number.isInteger(value) || value < 1)
        throw new RangeError("a Microsoft limit must be a whole number of requests, 1 or more");
    }
  }

  #windows(account: string): AccountWindows {
    const found = this.#accounts.get(account);
    if (found !== undefined) return found;
    // Bounded like every other per-account structure: more accounts than the app allows is a bug, not growth.
    if (this.#accounts.size >= MAX_ACCOUNTS)
      throw new AdapterError("REJECTED", "too many Microsoft accounts for the budget");
    const created = {
      minute: new Rolling(1_000, 60, this.#now),
      day: new Rolling(HOUR_MS, 24, this.#now),
      pollDay: new Rolling(HOUR_MS, 24, this.#now),
      recentDay: new Rolling(HOUR_MS, 24, this.#now),
      sentDay: new Rolling(HOUR_MS, 24, this.#now),
    };
    this.#accounts.set(account, created);
    return created;
  }

  /** The account's counters are dropped (account removed for good). */
  forget(account: string): void {
    this.#accounts.delete(account);
  }

  /** Reserves one request, or throws the limit that is reached; every window takes it or none does. */
  #take(checks: readonly (readonly [GraphLimit, Rolling, number])[]): void {
    for (const [limit, window, cap] of checks) {
      const used = window.used();
      if (used + 1 > cap) throw new GraphBudgetError(limit, used, cap);
    }
    for (const [, window] of checks) window.add(1);
  }

  charge(account: string): void {
    const windows = this.#windows(account);
    this.#take([
      ["minute", windows.minute, this.#limits.perMinute],
      ["account-day", windows.day, this.#limits.perAccountDay],
      ["all-accounts-day", this.#all, this.#limits.allAccountsDay],
    ]);
  }

  /** One request that looks for new mail: on the shared minute, and on the poll's own day lines. */
  chargePoll(account: string): void {
    const windows = this.#windows(account);
    this.#take([
      ["minute", windows.minute, this.#limits.perMinute],
      ["poll-account-day", windows.pollDay, this.#pollLimits.perAccountDay],
      ["poll-all-accounts-day", this.#pollAll, this.#pollLimits.allAccountsDay],
    ]);
  }

  /** One request of the Recent mail view: on the shared minute, and on the view's own day lines. */
  chargeRecent(account: string): void {
    const windows = this.#windows(account);
    this.#take([
      ["minute", windows.minute, this.#limits.perMinute],
      ["recent-account-day", windows.recentDay, this.#recentLimits.perAccountDay],
      ["recent-all-accounts-day", this.#recentAll, this.#recentLimits.allAccountsDay],
    ]);
  }

  /** One request that reads the Sent folder: on the shared minute, and on Sent's own day lines. */
  chargeSent(account: string): void {
    const windows = this.#windows(account);
    this.#take([
      ["minute", windows.minute, this.#limits.perMinute],
      ["sent-account-day", windows.sentDay, this.#sentLimits.perAccountDay],
      ["sent-all-accounts-day", this.#sentAll, this.#sentLimits.allAccountsDay],
    ]);
  }

  /** Requests left on the Sent lines, for the log and for tests. */
  remainingSent(account: string): { accountDay: number; allAccountsDay: number } {
    const windows = this.#windows(account);
    return {
      accountDay: this.#sentLimits.perAccountDay - windows.sentDay.used(),
      allAccountsDay: this.#sentLimits.allAccountsDay - this.#sentAll.used(),
    };
  }

  /** The Sent reader with this budget in front of it. */
  wrapSent(client: GraphSentClient, options: GraphWrapOptions): GraphSentClient {
    return {
      sentDelta: async (from, signal) => {
        this.#paid(
          () => {
            this.chargeSent(options.key);
          },
          "sentDelta",
          options,
        );
        return client.sentDelta(from, signal);
      },
    };
  }

  /** Requests left on the Recent mail lines, for the log and for tests. */
  remainingRecent(account: string): { accountDay: number; allAccountsDay: number } {
    const windows = this.#windows(account);
    return {
      accountDay: this.#recentLimits.perAccountDay - windows.recentDay.used(),
      allAccountsDay: this.#recentLimits.allAccountsDay - this.#recentAll.used(),
    };
  }

  /** The Recent mail reader with this budget in front of it. */
  wrapRecent(client: GraphRecentClient, options: GraphWrapOptions): GraphRecentClient {
    return {
      recent: async (max, signal) => {
        this.#paid(
          () => {
            this.chargeRecent(options.key);
          },
          "recent",
          options,
        );
        return client.recent(max, signal);
      },
    };
  }

  #paid(charge: () => void, op: GraphOp, options: GraphWrapOptions): void {
    try {
      charge();
    } catch (error) {
      if (error instanceof GraphBudgetError) {
        try {
          options.log?.({
            event: "graph-budget",
            account: options.account,
            op,
            limit: error.limit,
            used: error.used,
            cap: error.cap,
          });
        } catch {
          // a log must not break a call
        }
      }
      throw error;
    }
  }

  /** The mail client with this budget in front of it. */
  wrapMail(client: GraphMailClient, options: GraphWrapOptions): GraphMailClient {
    return {
      delta: async (from, signal) => {
        this.#paid(
          () => {
            this.chargePoll(options.key);
          },
          "delta",
          options,
        );
        return client.delta(from, signal);
      },
    };
  }

  /** The rule client with this budget in front of it. Each call is paid before it is sent: a call that fails still counts at Outlook. */
  wrap(client: GraphRuleClient, options: GraphWrapOptions): GraphRuleClient {
    const pay = (op: GraphOp): void => {
      this.#paid(
        () => {
          this.charge(options.key);
        },
        op,
        options,
      );
    };
    return {
      junkFolderId: async (signal) => {
        pay("junk");
        return client.junkFolderId(signal);
      },
      list: async (signal) => {
        pay("list");
        return client.list(signal);
      },
      create: async (rule, signal) => {
        pay("create");
        return client.create(rule, signal);
      },
      update: async (id, conditions, signal) => {
        pay("update");
        return client.update(id, conditions, signal);
      },
      remove: async (id, signal) => {
        pay("delete");
        return client.remove(id, signal);
      },
    };
  }
}
