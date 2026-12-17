# 0016 — Don't ask again

Status: accepted (2026-10-31). Covered by tests; not yet clicked on a real toast.

## Decision

A sender that is not unwanted but keeps arriving (a service's own mail, for example) should stop asking without being blocked. The toast
gets **Don't ask again**, and a list keeps those senders in `quiet.json` beside `settings.json` (`packages/core/src/notify/quiet.ts`,
`apps/desktop/src/quiet-file.ts`).

- **It lives where the toast already says what happens.** It is the last button, **Mute** ("Don't ask again" does not fit a row of four
  buttons, ADR 0007; amended 2026-11-10, before that it was the last entry of the toast's choice), and the choice above the buttons says
  who, as for a block: **Only this sender** or **Whole domain <domain>**. A Gmail toast has no choice, so there it is this sender; the
  toast's own close button still dismisses it. A Gmail filter takes single addresses, and this list follows that toast's one scope.
- **It only keeps a toast from showing.** No mail moves, no rule is written, no provider is called, and it needs no new permission. It
  is local to the device. A forged From costs a notification and nothing else, which is why the check needs no proof of the sender.
- **It is not a block.** Never the default, never pre-selected. An entry does not undo a block or stop one. The "claims to come from your
  own address" notice and every warning still show.
- **A domain entry takes in subdomains**, as a domain block does. The click goes through `blockableDomain`, so a provider's domain or
  the person's own cannot be added, even by a click that does not match the toast.
- **Taken back on its own page**: the list has its own view in the side bar, with a filter, and shows up to 500 matching entries with **Remove**.
- **A file that cannot be used is set aside** as `quiet.json.unreadable`, and notifications show: the safe side, and the next click does
  not write over a list the person may want back.

## Why not the other ways

- **Contacts:** not readable with the permissions Senderban has. Asking for them is a new scope and a new review.
- **"I replied to this sender":** not used to hide a notification. From 0.4.3 Senderban reads the recipients of new sent mail, but only to
  act on a block the person wrote to (an address block comes off with Undo, a domain block is asked about) (`.task/sent-unblock.md`: every fifth poll on Gmail and Outlook, a short second sign-in on IMAP),
  not to decide which new mail to announce.
- **A spam score threshold:** Gmail gives no score, and unwanted newsletters may score low, so a threshold hides what the person wants to
  block. A mailbox can now have one as an extra (ADR 0017); it moves mail, it does not hide a notification.

## Scale

Unit = announced mail: one lookup per label of the sender's domain, in a Set in memory, no I/O. A click is one atomic write. At most
`QUIET_MAX` = 2,000 entries bound memory, the file and the page. Saves are queued, so two quick clicks lose neither. No timer, no table.
A click still needs its pending id: past 24 hours or 200 announcements it says the message expired, and nothing changes.

## Amendment 2026-12-01: the page is "Muted senders"

The button on a notification says "Mute" and the page said "Don't ask again", so a person looking for a muted sender did not find
it, and looked on Blocked senders. The page and its labels are now "Muted senders", the word of the button. A filter on Blocked
senders that finds muted senders says so, with a button to that page. The file, the IPC names and the behaviour are unchanged.
