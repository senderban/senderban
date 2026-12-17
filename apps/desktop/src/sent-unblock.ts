import {
  SENT_DISMISSED_MAX,
  SENT_NOTICES_PER_TICK,
  SENT_QUEUE_MAX,
  coveringEntries,
  dismissKey,
  findSentMatches,
} from "@senderban/core";
import type { Blocklist, OwnMail, SentMatch, SentReport } from "@senderban/core";
import type { Log } from "./log.js";

// "You wrote to someone you blocked" (.task/sent-unblock.md): what the desktop does with what a provider's Sent reader found. The
// readers sit in the watchers (core); every report of theirs comes here, and each match goes to `show`. Nothing is changed here:
// main's `show` takes an address block off with an Undo card (Ali 2026-12-17) and asks about a domain block (Trust). Nothing leaves
// the device.
//
// Scale budget: unit = one report of one account (every fifth poll, an IMAP look at most once a minute). One pass over the mails of
// the report (core: sets built once per report, O(recipients)). Per account: a queue of at most SENT_QUEUE_MAX matches and counters;
// per app: at most SENT_DISMISSED_MAX offered keys. At most SENT_NOTICES_PER_TICK notices per report. Log: one line per match and
// one per account per hour (`sent-heartbeat`), none for a quiet report; never an address or a subject, the domain only.

/** The counters of one account are written to the log this often. Unit: milliseconds. */
export const SENT_HEARTBEAT_MS = 3_600_000;

export interface SentUnblockDeps {
  /** The block list as it is now (one read per report). */
  readonly list: () => Blocklist;
  readonly own: () => OwnMail;
  /** True for an address that is trusted or muted already. */
  readonly isTrusted: (address: string) => boolean;
  /** `dismissKey` of every "Keep blocked" the person pressed (the file is read by the caller). */
  readonly dismissed: () => ReadonlySet<string>;
  /** Shows the question for one match. Must not throw; if it does, the match is dropped and logged. */
  readonly show: (match: SentMatch, laneId: string) => void;
  /**
   * False: no Sent folder is read at all (the readers ask `active` before each read). Main: the person turned the feature on
   * (settings `sentCheck`) and the block list is not empty. Absent: always.
   */
  readonly active?: () => boolean;
  /**
   * Mails sent before this are not looked at: when the feature was last turned on (epoch milliseconds). Mail written while it was off
   * never unblocks anyone later. Absent: none dropped.
   */
  readonly since?: () => number;
  readonly log: Log;
  readonly now?: () => number;
}

export interface SentUnblock {
  /** True when a Sent folder may be read now (see SentUnblockDeps.active). A reader that is asked while it is false reads nothing. */
  active(): boolean;
  /** One report of a provider's Sent reader. Never throws. */
  onReport(laneId: string, tag: string, report: SentReport): void;
  /** The account is gone: its queue and counters are dropped. */
  forget(laneId: string): void;
  /** The person answered for this address (Unblock, Trust or Keep): it may be offered again if a new entry blocks it. */
  settled(address: string): void;
}

interface Lane {
  queue: SentMatch[];
  checks: number;
  failed: number;
  mails: number;
  matches: number;
  since: number;
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);
const offeredKey = (match: SentMatch): string =>
  dismissKey(match.address, match.entries.map((entry) => entry.id).join("+"));

export function createSentUnblock(deps: SentUnblockDeps): SentUnblock {
  const now = deps.now ?? Date.now;
  const lanes = new Map<string, Lane>();
  /** Offered in this run and not answered: not asked again while the toast may still be there. Oldest dropped first. */
  const offered = new Set<string>();

  const laneOf = (laneId: string): Lane => {
    const found = lanes.get(laneId);
    if (found !== undefined) return found;
    const created: Lane = { queue: [], checks: 0, failed: 0, mails: 0, matches: 0, since: now() };
    lanes.set(laneId, created);
    return created;
  };

  const remember = (key: string): void => {
    offered.delete(key);
    offered.add(key);
    if (offered.size > SENT_DISMISSED_MAX) {
      const oldest = offered.values().next();
      if (oldest.done !== true) offered.delete(oldest.value);
    }
  };

  const stillBlocked = (match: SentMatch): boolean =>
    !deps.isTrusted(match.address) &&
    coveringEntries(deps.list(), match.address, deps.own()).length > 0;

  return {
    active() {
      try {
        return deps.active?.() ?? true;
      } catch {
        return false;
      }
    },
    onReport(laneId, tag, report) {
      try {
        const lane = laneOf(laneId);
        lane.checks += 1;
        if (!report.ok) lane.failed += 1;
        lane.mails += report.mails.length;
        if (report.health === "degraded")
          deps.log("sent-degraded", { account: tag, reason: report.reason, ms: report.ms });
        if (report.health === "recovered") deps.log("sent-recovered", { account: tag });

        let dropped = 0;
        const since = deps.since?.() ?? Number.NEGATIVE_INFINITY;
        const mails = report.mails.filter((mail) => mail.sentAt >= since);
        if (mails.length > 0) {
          const found = findSentMatches(mails, {
            list: deps.list(),
            own: deps.own(),
            isTrusted: deps.isTrusted,
            dismissed: deps.dismissed(),
          });
          for (const match of found) {
            if (offered.has(offeredKey(match))) continue;
            if (lane.queue.some((queued) => queued.address === match.address)) continue;
            lane.matches += 1;
            deps.log("sent-match", {
              account: tag,
              domain: domainOf(match.address),
              kind: match.kind,
              entries: match.entries.length,
            });
            if (lane.queue.length >= SENT_QUEUE_MAX) dropped += 1;
            else lane.queue.push(match);
          }
        }

        // At most SENT_NOTICES_PER_TICK now; the rest waits for the next report.
        let shown = 0;
        while (shown < SENT_NOTICES_PER_TICK) {
          const match = lane.queue.shift();
          if (match === undefined) break;
          // Unblocked, trusted or removed since it was found: nothing to ask.
          if (!stillBlocked(match)) continue;
          remember(offeredKey(match));
          try {
            deps.show(match, laneId);
            shown += 1;
          } catch {
            deps.log("sent-show-failed", { account: tag, domain: domainOf(match.address) });
          }
        }
        if (dropped > 0) deps.log("sent-overflow", { account: tag, dropped });

        if (now() - lane.since >= SENT_HEARTBEAT_MS) {
          if (lane.checks > 0) {
            deps.log("sent-heartbeat", {
              account: tag,
              checks: lane.checks,
              failed: lane.failed,
              mails: lane.mails,
              matches: lane.matches,
            });
          }
          lane.since = now();
          lane.checks = 0;
          lane.failed = 0;
          lane.mails = 0;
          lane.matches = 0;
        }
      } catch {
        // A bug here must not reach the watcher; the line says that it happened and nothing else.
        deps.log("sent-error", { account: tag });
      }
    },
    forget(laneId) {
      lanes.delete(laneId);
    },
    settled(address) {
      for (const key of [...offered]) {
        if (key.startsWith(`${address}|`)) offered.delete(key);
      }
    },
  };
}
