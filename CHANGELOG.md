# Changelog

All notable changes are listed here, newest first. Versions follow Semantic Versioning.

## [Unreleased]

## [0.4.3] - 2026-12-17

### Added

- **You wrote to someone you blocked** (off until you turn it on: Senderban asks once at start, and Settings has the switch):
  when you write to a blocked address in **To**, Senderban unblocks it and a card offers **Undo**, which keeps it blocked
  for good. An address only in Cc or Bcc, a blocked domain (**Trust**, with a second click that names the domain block it
  takes off), more than 10 unblocks in a day, or a moment when the card cannot be shown all ask instead. Senderban reads
  the recipients and send time of new mail in Sent on your device (nothing sent before you turned it on, no subject or
  body), and reads nothing while nothing is blocked. Outlook cannot tell an auto-reply apart (Microsoft Graph does not
  return `Auto-Submitted`), so an auto-reply there may unblock an address (Undo blocks it again). With the **Windows**
  notification style, or while the window is closed, the notice has no buttons: it says where to unblock or trust.
- **Trust**: a trusted sender or domain cannot be blocked. Trust it from a Recent mail row or a notification card, or type it on
  the Trusted senders page, or press **Trust** on a Blocked senders row; its block entries are taken off. When a wider domain
  block is among them, Senderban asks first.
- **Whole domain**: block every sender at a domain from the notification card, a Recent mail row or the toast's **Domain**
  button, with a second click to confirm. On an MXroute mailbox **Block** refuses `*@domain` at the server. On Gmail only
  the clicked sender is blocked (a Gmail filter takes single addresses). Shared mail providers and your own domains are
  never offered.
- Recent mail marks a blocked sender with **Blocked** (or **Blocked · not confirmed yet** while no round has confirmed it on
  that mailbox) and offers **Unblock** and **Trust** on it. The list no longer moves under the pointer: new mail waits until
  the pointer leaves the list.
- Removing the trust or the mute of a whole domain from a Recent mail row asks first, naming every domain it takes off. The
  Trusted and Muted senders pages remove the entry you pick, without asking.
- If trusted.json cannot be read (another program holds it), nothing is blocked until it can be, and Senderban says so.
- Recent mail has a search box: it narrows the listed mail by sender, subject or mailbox. It searches the listed mail only
  (the newest of each mailbox) and reads nothing more from the server.
- **Star on GitHub** and **Rate on Windows** in the menu, under Sponsor. The Sponsor heart is now red.

### Fixed

- A new mail that came while Windows said you should not be interrupted (a screen snip being taken, a full-screen app,
  presentation, a locked screen) never popped up: it went to a Windows notification that Windows also kept off the
  screen. It now waits and pops up in the Senderban window as soon as Windows allows it, for up to 10 minutes; after that
  it goes to Notification Center as before. The log names the program that was in front (its file name only).

## [0.4.1] - 2026-12-13

### Fixed

- Gmail: a mailbox with no filters of its own could not block anyone ("Not blocked: Google refused the request"). Google
  answers an empty filter list with no content at all, which is now read as an empty list. The same answer is now
  accepted for an empty Inbox in Recent mail and for an empty MXroute blacklist.
- **Whole domain** is no longer offered for free mail domains under a country ending, such as hotmail.es, yahoo.ca or
  gmx.at: one click would have filed every sender of that provider away. A login at such a domain no longer makes the
  whole domain count as your own either, so its spammers can be refused at the server.
- An Outlook or Gmail account that was refused once by its provider with an access token that ended early stopped
  watching until Senderban was restarted. It now gets a new token and asks once more.
- A new mail that came while the notification window was hidden could stay unseen until Senderban was closed, if the
  window did not answer. After 30 seconds it now goes to the Windows notification.
- The Muted senders list was set aside as unreadable when another program (a virus scanner, a backup) held the file for
  a moment at start. It is now read again, and never written over before it has been read.
- A block whose rule is still waiting for the provider's next round no longer says "verified".
- Unblocking a sender whose whole domain is still blocked now says that its mail keeps going to Junk or Trash through
  the domain rule.
- Uninstalling Senderban now also removes its "start when I sign in" entry, so Windows no longer tries to start a
  program that is gone. An update keeps it.

## [0.4.0] - 2026-12-01

### Added

- **New mail in Senderban's own window.** New mail shows at the bottom right of the main display: the sender's name with
  its domain, the subject, From and the mailbox it came to, the spam score where the server gives one, a choice of
  **Only this sender** or **Whole domain**, and Junk, Trash, Block and Mute. Several mails stack in one window; the pointer on it holds them. With
  Whole domain chosen, Block stays greyed out ("Block: single senders only"): a server refuses single senders, not a
  domain. Gmail cards offer Trash and Mute for the sender only, as before.
- Settings: **Show new mail as** Senderban window or Windows notification. The Windows notification follows Do not
  disturb and stays in Notification Center. Senderban uses it by itself while Windows says not to interrupt you (a
  full-screen app, a presentation or a locked screen, for example), when the window cannot be drawn, and for more mail
  than the window can hold.
- **Recent mail**: a page with the 10 newest messages of each mailbox, newest first. Each row has the notification's own
  buttons: Junk, Trash, Block where the server refuses the sender and that switch is on, Mute, and Only this sender or
  Whole domain where the notification offers it. Gmail rows have Trash and Mute. A choice at the top shows one mailbox.
  The page is read when you open it and kept only in memory, for up to 3 minutes; nothing is read for it until you open
  it. A sender Senderban did not notify you about (more mail at once than a notification burst shows, for example) is
  marked "Not notified". Also in the tray menu.
- The sender's display name is shown next to its domain. A name made to look like an address or a domain is not shown.

### Changed

- A click on a notification now opens Recent mail, where the same mail has the same buttons. Before, a click on the
  notification's body showed the notification again. A notice that new messages were not announced opens it too.
- The **Don't ask again** page is now **Muted senders**, the name of the button that fills it. A search on Blocked
  senders that finds a muted sender says so and links to it.
- The Windows notification shows the sender's name with its domain, From and the mailbox it came to, and the Senderban logo. Its new
  **Domain** button replaces the Only this sender / Whole domain list: it moves the whole domain's mail to your default
  folder, and is left out where a domain must not be blocked (free mail, your own). When Block, Domain, Junk and Trash
  all show, Mute moves to the notification's menu. Gmail notifications keep Trash and Mute.
- A domain block that worked no longer warns that Gmail filters take single addresses while "Confirm each block" is
  off. With it on, the result starts with that note.

## [0.3.3] - 2026-11-23

### Added

- The Microsoft Store version asks Windows to start it when you sign in, after you have opened it once. Settings opens the
  Windows page that turns it off. (The installer keeps its own switch.)
- Senderban reads its rules on ManageSieve servers back: a few minutes after it starts and once a day. When another
  program had made its own filter script the active one, Senderban's rules are switched on again, next to that script,
  and you are told. When somebody edited, deleted or switched them off, you are told, nothing is written, and the list
  says that the blocks of that account are not confirmed.
- Mail of a sender you already blocked is recognised. If it was delivered after the block, the rule is read back at once
  and you are told; if it is older than the block (moved back to the Inbox, for example), no notification asks again.

### Fixed

- Filters you had added to the script `senderban-main` yourself could be lost: a block replaced that script when our
  include line had been taken out of it, and removing the account deleted it. Your lines now stay. Removing an account
  also takes our line out of scripts that are not active, where they can be edited safely; left there, it would have
  broken them once switched on.
- A mail whose sender could not be read (a damaged From line) gave no notification on IMAP accounts. It now gives one
  without a Block button, at most one an hour per account.
- After a network outage an account could stay away minutes longer than another one. The first account that gets through
  now makes the others try at once.
- A fault nobody caught left Senderban in an unknown state behind a Windows dialog. It is now written to the log and
  Senderban starts again, or closes when that happens twice within 10 minutes (with a notification, unless it was only
  starting). After its page died, the window loads afresh the next time you open it.

### Changed

- The log says who asked Senderban to quit, how old an announced mail was, and how each IMAP account is doing.

## [0.3.2] - 2026-11-12

### Added

- The release build also makes the Microsoft Store package and attests it beside the installer (ADR 0019). The Store
  listing is not live yet.

### Fixed

- A notification clicked in the notification centre after Senderban was closed came back without its subject ("subject not
  kept after a restart"). The click on the notification now carries the subject, cut to 60 characters and signed with the
  rest, so the notification shown again has it.

## [0.3.1] - 2026-11-12

### Changed

- A mail notification starts with who sent it: the sender's domain, or the address on a provider
  domain such as Gmail or Yahoo. A notification closed in the notification centre shows only its first line, which was
  the mailbox it came to. The mailbox is now a small line under the subject.

### Fixed

- A click on a mail notification in the Windows notification centre shows the notification and its
  buttons again on screen. In 0.3.0 it went back into the notification centre without appearing, so
  you were not asked again.

## [0.3.0] - 2026-11-12

### Added

- **Home**, the first view of the Senderban window: how many senders are blocked, with the blocks of
  each of the last 12 weeks as a bar and where their mail goes; three status lines (**Watch**,
  **Blocks**, **Servers**) that open the view they report on; your mailboxes with what each watcher
  is doing; and the four newest blocks.
- Each block and each **Don't ask again** entry shows the mailbox it was made from, and both lists
  have a mailbox filter. It lists every mailbox you have set up, each with its count. Entries made
  before 0.3 have no mailbox: they show under **All accounts** and under **Not recorded (before
  0.3)**.
- **Start Senderban when you sign in to Windows** in **Settings**, **Startup**. Off unless you turn it
  on; Windows keeps the choice. Not in the Microsoft Store version.
- **Sponsor** at the foot of the menu opens the maintainer's GitHub Sponsors page. Not in the
  Microsoft Store version.
- **Help** in the Senderban window: report a problem on GitHub, report a security problem privately,
  open the release notes, the website or the folder with the log files.
- An update check: once a day Senderban asks GitHub whether a newer version is out, and says so in a
  notification and on **Help**. Nothing is downloaded or installed. Turn it off in **Settings**,
  **Updates**. The Microsoft Store version does not ask; the Store updates it. See the
  [privacy policy](docs/privacy/index.html).

### Changed

- **Blocked senders** is a shorter list, newest first: the address, one line with the mailbox, where
  the mail goes and the date, and a mark only on an entry that needs a look.
- The Senderban window has a new look: a frosted side bar and sheet over a calm water colour, icons in
  the menu, and lists and cards as tinted panes. It follows the light or dark mode, and draws solid
  panes when the system asks for less transparency, more contrast or a contrast theme.

- The new-mail notification has one button per action: **Junk**, **Trash**, **Block** and **Mute**. The
  list above them now picks who it applies to, **Only this sender** or **Whole domain**, and starts on
  the sender. The buttons are fixed words, so they no longer grow with a long domain. **Mute** is what
  **Don't ask again** was in the list.
- The notification shows the sender's domain in bold with the whole address under it, and the mailbox
  the mail came to on the first line.
- **Block** is on a notification only after you turn on **Block at server when the mailbox can** in
  **Settings**. Before, it was always in the list and the switch only pre-selected it.
- A Gmail notification has **Trash** and **Mute**; its button is no longer red. Red is for **Block**.

### Security

- Electron 45.3.0 with its Chromium security fixes (0.2 shipped 45.2.1).

## [0.2.0] - 2026-11-01

### Added

- **Find my provider** on **Add mailbox**: type your address and Senderban reads your domain's mail
  records, asks the mail server what it is without signing in, and fills in the right form. Nothing is
  saved until you add the mailbox yourself. See [ADR 0018](docs/adr/0018-provider-detection.md).
- **Settings** page: the action a notification starts on (Junk or Trash), an opt-in to start on
  **Block at server** where the mailbox offers it, **Confirm each block**, and how long new-mail
  notifications stay on screen (Short, Long or Until I close them). See
  [ADR 0015](docs/adr/0015-settings-page.md).
- **Don't ask again** on a notification stops the notifications from a sender or a whole domain. It
  moves no mail and writes no rule, and its own page lists those senders, with a filter and **Remove**. See
  [ADR 0016](docs/adr/0016-dont-ask-again.md).
- **Spam filter** on each mailbox on a mail server, in **Accounts**: Low (score 15 or more), Medium
  (10) or High (5). The server moves that mail to Junk or Trash, also while Senderban is closed, or the
  notification says the mail is over your limit. It never blocks a sender by itself, and it needs a
  mail server that adds a spam score. See [ADR 0017](docs/adr/0017-spam-filter.md).
- Every notification now says what it cannot offer, for example "This mailbox has no block-at-server
  option".
- **Add mailbox** now takes any mail server that speaks IMAP and ManageSieve: pick MXroute, Migadu,
  mailbox.org or Purelymail, or **Other mail server** with your own host and port. The presets were
  checked on the providers' public ports without signing in; the rules themselves were measured on
  a local Dovecot, not on those providers.
- Before any password leaves the device, Senderban asks the ManageSieve port what it is, so a server
  without it, without encryption or with a bad certificate is named as such.
- **Outlook and Microsoft 365:** sign in with your Microsoft account, no setup of your own. Your block
  list becomes rules on the mailbox, so every mail app follows, and a sender goes to Junk or Deleted
  Items at the server. New mail shows a notification within about a minute. A work or school account
  whose organization must approve Senderban gets a link to send to its administrator. Measured on a
  personal Outlook.com account: sign-in, the notification, an address block written as a rule and
  read back, a domain block, Unblock, several blocks sharing one rule, and removing the account with
  its rule. A work or school account is not measured yet ([ADR 0013](docs/adr/0013-graph-adapter.md)).
- On Outlook, a domain block right under `.co`, `.ne`, `.in` or `.bi` is refused, because Outlook
  matches the text and the rule would also catch the same name under `.com`, `.net`, `.info` or
  `.biz`. Block the address instead. A domain under a longer suffix such as `.co.in` is written.
- **Other (IMAP)** under **Add mailbox**, for mailboxes with no rule Senderban can write (iCloud, Yahoo,
  AOL, GMX, Web.de). This is cleaning, not a server rule: while Senderban runs it moves a blocked
  sender's new mail to Junk or Trash, and clears the last 30 days of the Inbox when you block someone.
  With Senderban closed the mail stays in the Inbox. Measured on iCloud with one address block. Yahoo,
  AOL, GMX and Web.de ran on a local Dovecot server only.

### Changed

- Adding a mailbox or signing in to Gmail or Outlook restarts Senderban on its own a moment later, so
  the new account is watched without a click; the window opens again on **Accounts** if it was open.
  **Restart now** stays for removals and key changes, while watching is paused, and when a step is
  still running.
- A block that worked no longer shows a notification unless **Confirm each block** is on. Warnings
  and failures always show.
- The notification reads in two columns: the subject and the account on the left, the spam score on
  the right, with a green, yellow or red line for its level.
- New logo: a blue envelope with a red ban sign.
- On Windows 11, **This sender** uses the red button style that the Gmail button already had.
- Gmail no longer needs a Google Cloud project: the installer comes with Senderban's own client and
  you sign in with your Google account. Your own project stays available under **Use my own Google
  project (advanced)**.
- Servers without the Sieve `include` extension work: Senderban's rules become the active script
  when that place is free. A mailbox with its own active script on such a server is refused when
  added, and that script is never touched.
- A server that sends its capabilities in clear behind the STARTTLS reply is no longer refused. Those
  bytes are dropped unread and the capabilities are asked for over TLS.
- The MXroute key card shows only when you have an MXroute mailbox or a saved key.

## [0.1.4] - 2026-10-31

### Changed

- A new window: **Blocked senders** and **Accounts** in a side bar, one **Restart now** bar, and
  **Add mailbox** with MXroute and Gmail in one place. The list can be narrowed to what sits at the
  server, in Junk or Trash, or needs a look, and each address dims its local part so that the
  domain stands out.
- **Accounts** groups mailboxes by mail domain, with **Block at server** on the domain and the state
  of each mailbox's watcher next to it. **Advanced** is gone: the key lives under **Accounts**.
- The side bar shows what Senderban is watching, and watching can be paused there as well as from
  the tray.
- The notification's domain button names the domain: **All of example.org**. A long domain keeps
  its end, **All of …attacker.example**, because Windows cuts a button with no ellipsis.
- The domain button is no longer offered for a public suffix or a shared host (Public Suffix List,
  through `tldts`), or for more mail providers. A domain already on your list keeps working.

### Fixed

- A Gmail sign-in keeps offering **Restart now** after the window is closed.
- **Blocked senders** no longer says more than it knows: while a mailbox's last update failed, its
  entries read **Not confirmed**, count under **Needs a look** and a line names the mailbox. **At
  server** holds only what a running server blacklist holds.
- Pause and Resume no longer leave a mailbox unwatched when the tray and the window are used
  together, and Pause waits for every mailbox at once.
- Pause and Resume no longer send a refused password again: a stopped account stays stopped until
  you sign in again or restart.

## [0.1.3] - 2026-10-30

### Changed

- The MXroute API key now lives apart from your mailboxes. Removing a mailbox leaves the key alone,
  even the last one; **Remove key** under **Advanced** is the only way to delete it, and it asks
  first. It stops being used at once, before any restart. One key covers every mailbox and domain
  on your MXroute account, and a key stored by an older version moves over by itself.
- **Block at server** is now switched on per mail domain, and a mailbox removed and added back keeps
  the choice.

### Fixed

- Removing the mailbox that held the key no longer switches **Block at server** off for good on the
  other mailboxes of that domain: they pick it up at the next restart.
- After **Remove key**, or with an unreadable key file, Unblock no longer reports a sender as fully
  unblocked while it may still be on your MXroute blacklist: it tells you to delete it in your
  MXroute panel.
- The window keeps offering **Restart now** after a key is saved or removed, or a domain switched.

## [0.1.2] - 2026-10-30

### Added

- Remove an MXroute mailbox in the **Blocked senders** window. Senderban deletes its rules from the
  mail server first, then forgets the password. If the rules cannot be deleted it says so and asks.

### Changed

- Adding an account now asks first, in a box the app itself draws, naming the server that will
  receive the password.
- Closing the window during the login check cancels the add: nothing is stored.
- **Restart now** stays on offer after the window is closed and opened again.
- A saved account refreshes the list at once, and says when blocks on your list stop applying
  because that mail domain now counts as your own.

### Fixed

- A certificate that does not verify now has its own message, apart from a server that cannot be
  reached.
- An account file can no longer reuse the mailbox of another account under a new id, or take an id
  ending in `.mxroute` or `.gmail`.
- An account whose id clashes with another lane no longer stops the app at start: that account is
  skipped.
- A mail too large to read no longer stops notifications for its mailbox: Senderban steps past it
  and says how many messages it did not announce.
- More private and reserved names are refused as a mail server (`.arpa`, `.onion`, `.svc`).
- A vacation message with an odd quote in it no longer makes the active Sieve script unreadable.
  A script Senderban cannot read is not edited.
- The password field counts bytes, as the check behind it does.

### Security

- A single IMAP response is capped at 8 MiB (4 MiB per line or literal), down from imapflow's 1 GiB
  and 2 GiB defaults.

## [0.1.1] - 2026-10-30

### Added

- Add an MXroute mailbox in the **Blocked senders** window with its address, password and server.
  Senderban signs in over IMAP and ManageSieve first and stores nothing unless both work.

### Fixed

- ManageSieve now checks the certificate of a server reached by IP address against that address.
- Passwords with control characters or over 255 bytes are refused when an account is added.
- A ManageSieve login that runs out of time now closes its connection, so the password is not sent
  after the form has answered.
- Closing an IMAP session no longer waits more than 5 seconds for the server to answer LOGOUT.
- Reserved names such as `mail.test` or `mail.home.arpa` are refused as a mail server.
- An address directly under a country suffix, such as `co.uk`, no longer makes the whole suffix
  count as your own mail.

### Known limits

- An MXroute account cannot be removed in the app yet.

## [0.1.0] - 2026-10-30

First release. Windows only.

### Added

- Windows notification for each new mail, with a one-click block written on the mail server.
- MXroute: IMAP IDLE watcher, Sieve rules (Junk or Trash), whole-domain blocks, and an optional
  **Block at server** through the MXroute blacklist.
- Gmail: sign-in through your own Google Cloud project, new-mail polling, filters that move mail to
  Trash. No whole-domain block.
- One block list shared by all accounts, with a **Blocked senders** window to filter and undo.
- Per-user installer, `SHA256SUMS` and build provenance attestation. The installer is unsigned.

### Known limits

- MXroute and other IMAP accounts are added with `--add-account` and a JSON file; there is no form.
- Gmail setup needs your own Google Cloud project ([guide](docs/gmail-setup.md)).
- Outlook, Hotmail and Microsoft 365 are not supported yet (planned for v0.2).
