# ADR 0022: Trusted senders

Status: accepted (2026-12-14). Not yet tried against a live mailbox.

## Why

A customer's whole domain was blocked from Recent mail by mistake. Server-side refusal loses the mail, so some senders must not be blockable by one click.

## Decision

1. Recent mail rows and the cards of our notification window have "Trust"; the window has a "Trusted senders" page, where an address or a domain can also be typed in (a shared mail domain or a public suffix is refused). The list is `trusted.json` on this device, in the Muted senders file format (an address, or a domain with its subdomains).
2. A trusted sender and a muted sender cannot be blocked. The one gate is `blockPending`, where every list entry is written, so toasts, the notice window and Recent mail are all held. A domain block is refused when it would reach a listed address under it.
3. Trust differs from Mute in one way: a trusted sender's new mail still notifies, also when a mute covers it.
4. Trusting a blocked sender takes the block off (every entry that reaches it). When that removes a domain block wider than what is trusted, the person is asked first; the notification card, which never takes focus, changes nothing and points to Recent mail.
5. A card of a trusted sender has no buttons. The Windows notification of a trusted sender still shows its Junk and Trash buttons, and has no "Trust" (four places, all taken); a click answers "Not blocked". Hiding them needs the toast builders of all three providers, not done.

## Limits

- A `trusted.json` that is broken (not JSON, too large, wrong shape) is set aside as `trusted.json.unreadable` and nothing is held
  until senders are trusted again; Senderban says so once at start, and the log says `trusted-unreadable`.
- A `trusted.json` that cannot be opened (another program holds it: a scanner, a backup) is not an empty list. It is read again
  before every block click, and while it stays closed a block is refused ("the Trusted senders list could not be read") and no
  trust is added or removed: fail closed, since a block written with the list unknown could hit a trusted customer. The
  Muted senders list has no such gate: losing a mute costs a notification, not a customer.
- The mailbox's spam filter (ADR 0017) is a Sieve rule of its own, not a block entry, and trust does not reach it: a trusted
  sender whose mail scores at or over the mailbox's limit still goes to Junk or Trash. Trust stops Senderban's blocks and the
  muting of notifications.
- Blocks already listed for a muted sender stay until unblocked.
- A rule the person made at their provider is not Senderban's and is not touched.

## Scale

One file read at start, one write per click. A block click costs one set lookup (address) or one pass over at most 2,000 entries (domain).
While trusted.json cannot be read, each block click first reads it again: at least 0.5 s and 3 reads, nothing in the background.

A Trust click (Recent row, notification card, Trusted page, Blocked senders row): one write of trusted.json, one pass over the block list
(at most 5,000 entries), then the entries' own Unblock: one SQLite transaction for all of them, and one sync round and read-back per
account (accounts run in parallel: 1 / 10 / 50 accounts = 1 / 10 / 50 rounds; a Gmail filter costs 12 quota units, 600 units at 50
accounts against 100,000 a day over all accounts). The window is told once, after the entries are off, and reads its list once. An
Untrust or Unmute click: one file write however many entries cover the sender. Not measured: the wall time of a Trust click at 50 accounts.
