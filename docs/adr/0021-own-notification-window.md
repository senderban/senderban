# 0021 — Our own notification window for new mail

Status: **accepted** (2026-12-01, Ali: "G", prototype approved). Supersedes ADR 0007 for the new-mail announcement; the native toast
of ADR 0007 stays for everything else and as the fall-back below. ADR 0004 (the first popup, withdrawn the same day for 0007) is the
ancestor of this one; what made 0004 go is answered point by point under "What 0007 had that a window lacks".

## Context

A native toast can hold only text, images, buttons, inputs and selections (Microsoft Learn, "Toast content": no check box, no layout
of our own, a button cannot be greyed out). The new-mail card needs two side-by-side choices of who ("Only this sender", "Whole
domain"), four buttons under them, "Block" hidden while the whole domain is chosen (a domain is never refused at the server), a
From/To block and a spam strip that line up. 018 tried three rounds of native layouts; each needed a compromise (a "Domain" button, a
selection box). Ali chose G: our own window (2026-12-01), prototype `senderban-proto-g` (380 x 268 px, bottom right).

## Decision

1. **One stack window, many cards.** New mail is shown in a single frameless window in the bottom-right corner of the primary display's
   work area, 12 px from its edges. Each announced mail is a card in it; the newest is at the bottom. The window is shown only while it
   holds a card; after the last one it is hidden and kept loaded for `NOTICE_LINGER_MS` = 60 s, so mail that comes one by one does
   not build a renderer per mail, then destroyed. Measured 2026-12-01 (Electron 45.3.0, Windows 11 build 26200, throwaway harness
   with the prototype page): the app without a window 185 MB working set; one window 305 MB; each further window 83-86 MB more (4
   windows 557 MB); back to 236 MB after closing. One window per card (ADR 0004) would cost about 85 MB per card, so a burst of four
   would add 370 MB; one window holds the whole stack for the cost of the first.
2. **Window options.** `frame:false`, `transparent:true`, `resizable/movable/minimizable/maximizable/fullscreenable:false`,
   `skipTaskbar:true`, `alwaysOnTop:true`, `focusable:false`, shown with `showInactive()`: it never takes the keyboard from what the
   person is typing in. Height follows the cards (the page reports its height, main clamps it to the work area).
3. **Stack and queue.** At most `NOTICE_VISIBLE_MAX` = 4 cards, and never more than fit: `floor((workArea.height - 2*12 + 8) /
(NOTICE_CARD_MAX_HEIGHT + 8))`, at least 1, with `NOTICE_CARD_MAX_HEIGHT` = 300 DIP. On a 1920x1080 display at 100% that is 3,
   at 150% 2. Further cards wait in a queue of `NOTICE_QUEUE_MAX` = 8 (two more rounds of the stack); one more goes to the
   native toast at once (`notice-fallback`, `reason: "queue"`), which Windows queues and keeps in Notification Center. No mail is
   dropped. While the pointer is on the window no new card joins the stack (nothing moves under the pointer); it waits in the queue.
   A waiting card asks the gate (point 7) again when its turn comes.
4. **Lifetime.** A card closes after the Settings page's notification time: `short` 8 s, `long` 25 s, `until-closed` never (the native
   values measured in ADR 0015: 7.9 s and 27.4 s). The pointer over the window pauses every card's time, at most `NOTICE_HOVER_MAX_MS` = 120 s
   (a lost `mouseleave` must not hold them for good); leaving it restarts what was left. A running block pauses its card. After a click the card shows the outcome in place; an outcome that is "ok" while "Confirm
   each block" is off closes the card at once (as the native path shows no second toast then), anything else stays `short`. A card closed while
   its block runs, or lost with its window, does not lose the outcome: a warning or a failure (and an "ok" with "Confirm each block"
   on) comes as a native notice, as on the native path.
   5a. **A page that does not draw.** A window whose page has not reported its size within `NOTICE_READY_MS` = 30 s, or that fails to
   load (`loadFile` rejected, `did-fail-load`), or whose renderer dies, or that closes by itself, hands every card nobody clicked to
   the native toast (`notice-failed` with the reason and counts, then `notice-fallback` per card). The next mail builds a new window.
5. **Displays and DPI.** Positions are in DIP from `screen.getPrimaryDisplay().workArea`; Electron scales. The stack is laid out again on
   `display-added`, `display-removed` and `display-metrics-changed` (taskbar moved, scale changed). Cards on a secondary display are
   out of scope: Windows shows its own toasts on the primary display too.
6. **Body click.** A click on a card outside its controls opens Recent mail at that mail's list, as the native toast's body does.
7. **The gate: when the window is not used.** Before each mail the app asks Windows whether the person may be interrupted:
   `SHQueryUserNotificationState` (shell32, documented since Vista; Microsoft Learn says to show notifications only when it returns
   `QUNS_ACCEPTS_NOTIFICATIONS` = 5). Any other value (a full-screen app or Direct3D game, presentation settings, quiet time, a
   Store app in front, `QUNS_NOT_PRESENT` when the session is locked) or a failed call sends that mail to the native toast of ADR
   0007, which Windows holds back or shows by its own rules (Focus Assist, Do Not Disturb, Action Center). Measured 2026-12-01 on
   this machine: the call returns 0 (S_OK) and state 5 at the desk; 1000 calls take 239 ms (0.24 ms each).
   Windows 11 "Do not disturb" is not one of the documented states; whether the call reports it was not measured. So the Settings page
   gets a choice "Show new mail as: Senderban window | Windows notification" (`notificationStyle`, default `window`): a person who
   wants Do Not Disturb, Narrator or the Action Center for every mail picks the second.
   **Amended 2026-12-13: a closed gate holds the mail; it no longer hands it to the native toast.** Measured on 0.4.1 the same
   day: Windows answers 2 (busy) while a screen snip is being taken (14:33:14-18, Snipping Tool's capture overlay in front; its
   editor in front read 5), and a mail announced at such a moment went to the native toast, which Windows kept off the screen
   as well: no popup at all (log: `notice-gate state-2`, no `notice`; of the 27 gate readings in the log, 3 were 2 and 3 were 1).
   Now a mail that meets a valid answer other than 5 waits in `NoticeHold` (`notice-hold.ts`): at most `NOTICE_HOLD_MAX` = 8
   mails (one more takes the native toast, `notice-fallback reason: "hold"`), each at most `NOTICE_HOLD_MAX_MS` = 10 min (then
   the native toast, `notice-release reason: "expired"`). While one waits the gate is asked every `NOTICE_HOLD_POLL_MS` = 2 s;
   on 5 they go to the window oldest first, also before a new mail that finds the gate open. A failed or unavailable gate, or
   the Settings choice changed to the Windows notification meanwhile, sends them to the native toast. A card in the window's
   queue that finds the gate closed at its turn is handed back the same way (`notice-deferred`) and keeps the time it was first held, so the 10 minutes count from the first hold and it goes before younger held mails. A mail whose hand-over throws does not stop the rest of the batch. The `notice-hold` line names
   the program in front by its file name only (`front`: lowercased ASCII `name.exe`, else `other` or `unknown`), read only
   while a mail is held (point 8).
8. **The FFI.** Electron has no API for this call. It is made through `koffi` (MIT, N-API, prebuilt binary in a per-platform
   package, no compiler and no download at install: its install script only tests the prebuilt binary and builds from the bundled
   source if that fails). Pinned exact to 3.3.8 (published 2026-11-13; 3.4.0 of 2026-11-30 was under a day old, install rule). It loads
   shell32 by its full path (`%SystemRoot%System32shell32.dll`; it is also a KnownDLL, so Windows maps the system copy whatever
   the search path) and declares exactly one function for the gate. Since 2026-12-13 `foreground.ts` declares five more, only for
   the log line of a held mail, user32 and kernel32 by full path as well: `GetForegroundWindow`, `GetWindowThreadProcessId`,
   `OpenProcess` (with `PROCESS_QUERY_LIMITED_INFORMATION` alone), `QueryFullProcessImageNameW` (into a 32,767-unit buffer; a
   longer path reads as unknown) and `CloseHandle` (on every path). Measured on this machine: `code.exe` read, 13.8 ms for the
   first two readings with the load. Nothing else is called through it. If `koffi` fails to
   load (missing binary, a future Windows on ARM build) the gate reads as closed and every mail takes the native path, logged once
   (`notice-gate`, `result: "unavailable"`).
9. **What stays native.** "N more new messages were not announced", the unreadable-sender and own-address notices, results of a
   Recent-mail click, watcher and sync notices: these stay native toasts, in the Action Center.

## What 0007 had that a window lacks (the reasons 0004 was withdrawn)

- **Focus Assist / full screen:** the gate in point 7, plus the `notificationStyle` choice.
- **Action Center:** a card nobody saw is gone from the screen; the mail is still on the Recent mail page with the same buttons. A
  card the window could not show at all (queue full, page failed, gate closed since) is a native toast, in Notification Center. The
  native toast kept only the last 20 per app.
- **Lock screen:** the window never shows sender or subject on the lock screen; the native toast may (ADR 0007, not checked). A gain.
- **Keyboard and screen readers:** a window that cannot take focus cannot be used with the keyboard, and Narrator does not announce
  it. The same mail is on Recent mail, a normal focusable window with the same actions, and `notificationStyle: windows` gives native,
  announced toasts. The card has `role="dialog"` with a label so a pointer-driven reader can name it. This is a real cost, named.

## Scale budget (A0)

- Unit: an announced mail. The watcher announces at most `DEFAULT_MAX_PER_DRAIN` = 5 per drain per account; the rest are one
  "N more" native notice. At 50 accounts (`MAX_ACCOUNTS`) a simultaneous drain is at most 250 cards: at 1920x1080 and 100%, 3 on
  screen, 8 queued, 239 native toasts (as 0.3 showed all 250). 10x of the one-account case (50 cards): 3, 8 and 39. A single account
  (5 cards): 3 shown, 2 queued, none native. Steady state with no mail: no window, no timer, no listener but three `screen` events
  registered once; within a minute of the last card one hidden window and its renderer.
- Memory: one renderer process while the window lives: +186 to +190 MB over the harness without a window with the real page and three
  cards (Measured below), +120 MB with the prototype page and one card; zero a minute after the last card. After closing, the prototype
  harness stayed 51 MB above its start; whether that grows with each open and close is not measured (performance review W4).
- Window churn: with `long` (the default) and mail 25 s apart the window never goes; with `short` the linger minute covers gaps up
  to 60 s. At most one build per lifetime plus a minute.
- Timers: one `setTimeout` per visible card (at most 4), one for the page to draw, one for the linger minute, one for the hover
  bound; all cleared on close, pause, failure and quit; none for queued cards.
- Gate: one shell32 call per announced mail and one per waiting card at its turn, 0.24-0.27 ms, synchronous, main process: 250 calls in
  the worst burst are under 70 ms spread over the drain. While a mail is held: one more call every 2 s, at most 300 in its 10
  minutes (about 75 ms), one timer, none when nothing is held. The hold keeps at most 8 mails whatever the account count, so at
  50 accounts (`MAX_ACCOUNTS`) a burst while the gate is closed is 8 held and the rest native toasts, as before. One foreground
  reading per held mail (at most 8 per hold). koffi's first load: 21-82 ms in Node (performance review), once a session.
  No new network request, no provider call: the window does nothing the toast did not.
- Log: `notice` per card shown, with `waitMs` (announced to on screen) and `queued`; `notice-fallback` with its reason;
  `notice-failed`; `notice-gate` when the answer changes; `notice-hold` (`state`, `held`, `front`), `notice-release` (`reason`,
  `mails`, `heldMs`), `notice-deferred`. No address or subject.

## Security

- **Window:** sandboxed renderer, `contextIsolation`, no Node, `devTools:false`, `spellcheck:false`, navigation and `window.open`
  denied, CSP `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'`. The page is a fixed local file; nothing
  remote, no sender logo, favicon or BIMI. Mail text (name, subject, From, To) is set only with `textContent` and cut with CSS.
- **Preload:** one function `notice.send(message)` and one listener `notice.onView(callback)`; `ipcRenderer` is not exposed.
- **IPC:** one channel `notice` (invoke). Every message is parsed in main with a Zod discriminated union of strict objects:
  `{type:"ready"}`, `{type:"size", height}` (integer DIP, `{min 40, max 1224}`: four cards of 300 and three gaps of 8), `{type:"hover", on}` (boolean),
  `{type:"close", card}`, `{type:"open", card}`, `{type:"act", card, act, scope}` with `act` in `junk|trash|reject|mute` and `scope` in
  `address|domain`. The sender must be the notice window's own main frame (process and routing id, as ADR 0004 and the manage window).
- **Card keys, not addresses.** The page never sends an address or a pending id. Each card has a random 128-bit key (`randomUUID`) that
  main maps to its pending id; a key is spent by its first act, a second click finds nothing. The plan asked for the pending id in the
  message: the key is stricter, because the page cannot name another card's mail even by guessing.
- **Only what the card offered.** Main checks the act and scope against the card's own offer (`offered`, the rule of the Recent row):
  Gmail Trash and Mute, address only; the domain only when the card had the choice; "Block" only when it was shown, and never with the
  whole domain. Then the click takes the toast's own path and gates (`choose` / `quiet` -> `blockPending`: own address, unreadable
  sender, `blockableDomain`, Gmail held to Trash).
- **Supply chain:** `koffi` is the only new dependency (security review 2026-12-01, FLAG-3: one maintainer, no npm provenance, an
  unsigned binary in the main process). Exact pin; the lockfile's sha512 fixes each tarball
  (`@koromix/koffi-win32-x64@3.3.8`: `Ef9XpIn/AfnZWMI1lvA6IOjCsTVRlako+BXosp4cRaLZZXkgjwiBVqYXXhqZix1G8e+27UAv97XBTmDEyfS7jA==`), and
  `koffi.node` in it is SHA-256 `b3d02113959ead19111ce8f4042829f7fe8b88f9c829bdb333d93c2c7ef484e4` (measured 2026-12-01). Its install
  script makes no network request. A version bump is a new review.

## Measured (2026-12-01, Windows 11 build 26200, 1920x1080 at 100%, Electron 45.3.0, development build)

A throwaway harness ran the real `Notices` class (`dist/notices.js`) and page with sample mail and captured the screen: three cards
stack bottom right in one window (work area 1920x1032: 3 visible, window 380x760 at x 1528); light and dark; a Gmail card with "Whole
domain" greyed out and its note, Trash and Mute only; "Block" only where the server refuses; a 24-letter name, a 30-letter "W" name and
a 26-letter CJK name cut by CSS with an ellipsis while the identity beside it stays whole; a 57- and a 60-character domain shown by its
end (`…secure-login.attacker.test`, `…xxx.example`); a free-mail sender as `friend.with.a.very.lo…@outlook.com`; emulated
`forced-colors: active` (borders, buttons and the choice drawn by the system). A click: "Whole domain" chosen hides "Block" (computed
`visibility: hidden`), Junk then reaches the handler as `scope: domain, action: junk` with the card's pending id, and the outcome shows
in the card. With 3 cards the harness process held 371-375 MB working set (the prototype harness without a window: 185 MB). From `show`
to the window on screen: 1.6-12 s, on a machine whose CPU was at 100% from another process the whole time; a plain window with the
prototype page took 2-24 s to load under the same load, so that time is the machine's, not a budget. With
`force-device-scale-factor=1.5` the layout gave a 1280x688 work area, 2 visible cards and the window at x 888, y 168, 381x508 (the
bottom-right corner, as computed), but the screen capture did not show the window: 150% is not measured on screen.

## Not measured (RC-6 and later)

125% and 150% display scaling on screen; a second display; `SHQueryUserNotificationState` during a full-screen video, a PowerPoint slide
show and Windows 11 Do Not Disturb; the installed build (koffi's binary unpacked from app.asar); Narrator.

Sources: Microsoft Learn, SHQueryUserNotificationState function (shellapi.h) and QUERY_USER_NOTIFICATION_STATE enumeration;
Microsoft Learn, Toast content; Electron, BrowserWindow (`focusable`, `showInactive`, `transparent`) and Security checklist; the koffi
documentation (start, functions, output parameters, migration to 3.x).

## Amendment 2026-12-01: renderer backgrounding off

A hidden window's renderer runs at background priority in Chromium. On a busy machine the page of a new mail then took 24.8 s and
more than 30 s to load (RC-9 and RC-8 logs), so the mail fell back to the Windows notification. The app now starts with the Chromium
switch `disable-renderer-backgrounding` (main.ts). Probe on the packaged page at 100% CPU: hidden 0.5-1.6 s in 4 of 6 runs, 37 s and
over 60 s in 2; with the switch 0.19-0.63 s in 6 of 6. The window also sets `backgroundThrottling: false`, so a window hidden once
still runs the animation frame its page measures its height in.

## Amendment 2026-12-01: "Block" greyed out with a note, not hidden

Ali read the hidden "Block" (RC-10) as the domain choice not working. While "Whole domain" is chosen, "Block" now stays in its place
greyed out (disabled, dashed edge like the greyed choice, `GrayText` under forced colours) and one line under the buttons says
"Block: single senders only" (`aria-describedby` on the button). The line shows only when the card offers "Block" at all. Harness on
the built page (sample data, light, dark, emulated `forced-colors: active`): before the choice Block enabled and the line hidden;
after it Block disabled, the line shown, the window sized again; a click on the greyed Block sends nothing. Main still refuses a
domain `reject` (`blockPending`), whatever the page sends.
