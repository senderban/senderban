# 0008 — `reject`: refuse a sender at the mail server

Status: accepted (2026-10-26). Measured on one real MXroute mailbox (2026-10-25): block from the toast, mail from the sender
refused with `550 High scoring spam message has been dropped`, unblock removes the entry. Not measured: other MXroute accounts,
the API's limit per key versus per account, behaviour for a spoofed sender.

## Decision

A fourth kind of block, `reject` (`blocklist.ts`): the address is written to the MXroute spam blacklist (API) so the server
refuses the mail at the door, and a Junk rule is kept in the Sieve script as the backup for a message that still arrives. Junk and
Trash never reach MXroute. The person chooses it in the toast: "Block at server".

**This is the one action that is not reversible in the K7 sense** (K7: no permanent delete, no discard). A later mail from that
address is refused and kept nowhere until the person unblocks it. So:

1. It is off by default: the toast lists it last and pre-selects the default action (Junk or Trash). Amended 2026-10-31 at the
   owner's request: a person who turns on **Block at server when the mailbox can** on the Settings page gets it pre-selected on the
   toasts that offer it (ADR 0015). It is a separate switch, never a value of the default action, and the page says that refused
   mail leaves no copy. A click that carries no choice uses the default action, so it never refuses mail. Amended 2026-11-10: the
   toast has one button per effect (ADR 0007), so there is nothing to pre-select. The same switch now decides whether the red
   **Block** button is on the toast at all: off by default, and with it off a toast cannot refuse mail.
2. Addresses and whole domains. Amended 2026-12-14 at the owner's request: a domain goes out as `*@domain`, measured on
   one MXroute account (mail from a sender on that domain was stopped, and arrived once the entry was removed; both
   mailboxes on the same server). **Not measured:** whether it reaches subdomains, and the text of the refusal. Never a
   free-mail domain, a public suffix or the person's own domain (`blockableDomain`). The person's Senderban window and
   Recent mail offer it; the Windows toast's "Domain" button still goes to the default folder. A domain entry that was
   already on the blacklist is the person's: it is never removed (kept apart in the lane state). If the app dies between
   the write and saving the state, that entry is later read as the person's and stays after Unblock.
3. Never for one of the person's own login addresses, nor for an address on the mail domain of any configured account (a
   subdomain counts; a freemail domain such as gmail.com does not count as owned, only the full login address does). The blacklist
   is shared by every mailbox of the account, and From can be forged: one click on a forged mail from a colleague would bounce
   their real mail. Enforced in core (`canRejectSender`), not only in the toast. **Accepted residual risk:** a second domain on
   the same MXroute account that no Senderban account logs in with is unknown to the app, so a forged address on it can still be
   refused. It needs the person to pick "Block at server" on that mail, or to have turned on "Block at server when the mailbox can" and
   click (ADR 0015); Junk is the default.
4. Only addresses the blacklist takes as a single entry (`canRefuseAtServer`: its own pattern, no `*`, no leading `@`), and
   domains that may be refused (`canRefuseDomainAtServer`). The client writes and deletes no other form.
5. Off unless the person added an MXroute API key and switched the option on (Accounts). Switching it off takes back only what
   Senderban added.

## Data

Migration 3 rebuilds `entries` with `reject` in the action CHECK (SQLite cannot alter a CHECK): one transaction, rows copied as
they are. Migration 0 keeps its frozen action list. Build 888f329 mirrored every single address; it was never released, so the
first start of this build takes those addresses off the blacklist again (one request per address, 30 per round, derived from
`MXROUTE_MAX_CHANGES_PER_ROUND`). That includes an address the person had put there by hand if it was already listed when
Senderban added it (409 counts as ours). Nobody but the author ran 888f329.

## Scale (derived)

Unit = block. Junk or Trash: 0 MXroute requests. `reject`: 1 write on the lane and 1 on unblock plus one read-back list; the key
allows 60 writes a minute (header read 2026-10-25), a round sends at most 30 and the engine continues 30–60 s later. A lane exists
per (server, user, domain), not per account, so 50 accounts on one domain still send each entry once. Failures show as
`mxroute-call` log lines (operation, status, duration; no key, no address).

## Open

Whether MXroute puts a forged own-domain mail past its own checks is not measured; item 3 does not depend on it.

## Amendment 2026-12-14: whole-domain entries

- A whole-domain Block asks twice, since refused mail does not come back (an owner's customer was blocked with one click):
  Recent mail shows a dialog drawn by the main process with Cancel as the default; the notification card, which never takes
  focus, asks for a second click at least 500 ms after the first.
- The blacklist counts for every domain of the hosting account, so a domain the account hosts (`GET /domains`), one under it or
  above it, is never written whole, whether or not a mailbox of it was added. If that list cannot be read, no domain is written.
- A `*@domain` write whose answer was lost and could not be read back is remembered (`attempted`): found later it is Senderban's
  own, and an Unblock takes it off. One that was on the list before any write of ours is the person's: it is left there and
  the Unblock says so.
- A lane state that names a domain carries `domainRules`, so an older build refuses the state instead of deleting the wrong entry.
