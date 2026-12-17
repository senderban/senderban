/* global els, senderValue, pill, view, watch, watchedNames */
// The Recent mail page of the sandboxed manage page (017): the newest mail of each account, read by main when the page opens.
// Senders and subjects came from mail headers (untrusted): `senderValue` and `textContent` only. A row's buttons send its key
// (a UUID main gave with the rows) and one word; no address goes back to main.
// Scale: RECENT_MAX (10) rows per account, MAX_ACCOUNTS (50) accounts: 500 rows at most. A look under the pointer costs one signature
// pass over the rows (JSON of 6 fields each, 500 at most) and no redraw; off the pointer it draws once per read; a click redraws only
// the clicked row. No timer or listener of its own beyond the 2 s re-ask while an account is still reading.
const rcApi = window.senderban;
const rcEls = {
  list: document.getElementById("recent-list"),
  empty: document.getElementById("recent-empty"),
  problems: document.getElementById("recent-problems"),
  status: document.getElementById("recent-status"),
  held: document.getElementById("recent-held"),
  refresh: document.getElementById("recent-refresh"),
  account: document.getElementById("recent-account"),
  filter: document.getElementById("recent-filter"),
};

// What the row says beside the sender; a plain row says nothing. Only "Not notified" is worth a look, so only it is a pill with a
// dot; the settled states are plain muted text (a colour or a dot would claim attention they do not need).
const RC_MARK = {
  blocked: "Blocked",
  // On the list, and no round has confirmed it on this mailbox yet: the one sign that is not settled, and Unblock still works.
  pending: "Blocked · not confirmed yet",
  trusted: "Trusted",
  muted: "Muted",
  missed: "Not notified",
  own: "Your own address",
  unreadable: "Sender could not be read",
};
// The toast's own words for its buttons (BUTTON_LABELS in toast.ts): one action, one name. "Block" refuses at the server.
const RC_ACT = { junk: "Junk", trash: "Trash", reject: "Block" };
const RC_PROBLEM = {
  offline: "not connected",
  error: "could not be read",
  limit: "Senderban's own daily limit for this page is reached",
  large:
    "a message there is too large to list; Senderban tries again after ten newer messages, or in half an hour",
  reading: "still reading",
};
const RC_TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const RC_DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

// Null until the first read worked: "No mail" would be a claim about mailboxes that were not read.
let rcView = null;
// Rows (rcId) whose click is running: their buttons stay off until the answer, also through a redraw, which gives new keys.
const rcActing = new Set();
// Rows (rcId) where "Domain" is chosen and not clicked yet: a redraw (any look) keeps the choice, also while the mailbox choice hides the row. Only rows of the look are kept.
const rcDomainChosen = new Set();
// The mailbox the list shows ("" = all). Only filters what main already read: choosing one reads nothing.
let rcAccount = "";
// The search text, lower case ("" = no search). Like the mailbox choice it filters the listed mail: typing reads nothing.
let rcNeedle = "";

// A look that changes the rows while the pointer is over the list is not drawn: a new mail would push the row under the pointer
// down and the click would land on another sender (A1). The look is kept (rcView) and drawn when the pointer leaves, or at once on
// anything the person does themselves (search, mailbox choice, Refresh, switching here, a click on a row's own button).
let rcHeld = false;
// What the list on screen was drawn from: one { id, sig } per row. Null until the first draw.
let rcDrawn = null;
// Rows (rcId) whose own click is waiting for its look: the look draws when one of them changed, pointer or not.
const rcSettle = new Set();
// The next look comes from a Refresh or from switching to this page: it draws at once.
let rcForce = false;

function rcMatches(row) {
  return [row.from, row.subject, row.account].some((text) =>
    (text ?? "").toLowerCase().includes(rcNeedle),
  );
}

function rcStatus(tone, text) {
  rcEls.status.hidden = text === "";
  rcEls.status.dataset.tone = tone;
  rcEls.status.textContent = text;
}

function rcWhen(ms) {
  if (ms === null) return "";
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString()
    ? RC_TIME.format(date)
    : RC_DAY.format(date);
}

// A row as the page knows it across reads: the key changes with each read, the mail does not. Used to put focus back after a redraw.
function rcId(row) {
  return [row.account, row.from ?? "", String(row.receivedMs), row.subject].join("\n");
}

// `scopeOf` reads the row's "Sender / Domain" choice at the click (the toast has a Domain button for the same).
function rcButton(label, act, row, scopeOf) {
  const button = document.createElement("button");
  button.type = "button";
  // "Block" keeps no copy of later mail: the one button in the error colour, as it is the toast's one red button.
  button.className = act === "reject" ? "small critical" : "small";
  button.textContent = label;
  // Who the click acts on: the sender, or the domain while "Domain" is chosen (rcScope keeps it in step).
  button.dataset.label = label;
  // A blocked row can be domain-blocked with no domain choice of its own (`row.domain` null): the sender then.
  const who = scopeOf() === "domain" ? (row.domain ?? row.from) : row.from;
  button.setAttribute("aria-label", `${label} ${who}`);
  button.dataset.row = rcId(row);
  button.dataset.act = act;
  // Not `disabled` while a click runs: a disabled button drops the keyboard focus to the page.
  if (rcActing.has(rcId(row))) button.setAttribute("aria-disabled", "true");
  button.addEventListener("click", () => {
    void rcAct(row, act, scopeOf());
  });
  return button;
}

// The toast's choice of who its buttons apply to, on rows whose toast has it (not Gmail, not a free-mail domain).
function rcScope(row) {
  const select = document.createElement("select");
  select.className = "small";
  select.setAttribute("aria-label", `Apply to, mail from ${row.from}`);
  // Found again by rcRefocus after a redraw, as a button is.
  select.dataset.row = rcId(row);
  select.dataset.act = "scope";
  const sender = document.createElement("option");
  sender.value = "address";
  sender.textContent = "Sender";
  const domain = document.createElement("option");
  domain.value = "domain";
  // Cut from its start as the toast's choice is (domainTail in main): the end a look-alike cannot fake stays. Whole on hover.
  domain.textContent = `Domain ${row.domainLabel ?? row.domain}`;
  domain.title = row.domain;
  select.append(sender, domain);
  if (rcDomainChosen.has(rcId(row))) select.value = "domain";
  select.addEventListener("change", () => {
    if (select.value === "domain") rcDomainChosen.add(rcId(row));
    else rcDomainChosen.delete(rcId(row));
    const who = select.value === "domain" ? row.domain : row.from;
    for (const button of select.parentElement?.querySelectorAll("button") ?? []) {
      button.setAttribute("aria-label", `${button.dataset.label} ${who}`);
    }
  });
  return select;
}

// Everything a row shows or offers that a new look can change; the key (new on each read) and the time of the same mail are not in it.
function rcSignature(row) {
  return JSON.stringify([
    rcId(row),
    row.mark,
    row.blockedScope ?? null,
    row.acts,
    row.domain ?? null,
    row.domainLabel ?? null,
  ]);
}

// Whether the pointer is over the list now. The browser knows (:hover, also after the list was hidden and shown); a page that cannot
// ask keeps its own count from pointerenter and pointerleave.
let rcPointerIn = false;
function rcPointerOver() {
  try {
    return rcEls.list.matches(":hover");
  } catch {
    return rcPointerIn;
  }
}

function rcRow(row) {
  const li = document.createElement("li");

  const what = document.createElement("div");
  what.className = "what";
  // Two lines: the sender with the time and the mailbox at the top right corner, then the subject with the whole row to itself
  // (Ali 2026-12-14).
  const top = document.createElement("div");
  top.className = "rc-top";
  if (row.from === null) {
    // Words of the page, not data: the UI face, not the mono of an address.
    const unknown = document.createElement("div");
    unknown.className = "muted";
    unknown.textContent = "Unknown sender";
    top.append(unknown);
  } else {
    top.append(senderValue(row.from));
  }
  const corner = document.createElement("div");
  corner.className = "meta rc-corner";
  const account = document.createElement("span");
  account.className = "source";
  account.textContent = row.account;
  account.title = `To ${row.account}`;
  const when = document.createElement("span");
  when.className = "facts";
  when.textContent = row.receivedMs === null ? "" : `${rcWhen(row.receivedMs)}  ·  `;
  top.append(corner);
  const line = document.createElement("div");
  line.className = "meta line";
  const subject = document.createElement("span");
  subject.className = "source subject";
  subject.textContent = row.subject === "" ? "(no subject)" : row.subject;
  subject.title = subject.textContent;
  line.append(subject);
  what.append(top, line);
  li.append(what);

  // The mark is on the row too, so a blocked one carries its band down the whole row (app.css), not only a word at its side.
  li.dataset.mark = row.mark;
  const word = RC_MARK[row.mark];
  if (word !== undefined) {
    const flags = document.createElement("div");
    flags.className = "flags";
    if (row.mark === "missed") {
      flags.append(pill("", word));
    } else if (row.mark === "pending") {
      flags.append(pill("warn", word));
    } else if (row.mark === "trusted") {
      flags.append(pill("ok", word));
    } else if (row.mark === "blocked") {
      // In the error colour with its dot, as the Block that made it: the one state on this page that refuses mail.
      flags.append(pill("error", row.blockedScope === "domain" ? "Blocked · whole domain" : word));
    } else {
      const settled = document.createElement("span");
      settled.className = "meta";
      settled.textContent = word;
      flags.append(settled);
    }
    // In the corner group, before the time: beside the row it would take width from the subject.
    corner.append(flags);
  }
  corner.append(when, account);
  // A sender that cannot be matched, or the person's own address, has nothing to click: the toast has no button for it either.
  // A blocked sender's mail no longer reaches the Inbox, so there is nothing left to mute: Unblock or Trust.
  if (row.from !== null && !["own", "unreadable", "blocked", "pending"].includes(row.mark)) {
    const actions = document.createElement("div");
    actions.className = "row rc-actions";
    // A trusted row has one way on, off the whole list: nothing to choose.
    const scope = row.domain === null || row.mark === "trusted" ? null : rcScope(row);
    const scopeOf = () => (scope === null ? "address" : scope.value);
    if (scope !== null) actions.append(scope);
    // The buttons in their own group at the right: the choice starts every row at the same place, however many buttons follow.
    const buttons = document.createElement("div");
    buttons.className = "rc-buttons";
    // The toast's order: Junk, Trash, Block, then Mute, then Trust (the page's own). app.css places each by its data-act in its own column (.rc-buttons): a new
    // act needs its column there too, and this order must stay the drawn one, or Tab would not follow the eye.
    for (const act of row.acts) {
      const label = RC_ACT[act];
      if (label !== undefined) buttons.append(rcButton(label, act, row, scopeOf));
    }
    // A trusted or a muted sender has no block button: its way off that list is here (ADR 0022).
    if (row.mark === "trusted") {
      buttons.append(rcButton("Untrust", "untrust", row, scopeOf));
    } else if (row.mark === "muted") {
      buttons.append(rcButton("Unmute", "unmute", row, scopeOf));
      buttons.append(rcButton("Trust", "trust", row, scopeOf));
    } else {
      buttons.append(rcButton("Mute", "mute", row, scopeOf));
      buttons.append(rcButton("Trust", "trust", row, scopeOf));
    }
    actions.append(buttons);
    if (actions.querySelector("button") !== null) li.append(actions);
  } else if ((row.mark === "blocked" || row.mark === "pending") && row.from !== null) {
    // Unblock where Block stood (column 3): a mistaken click is taken back from the same place, without leaving the page.
    const actions = document.createElement("div");
    actions.className = "row rc-actions";
    const buttons = document.createElement("div");
    buttons.className = "rc-buttons";
    buttons.append(rcButton("Unblock", "unblock", row, () => row.blockedScope ?? "address"));
    // Trusting a blocked sender takes its block off (Ali 2026-12-14).
    buttons.append(rcButton("Trust", "trust", row, () => "address"));
    actions.append(buttons);
    li.append(actions);
  }
  return li;
}

// After a redraw, focus goes back where it was: the same button of the same mail, else that row's other button, else the first
// button from the same place on, else the title. A keyboard user must not Tab through every row again after each click.
function rcRefocus(was) {
  // A hidden "Block" (Domain chosen) takes no focus. Defence only: choosing the domain moves focus to the choice, so Block is
  // not the focused button when it hides, and Junk comes before it in every row.
  const buttons = [...rcEls.list.querySelectorAll("button:not([hidden]), select")];
  const same = buttons.find((b) => b.dataset.row === was.row && b.dataset.act === was.act);
  const sameRow = buttons.find((b) => b.dataset.row === was.row);
  const later = [...rcEls.list.children]
    .slice(Math.max(0, was.index))
    .map((li) => li.querySelector("button:not([hidden])"))
    .find((b) => b !== null);
  (same ?? sameRow ?? later ?? els.title).focus();
}

// The mailbox choice, sorted as Blocked senders' is: every watched mailbox (an empty Inbox too) and every one of this look. Rows and
// the status both name a mailbox by main's `runtime.labels` (two accounts with one label are one choice; each row still acts on its
// own key). Shown from two mailboxes on. A chosen mailbox that left the look stays chosen and listed: the page says "No mail in this
// Inbox." rather than switching to all mailboxes unasked. Rebuilt only when the names change, so an open or keyboard-stepped choice
// is not replaced under the person by a redraw.
function rcFillAccounts() {
  const names = [
    ...new Set([
      ...watchedNames(),
      ...rcView.rows.map((row) => row.account),
      ...rcView.problems.map((problem) => problem.account),
      ...(rcAccount === "" ? [] : [rcAccount]),
    ]),
  ].sort();
  rcEls.account.hidden = names.length < 2 && rcAccount === "";
  const values = ["", ...names];
  const had = [...rcEls.account.options].map((option) => option.value);
  if (had.length === values.length && had.every((value, i) => value === values[i])) return;
  const all = document.createElement("option");
  all.value = "";
  // The words of the other mailbox choices (Blocked senders, Muted senders): one action, one name.
  all.textContent = "All accounts";
  const options = names.map((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    option.title = name;
    return option;
  });
  rcEls.account.replaceChildren(all, ...options);
  rcEls.account.value = rcAccount;
}

// What a new look means for the list on screen: "same" (the same rows with the same signatures), "settled" (a row the person just
// clicked changed or left: it draws at once), or "different" (other rows came, went or changed).
function rcCompare(drawn, next, settle) {
  const now = new Map(next.map((r) => [r.id, r.sig]));
  if (drawn.some((r) => settle.has(r.id) && now.get(r.id) !== r.sig)) return "settled";
  return drawn.length === next.length && drawn.every((r, i) => r.sig === next[i]?.sig)
    ? "same"
    : "different";
}

// The row the person just clicked changed: only that row is drawn again, in its place, so mail that came in meanwhile does not push the
// rows down at the moment of a click. False when a clicked row left the look (it cannot be replaced in place): the caller draws all.
function rcPatchSettled(rows, next) {
  const nextById = new Map(next.map((n, i) => [n.id, { n, i }]));
  const changed = rcDrawn.filter((r) => rcSettle.has(r.id) && nextById.get(r.id)?.n.sig !== r.sig);
  if (changed.some((r) => !nextById.has(r.id))) return false;
  const focused = rcEls.list.contains(document.activeElement) ? document.activeElement : null;
  const was =
    focused === null
      ? null
      : {
          row: focused.dataset.row,
          act: focused.dataset.act,
          index: [...rcEls.list.children].indexOf(focused.closest("li")),
        };
  rcDrawn = rcDrawn.map((r, i) => {
    const found = nextById.get(r.id);
    if (found === undefined || found.n.sig === r.sig || !rcSettle.has(r.id)) return r;
    rcEls.list.children[i].replaceWith(rcRow(rows[found.i]));
    return found.n;
  });
  if (was !== null) rcRefocus(was);
  return true;
}

function rcDraw(force = false) {
  if (rcView === null || view !== "recent") return;
  rcFillAccounts();
  const listed =
    rcAccount === "" ? rcView.rows : rcView.rows.filter((row) => row.account === rcAccount);
  const rows = rcNeedle === "" ? listed : listed.filter(rcMatches);
  const problems =
    rcAccount === ""
      ? rcView.problems
      : rcView.problems.filter((problem) => problem.account === rcAccount);
  const next = rows.map((row) => ({ id: rcId(row), sig: rcSignature(row) }));
  const under = !force && rcDrawn !== null && rcPointerOver();
  let verdict = under ? rcCompare(rcDrawn, next, rcSettle) : "draw";
  if (verdict === "settled" && rcPatchSettled(rows, next))
    verdict = rcCompare(rcDrawn, next, new Set());
  const same = verdict === "same";
  if (verdict === "different") {
    rcHeld = true;
    rcEls.held.hidden = false;
    // Said as it is: mail that is not on the screen yet, or a change (a mark, a mailbox that left) that is.
    const drawnIds = new Set(rcDrawn.map((r) => r.id));
    rcEls.held.textContent = next.some((r) => !drawnIds.has(r.id))
      ? "New mail arrived. The list updates when the pointer leaves it."
      : "The list changed. It updates when the pointer leaves it.";
    return;
  }
  rcHeld = false;
  rcEls.held.hidden = true;
  const focused = rcEls.list.contains(document.activeElement) ? document.activeElement : null;
  const was =
    focused === null
      ? null
      : {
          row: focused.dataset.row,
          act: focused.dataset.act,
          index: [...rcEls.list.children].indexOf(focused.closest("li")),
        };
  const onScreen = new Set(rcView.rows.map(rcId));
  for (const id of rcDomainChosen) if (!onScreen.has(id)) rcDomainChosen.delete(id);
  // Rows that are the same under the pointer stay as they are: a button pressed now must still be there when it is released.
  if (!same) {
    rcDrawn = next;
    rcEls.list.replaceChildren(...rows.map(rcRow));
    if (was !== null) rcRefocus(was);
  }
  const of = rcNeedle === "" ? "" : ` of ${String(listed.length)}`;
  els.count.textContent =
    rows.length === 0 ? "" : `${String(rows.length)}${of} mails, newest first`;
  rcEls.empty.hidden = rows.length > 0;
  // Main tells the page when start ends (onChanged), and the page reads again then. Which mailboxes exist comes from the status;
  // before it came, the page does not know, and says both.
  const mailboxes = watch === null ? null : watchedNames().length;
  rcEls.empty.textContent = rcView.starting
    ? "Senderban is still starting. The list fills in when it is ready."
    : listed.length > 0
      ? "No match. The search covers the mail listed here, the newest of each mailbox."
      : problems.length > 0
        ? "No mail could be read right now."
        : rcAccount !== ""
          ? "No mail in this Inbox."
          : mailboxes === 0
            ? "No mailbox yet. Add one in Accounts."
            : mailboxes === null
              ? "No mail in the Inbox, or no mailbox added yet."
              : "No mail in the Inbox.";
  rcEls.problems.hidden = problems.length === 0;
  rcEls.problems.textContent = problems
    .map((p) => `${p.account}: ${RC_PROBLEM[p.status] ?? "could not be read"}.`)
    .join(" ");
}

// One read at a time: a second open while one reads waits for it (main answers both with the same look). A call made meanwhile gets
// the running read, which asks once more before it ends: when it resolves, rcView holds keys from a look after the call. A row click
// waits for that, since main announces a change during each click and the next click needs the keys of the look after it.
let rcLoading = false;
let rcLoadAgain = false;
let rcRun = Promise.resolve();
// An account still reading when main answered: ask again every RC_AGAIN_MS while one is (main waits up to 5 s for it each time and
// ends a read at 15 s, so this stops by itself).
const RC_AGAIN_MS = 2_000;
let rcAgainTimer = null;

function rcAskAgainIfReading() {
  if (rcAgainTimer !== null || !rcView.problems.some((p) => p.status === "reading")) return;
  rcAgainTimer = window.setTimeout(() => {
    rcAgainTimer = null;
    if (view === "recent") void rcLoad(false);
  }, RC_AGAIN_MS);
}

function rcLoad(refresh) {
  if (rcLoading) {
    rcLoadAgain = true;
    return rcRun;
  }
  rcLoading = true;
  rcRun = rcRead(refresh);
  return rcRun;
}

async function rcRead(refresh) {
  // Not `disabled`: that would drop the keyboard focus of the person who just pressed it.
  rcEls.refresh.setAttribute("aria-disabled", "true");
  if (rcView === null) rcStatus("working", "Reading recent mail…");
  try {
    let again = refresh;
    do {
      rcLoadAgain = false;
      const next = await rcApi.recent(again).catch(() => null);
      again = false;
      if (next === null) {
        rcStatus("error", "Could not read recent mail. See the log.");
        // A forced draw belongs to the read that was asked for: it failed, so the next look is held under the pointer like any.
        rcForce = false;
        return;
      }
      rcView = next;
      if (rcEls.status.dataset.tone === "working") rcStatus("", "");
      const force = rcForce;
      rcForce = false;
      rcDraw(force);
      rcAskAgainIfReading();
    } while (rcLoadAgain);
  } finally {
    rcLoading = false;
    rcEls.refresh.removeAttribute("aria-disabled");
  }
}

// Main takes one row click at a time and refuses one sent meanwhile: a click on another row waits here for its turn.
let rcActTurn = Promise.resolve();

async function rcAct(row, act, scope) {
  const id = rcId(row);
  if (rcActing.has(id)) return;
  rcActing.add(id);
  // Marked in place, not redrawn: the focused button stays where it is.
  for (const button of rcEls.list.querySelectorAll("button")) {
    if (button.dataset.row === id) button.setAttribute("aria-disabled", "true");
  }
  const turn = rcActTurn.then(() => rcActNow(id, act, scope));
  rcActTurn = turn.catch(() => undefined);
  await turn;
}

async function rcActNow(id, act, scope) {
  // The click before redrew the list, which gave every row a new key: the row is looked up again in the newest look.
  const row = rcView?.rows.find((r) => rcId(r) === id) ?? null;
  if (row === null) {
    rcActing.delete(id);
    rcStatus("warn", "That mail is no longer in the list.");
    rcDraw(true);
    return;
  }
  const who = scope === "domain" && row.domain !== null ? row.domain : row.from;
  const doing = {
    mute: "Muting",
    unmute: "Unmuting",
    trust: "Trusting",
    untrust: "Removing the trust in",
    unblock: "Unblocking",
  };
  rcStatus("working", `${doing[act] ?? "Blocking"} ${who}…`);
  const reply = await rcApi.recentAct(row.key, act, scope).catch(() => null);
  rcActing.delete(id);
  if (reply === null) rcStatus("error", "Something went wrong. See the log.");
  else rcStatus(reply.tone, reply.text);
  // The marks come from the lists main holds: asking again reads no mailbox inside the page's few minutes. The redraw puts the
  // focus back on the row (rcRefocus). The row's own change draws even under the pointer; other rows wait for the pointer to leave.
  rcSettle.add(id);
  try {
    await rcLoad(false);
  } finally {
    rcSettle.delete(id);
    // A look that left the row as it was (the click changed nothing) is not drawn under the pointer: its buttons come back in place.
    if (!rcActing.has(id)) {
      for (const button of rcEls.list.querySelectorAll("button")) {
        if (button.dataset.row === id) button.removeAttribute("aria-disabled");
      }
    }
  }
}

rcEls.account.addEventListener("change", () => {
  rcAccount = rcEls.account.value;
  rcDraw(true);
});
rcEls.filter.addEventListener("input", () => {
  rcNeedle = rcEls.filter.value.trim().toLowerCase();
  rcDraw(true);
});
rcEls.refresh.addEventListener("click", () => {
  if (rcLoading) return;
  rcStatus("", "");
  rcForce = true;
  void rcLoad(true);
});
rcEls.list.addEventListener("pointerenter", () => {
  rcPointerIn = true;
});
rcEls.list.addEventListener("pointerleave", () => {
  rcPointerIn = false;
  if (rcHeld) rcDraw(true);
});
// A block or a mute from a notification changes the marks.
rcApi.onChanged(() => {
  if (view === "recent") void rcLoad(false);
});
document.addEventListener("senderban-view", (event) => {
  if (event.detail !== "recent") return;
  rcPointerIn = false;
  rcForce = true;
  rcDraw(true);
  void rcLoad(false);
});
// The window may have switched here before this script ran (a notification click answered by a fast `init`).
if (view === "recent") void rcLoad(false);
