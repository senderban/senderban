import { z } from "zod";
import {
  AdapterError,
  type ApplyResult,
  type BlockAdapter,
  type Capabilities,
  type Drift,
  type OpaqueState,
  type Plan,
  type PlannedChange,
} from "../adapter.js";
import { validateDomain } from "../address.js";
import {
  BlockEntrySchema,
  BlocklistSchema,
  MAX_ENTRIES,
  checkEntry,
  type BlockEntry,
  type Blocklist,
} from "../blocklist.js";
import {
  EntryRefusedError,
  canRefuseAtServer,
  canRefuseDomainAtServer,
  domainBlacklistEntry,
  RateLimitedError,
  type MxrouteClient,
} from "./client.js";

export const MXROUTE_ADAPTER_ID = "mxroute";

const LANE_SUFFIX = ".mxroute";
/** The engine lane of an account's MXroute blacklist: its own queue, journal and state next to the account's Sieve lane. */
export function mxrouteLaneId(accountId: string): string {
  // The engine caps lane ids at 64 characters (ACCOUNT_ID); a long account id is cut so the suffix always fits.
  return accountId.length + LANE_SUFFIX.length <= 64
    ? `${accountId}${LANE_SUFFIX}`
    : `${accountId.slice(0, 64 - LANE_SUFFIX.length)}${LANE_SUFFIX}`;
}

/**
 * Changes sent in one round, at most. MXroute allows 60 writes a minute per key (read from the
 * `x-ratelimit-limit` answer header, 2026-10-25); half of that leaves room for an Unblock pressed in the same
 * minute. A bigger backlog (right after the person turns this on) goes out over the next rounds.
 */
export const MXROUTE_MAX_CHANGES_PER_ROUND = 30;
/**
 * Time after which a round stops starting new changes. Unit: milliseconds. The engine abandons a round at
 * 60 s and drops what it returned. After the budget come at most one more request (15 s) and the read-back of
 * removals (15 s), so 20 + 15 + 15 = 50 s leaves a margin and keeps the progress made: a slow API cannot make
 * every round start over from the same first changes.
 */
export const MXROUTE_ROUND_BUDGET_MS = 20_000;

const StateSchema = z.strictObject({
  /** The mail domain whose blacklist this lane writes to. */
  domain: z.string().min(3).max(253),
  /** What we put on the blacklist (addresses and domains), as of the last successful round. */
  applied: z.array(BlockEntrySchema).max(MAX_ENTRIES),
  /**
   * Blocked domains whose `*@domain` entry was on the blacklist before this lane wrote anything: the person's own,
   * so never removed. Written only when there is one (an older build refuses a state with a key it does not know).
   */
  theirs: z.array(BlockEntrySchema).max(MAX_ENTRIES).optional(),
  /**
   * `*@domain` entries sent whose answer was lost and could not be read back: listed later, they are this lane's and not the
   * person's, and an Unblock takes them off.
   */
  attempted: z.array(BlockEntrySchema).max(MAX_ENTRIES).optional(),
  /**
   * Set while the state names a domain: an older build reads a bare domain as an address, would delete the wrong entry and
   * forget `*@domain` on the blacklist. It refuses a key it does not know, which keeps the entry.
   */
  domainRules: z.literal(true).optional(),
  /** Addresses MXroute refused for good (400/422): left out of the plan so one of them cannot stop the rest. */
  rejected: z.array(z.string().max(254)).max(MAX_ENTRIES).default([]),
});
type MxrouteState = z.infer<typeof StateSchema>;

/** One domain is the other, or lives under it: a rule on either would reach the other's mail. */
function sharesMail(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

export function initialMxrouteState(domain: string): OpaqueState {
  const error = validateDomain(domain);
  if (error !== null) throw new Error("invalid mail domain for the MXroute blacklist");
  const data: MxrouteState = { domain, applied: [], rejected: [] };
  return { adapterId: MXROUTE_ADAPTER_ID, data };
}

/** True when the lane put this address on the blacklist. A state that cannot be read counts as true: it may have. */
export function mxrouteStateHolds(state: OpaqueState, value: string): boolean {
  try {
    const { applied, attempted = [] } = parseState(state);
    return [...applied, ...attempted].some((e) => e.value === value);
  } catch {
    return true;
  }
}

/** True when the value was on the blacklist before this lane wrote anything there (`theirs`): an Unblock leaves it. */
export function mxrouteStateKeeps(state: OpaqueState, value: string): boolean {
  try {
    return (parseState(state).theirs ?? []).some((e) => e.value === value);
  } catch {
    return false;
  }
}

/**
 * What a lane's stored state says, read once for a whole list: the values it wrote or may have written (`held`; null for a state
 * that cannot be read, which may hold anything) and the ones it found there (`kept`).
 */
export function mxrouteStateRecord(state: OpaqueState): {
  held: ReadonlySet<string> | null;
  kept: ReadonlySet<string>;
} {
  try {
    const { applied, attempted = [], theirs = [] } = parseState(state);
    return {
      held: new Set([...applied, ...attempted].map((e) => e.value)),
      kept: new Set(theirs.map((e) => e.value)),
    };
  } catch {
    return { held: null, kept: new Set() };
  }
}

/**
 * The addresses and domains the blacklist refuses for this lane (its own entries and the person's it found there), or
 * null for a state that cannot be read. One read for a whole list.
 */
export function mxrouteStateValues(state: OpaqueState): ReadonlySet<string> | null {
  try {
    const { applied, theirs = [] } = parseState(state);
    return new Set([...applied, ...theirs].map((e) => e.value));
  } catch {
    return null;
  }
}

function parseState(state: OpaqueState): MxrouteState {
  if (state.adapterId !== MXROUTE_ADAPTER_ID) {
    throw new AdapterError("REJECTED", "state belongs to another adapter");
  }
  const parsed = StateSchema.safeParse(state.data);
  if (!parsed.success) throw new AdapterError("REJECTED", "mxroute state failed validation");
  return parsed.data;
}

const CAPABILITIES: Capabilities = {
  serverBlock: true,
  retroClean: false,
  watch: false,
  unsubscribe: false,
  quota: false,
  exactAddress: true,
  // A domain goes out as `*@domain` (measured 2026-12-14). Whether that reaches subdomains is not measured: the
  // Sieve lane still files those.
  exactDomain: true,
  subdomains: false,
};

/** What the blacklist holds for an entry: the address itself, or `*@domain`. */
const listed = (entry: BlockEntry): string =>
  entry.match === "exactAddress" ? entry.value : domainBlacklistEntry(entry.value);

/**
 * The entries this lane mirrors: addresses and domains the person chose to refuse at the server (`reject`) that the
 * blacklist API accepts. A Junk or Trash choice never reaches MXroute; everything else stays with Sieve.
 */
function mirrored(list: Blocklist): Map<string, BlockEntry> {
  const out = new Map<string, BlockEntry>();
  for (const raw of list) {
    const checked = checkEntry(raw);
    if (!checked.ok || checked.entry.action !== "reject") continue;
    const { match, value } = checked.entry;
    // Leaves out `*` in an address (legal there, a wildcard on the blacklist) and, for a domain, free mail and public
    // suffixes: `*@gmail.com` would refuse every Gmail sender.
    const writable =
      match === "exactAddress" ? canRefuseAtServer(value) : canRefuseDomainAtServer(value);
    if (writable) out.set(value, checked.entry);
  }
  return out;
}

export interface MxrouteAdapterOptions {
  /** The engine lane this adapter serves; it names the journal rows. */
  readonly accountId: string;
  readonly client: MxrouteClient;
  /**
   * False while the person has the blacklist switched off: the lane then only takes back what it put there
   * (nothing, and no request, when it never put anything), so switching off cannot leave an address rejected
   * after it was unblocked. Default true.
   */
  readonly mirror?: boolean;
  readonly roundBudgetMs?: number;
  /** Injectable clock for tests; milliseconds. */
  readonly now?: () => number;
}

/**
 * Mirrors the block list's `reject` addresses and domains onto the MXroute spam blacklist, so the server refuses the mail
 * at the door (measured 2026-10-25: `550 High scoring spam message has been dropped`). MXroute documents the
 * blacklist as applying across the hosting account's domains (measured on one mailbox only), so the address can
 * be refused for every mailbox on them. An address that was already on the blacklist counts as added (409) and
 * is taken off again on Unblock; a domain entry that was already there is the person's and stays. Any other entry
 * of the person is never touched.
 */
export class MxrouteAdapter implements BlockAdapter {
  readonly id = MXROUTE_ADAPTER_ID;
  readonly #client: MxrouteClient;
  readonly #accountId: string;
  readonly #mirror: boolean;
  readonly #budgetMs: number;
  readonly #now: () => number;
  /** The account that held the key was removed: rounds have nothing to do for the rest of the session. */
  #retired = false;

  constructor(options: MxrouteAdapterOptions) {
    this.#client = options.client;
    this.#accountId = options.accountId;
    this.#mirror = options.mirror ?? true;
    this.#budgetMs = options.roundBudgetMs ?? MXROUTE_ROUND_BUDGET_MS;
    this.#now = options.now ?? Date.now;
  }

  capabilities(): Capabilities {
    return CAPABILITIES;
  }

  /** The lane stays in the engine, which cannot drop one, but its key must not be used again. */
  retire(): void {
    this.#retired = true;
  }

  plan(list: Blocklist, state: OpaqueState): Promise<Plan> {
    if (this.#retired) {
      return Promise.resolve({ accountId: this.#accountId, changes: [], basedOn: state });
    }
    try {
      const current = parseState(state);
      const refused = new Set(current.rejected);
      const wanted = new Map(
        this.#mirror ? [...mirrored(list)].filter(([value]) => !refused.has(value)) : [],
      );
      const have = new Map(
        [...current.applied, ...(current.theirs ?? [])].map((e) => [e.value, e]),
      );
      // A write of unknown outcome is sent again while wanted, and taken off when it is not.
      const sent = new Map((current.attempted ?? []).map((e) => [e.value, e]));
      const all: PlannedChange[] = [];
      for (const [value, entry] of new Map([...sent, ...have])) {
        if (!wanted.has(value)) all.push({ kind: "remove", entry, match: entry.match });
      }
      for (const [value, entry] of wanted) {
        if (!have.has(value)) all.push({ kind: "create", entry, match: entry.match });
      }
      // Removals first (an Unblock is the urgent one), then at most one round's worth. The journal keeps the plan
      // of every round, so a backlog of thousands must not be written out each time: the rest is `deferred`.
      const changes = all.slice(0, MXROUTE_MAX_CHANGES_PER_ROUND);
      const deferred = all.length - changes.length;
      return Promise.resolve({
        accountId: this.#accountId,
        changes,
        basedOn: state,
        ...(deferred > 0 ? { deferred } : {}),
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * One request per change, removals first (an Unblock is the urgent one). Every request is idempotent
   * (409 and 404 count as done), so a round that dies half way is simply run again. A round stops starting
   * changes after MXROUTE_ROUND_BUDGET_MS and returns the progress made.
   */
  async apply(plan: Plan, signal?: AbortSignal): Promise<ApplyResult> {
    const state = parseState(plan.basedOn);
    const ordered = [
      ...plan.changes.filter((c) => c.kind === "remove"),
      ...plan.changes.filter((c) => c.kind === "create"),
    ];
    const todo = ordered.slice(0, MXROUTE_MAX_CHANGES_PER_ROUND);
    const started = this.#now();
    let applied: BlockEntry[] = [...state.applied];
    let theirs: BlockEntry[] = [...(state.theirs ?? [])];
    let attempted: BlockEntry[] = [...(state.attempted ?? [])];
    const lost: { entry: BlockEntry; error: AdapterError }[] = [];
    let hostedRefused = 0;
    const refused: string[] = [...state.rejected];
    const refusedNow: BlockEntry[] = [];
    const removedNow: BlockEntry[] = [];
    let sent = 0;
    let handled = 0;
    let stopped: AdapterError | null = null;
    // Read before any domain is written, so a domain entry of the person's own is known and left alone. Inside the
    // round's time budget; a failed read holds back the domains only, never a removal.
    let before: ReadonlySet<string> | null = null;
    // The blacklist counts for every domain of the hosting account, also one no mailbox here is on: never refused whole.
    let hosted: readonly string[] = [];
    if (todo.some((c) => c.kind === "create" && c.entry.match !== "exactAddress")) {
      try {
        hosted = await this.#client.domains(signal);
        before = new Set(await this.#client.list(state.domain, signal));
      } catch {
        before = null;
      }
    }
    // An entry the person had on the blacklist before Senderban (`theirs`) and has since deleted in the panel is no longer theirs: it
    // leaves the state, so the next plan writes it as ours (W5). Only where the blacklist was just read, and not on an empty read: a
    // blank answer (a 204, an empty page) is as likely a failed read as a deleted list, and an entry of the person's own taken for ours
    // would be deleted on the next Unblock. The cost: their last entry stays "theirs" until a read lists something. A partial list is
    // not guarded (whether MXroute pages the blacklist is not measured: security review 2026-12-15, FLAG-3).
    if (before !== null && before.size > 0) {
      const read = before;
      theirs = theirs.filter((e) => read.has(listed(e)));
    }

    for (const [index, change] of todo.entries()) {
      if (this.#retired) break;
      if (handled > 0 && this.#now() - started >= this.#budgetMs) break;
      try {
        signal?.throwIfAborted();
        const { entry } = change;
        if (change.kind === "remove") {
          if (theirs.some((e) => e.value === entry.value)) {
            theirs = theirs.filter((e) => e.value !== entry.value);
          } else {
            await this.#client.remove(state.domain, listed(entry), signal);
            applied = applied.filter((e) => e.value !== entry.value);
            attempted = attempted.filter((e) => e.value !== entry.value);
            removedNow.push(entry);
          }
        } else if (entry.match === "exactAddress") {
          await this.#client.add(state.domain, entry.value, signal);
          applied = [...applied, entry];
        } else if (hosted.some((d) => sharesMail(d, entry.value))) {
          refused.push(entry.value);
          refusedNow.push(entry);
          hostedRefused += 1;
          handled = index + 1;
          continue;
        } else if (before === null) {
          // The blacklist could not be read, so a domain entry of the person's own could be written over: no domain goes out. The
          // addresses of the round do not wait for it (W6); the engine tries the domain again with the next round.
          lost.push({
            entry,
            error: new AdapterError("TRANSIENT", "MXroute blacklist could not be read"),
          });
          handled = index + 1;
          continue;
        } else {
          const tried = attempted.some((e) => e.value === entry.value);
          const outcome = await this.#addDomain(
            state.domain,
            listed(entry),
            before,
            tried,
            started,
            signal,
          );
          attempted = attempted.filter((e) => e.value !== entry.value);
          if (outcome === "added") applied = [...applied, entry];
          else if (outcome === "existing") theirs = [...theirs, entry];
          else {
            attempted = [...attempted, entry];
            lost.push({ entry, error: outcome });
            stopped = outcome;
            handled = index + 1;
            break;
          }
        }
        sent += 1;
        handled = index + 1;
      } catch (error) {
        if (error instanceof EntryRefusedError && change.kind === "create") {
          // MXroute refuses this one address for good: remember it and carry on with the others.
          refused.push(change.entry.value);
          refusedNow.push(change.entry);
          handled = index + 1;
          continue;
        }
        const adapterError =
          error instanceof AdapterError
            ? error
            : new AdapterError("TRANSIENT", "MXroute call failed");
        // Nothing handled yet: the whole round failed for this reason. Otherwise keep the progress made.
        if (handled === 0) throw adapterError;
        // The provider asked to slow down: the rest is simply later, not a failure.
        if (!(error instanceof RateLimitedError)) stopped = adapterError;
        break;
      }
    }

    // Every address of the round refused: that points at the lane (the key's rights, the domain), not at the
    // addresses, so nothing is recorded as refused and the round fails.
    if (sent === 0 && refusedNow.length > hostedRefused && refusedNow.length === handled) {
      throw new AdapterError("REJECTED", "MXroute refused every address of this round");
    }
    // A removal counts once the entry is gone from the list: a 404 can also mean MXroute spells it differently.
    const unconfirmed = await this.#stillListed(state.domain, removedNow, signal);
    applied = [...applied, ...unconfirmed];

    const left = ordered.slice(handled);
    const next: MxrouteState = {
      domain: state.domain,
      applied: BlocklistSchema.parse(applied),
      rejected: refused.slice(-MAX_ENTRIES),
      ...(theirs.length > 0 ? { theirs: BlocklistSchema.parse(theirs) } : {}),
      ...(attempted.length > 0 ? { attempted: BlocklistSchema.parse(attempted) } : {}),
      ...([...applied, ...theirs, ...attempted].some((e) => e.match !== "exactAddress")
        ? { domainRules: true as const }
        : {}),
    };
    return {
      applied: sent - unconfirmed.length,
      failed: [
        ...unconfirmed.map((e) => ({
          entryId: e.id,
          error: new AdapterError("TRANSIENT", "still on the MXroute blacklist"),
        })),
        ...refusedNow.map((e) => ({
          entryId: e.id,
          error: new AdapterError("REJECTED", "MXroute does not accept this address"),
        })),
        ...lost.map(({ entry, error }) => ({ entryId: entry.id, error })),
        // After an error the rest is reported as failed (the engine tries again later). Without one (time budget,
        // rate limit) it is only deferred.
        ...left.flatMap((c) => (stopped === null ? [] : [{ entryId: c.entry.id, error: stopped }])),
      ],
      ...(stopped === null && left.length > 0 ? { deferred: left.length } : {}),
      state: { adapterId: MXROUTE_ADAPTER_ID, data: next },
    };
  }

  /**
   * A domain entry is this lane's only when it wrote it: one already listed before any write of ours is the person's and is
   * never removed. An error back means the write went out and its outcome is unknown.
   */
  async #addDomain(
    domain: string,
    entry: string,
    before: ReadonlySet<string> | null,
    tried: boolean,
    started: number,
    signal: AbortSignal | undefined,
  ): Promise<"added" | "existing" | AdapterError> {
    if (before === null) throw new AdapterError("TRANSIENT", "MXroute blacklist could not be read");
    if (before.has(entry)) return tried ? "added" : "existing";
    try {
      // "Already there" (409) for an entry not listed a moment ago is our own write, or another of this person's lanes.
      await this.#client.add(domain, entry, signal);
      return "added";
    } catch (error) {
      if (error instanceof EntryRefusedError || error instanceof RateLimitedError) throw error;
      // The answer was lost, not necessarily the write: it was not listed before, so if it is now, it is ours.
      if (this.#now() - started < this.#budgetMs) {
        const now = await this.#client.list(domain, signal).catch((): readonly string[] => []);
        if (now.includes(entry)) return "added";
      }
      return error instanceof AdapterError
        ? error
        : new AdapterError("TRANSIENT", "MXroute call failed");
    }
  }

  /** Of the entries just removed, the ones the blacklist still lists (all of them when it cannot be read). */
  async #stillListed(
    domain: string,
    removed: readonly BlockEntry[],
    signal: AbortSignal | undefined,
  ): Promise<BlockEntry[]> {
    if (removed.length === 0) return [];
    try {
      const now = new Set(await this.#client.list(domain, signal));
      return removed.filter((e) => now.has(listed(e)));
    } catch {
      return [...removed];
    }
  }

  async verify(state: OpaqueState, signal?: AbortSignal): Promise<Drift> {
    // No round runs for a retired lane, so a clean read here would confirm a change nothing wrote; and the key is not used again.
    if (this.#retired) throw new AdapterError("TRANSIENT", "the account was removed");
    const current = parseState(state);
    // What the lane holds on the blacklist: its own entries, and the person's own that it left alone (`theirs`): one deleted in the
    // panel is a miss too, and the list then says so instead of "refused at the server".
    const held = [...current.applied, ...(current.theirs ?? [])];
    // Nothing of ours is on the blacklist (never switched on, or taken back): there is nothing to read back.
    if (held.length === 0) {
      return {
        drifted: false,
        detail: "nothing mirrored",
        checkedAt: new Date().toISOString(),
        checks: [],
      };
    }
    const onList = new Set(await this.#client.list(current.domain, signal));
    const missing = held.filter((e) => !onList.has(listed(e)));
    return {
      drifted: missing.length > 0,
      detail:
        missing.length === 0
          ? "blacklist entries in place"
          : `${String(missing.length)} blacklist entr${missing.length === 1 ? "y" : "ies"} missing`,
      checkedAt: new Date().toISOString(),
      checks: [
        {
          name: "blacklist-entries",
          ok: missing.length === 0,
          detail: `${String(held.length - missing.length)} of ${String(held.length)} present`,
        },
      ],
    };
  }
}
