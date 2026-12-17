/* global VISIBLE_MAX, els, senderValue, view, showView, accountChoices, accountHolds, accountEmpty */
// The Muted senders and Trusted senders pages of the sandboxed manage page: one builder, two lists. Entries came from mail headers
// (untrusted): `senderValue` and `textContent` only. Each row is { value, source? }: source is the mailbox it was chosen in, absent
// before 0.3.
// Scale: per list, QUIET_MAX (2,000) short rows in memory, filtered per keystroke with no IPC, and at most VISIBLE_MAX rows drawn.
const qtApi = window.senderban;

/**
 * `id` is the view's name and the prefix of its elements. `read` and `remove` are the list's IPC calls, `emptyText` what an empty
 * list says, `drawn` runs at every redraw (also while the page is hidden). Returns the list as last read, null before that.
 */
function senderList({ id, read, remove, emptyText, drawn = () => {} }) {
  const $of = (suffix) => document.getElementById(`${id}-${suffix}`);
  const page = {
    filter: $of("filter"),
    filterRow: $of("filter-row"),
    account: $of("account"),
    list: $of("list"),
    empty: $of("empty"),
    cap: $of("cap"),
    status: $of("status"),
    navCount: document.getElementById(`nav-${id}-count`),
  };
  // Null until the first read worked: "nothing here" would be a claim about a list that was not read.
  let entries = null;

  function status(text, tone = "error") {
    page.status.hidden = text === "";
    page.status.dataset.tone = tone;
    page.status.textContent = text;
  }

  function row({ value, source }) {
    const item = document.createElement("li");
    const what = document.createElement("div");
    what.className = "what";
    what.append(senderValue(value));
    if (source !== undefined) {
      const line = document.createElement("div");
      line.className = "meta line";
      const text = document.createElement("span");
      text.className = "source";
      text.textContent = `from ${source}`;
      line.append(text);
      what.append(line);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "small";
    button.textContent = "Remove";
    button.setAttribute("aria-label", `Remove ${value}`);
    button.addEventListener("click", () => {
      button.disabled = true;
      void remove(value)
        .catch(() => "failed")
        .then((reply) => {
          if (reply === "removed") entries = entries.filter((entry) => entry.value !== value);
          status(reply === "removed" ? "" : "Could not save. See the log.");
          draw();
          // The row with the focus is gone.
          (page.filterRow.hidden ? els.title : page.filter).focus();
          void load();
        });
    });
    item.append(what, button);
    return item;
  }

  function draw() {
    if (entries === null) return;
    page.navCount.textContent = String(entries.length);
    drawn();
    // Hidden, only the count shows: a burst of "changed" events does not rebuild rows nobody sees.
    if (view !== id) return;
    const needle = page.filter.value.trim().toLowerCase();
    accountChoices(page.account, entries);
    // Newest first, as on the block list: the file keeps them in the order they were added.
    const matching = entries
      .filter((e) => (needle === "" || e.value.includes(needle)) && accountHolds(page.account, e))
      .reverse();
    const shown = matching.slice(0, VISIBLE_MAX);

    page.list.replaceChildren(...shown.map(row));
    els.count.textContent =
      matching.length === entries.length
        ? ""
        : `${String(matching.length)} of ${String(entries.length)}`;
    page.filterRow.hidden = entries.length === 0;
    page.empty.hidden = matching.length > 0;
    page.empty.textContent =
      entries.length === 0
        ? emptyText
        : (accountEmpty(page.account, entries, needle) ?? "No sender matches this filter.");
    page.cap.hidden = matching.length <= shown.length;
    page.cap.textContent = `Showing the first ${String(VISIBLE_MAX)} of ${String(matching.length)}. Type to narrow the list.`;
  }

  // One read at a time, as for the block list: a burst of "changed" events costs one read in flight plus one more.
  let loading = false;
  let loadAgain = false;

  async function load() {
    if (loading) {
      loadAgain = true;
      return;
    }
    loading = true;
    try {
      do {
        loadAgain = false;
        const answer = await read().catch(() => null);
        if (answer === null) {
          status("Could not read the list. See the log.");
          return;
        }
        entries = answer;
        draw();
      } while (loadAgain);
    } finally {
      loading = false;
    }
  }

  page.filter.addEventListener("input", draw);
  page.account.addEventListener("change", draw);
  qtApi.onChanged(() => {
    void load();
  });
  document.addEventListener("senderban-view", (event) => {
    if (event.detail !== id) return;
    status("");
    draw();
    void load();
  });
  void load();
  return { entries: () => entries, filter: page.filter, account: page.account, status };
}

const qtHint = {
  row: document.getElementById("muted-hint"),
  text: document.getElementById("muted-hint-text"),
  show: document.getElementById("muted-hint-show"),
};

/**
 * On Blocked senders: a filter that finds muted senders says so. A muted sender is not blocked, so it is not on that list, and a
 * person looking for it there found nothing (Ali, 2026-12-01). Same filter as this page: up to QUIET_MAX rows per keystroke.
 */
function qtBlockedHint() {
  const needle = els.filter.value.trim().toLowerCase();
  const entries = muted?.entries() ?? null;
  const found =
    entries === null || needle === "" ? 0 : entries.filter((e) => e.value.includes(needle)).length;
  qtHint.row.hidden = found === 0;
  if (found === 0) return;
  qtHint.text.textContent =
    found === 1
      ? "1 muted sender matches. Muted is not blocked: its mail is left alone, only the notification is off."
      : `${String(found)} muted senders match. Muted is not blocked: their mail is left alone, only the notification is off.`;
}

qtHint.show.addEventListener("click", () => {
  muted.filter.value = els.filter.value.trim();
  muted.account.value = "";
  showView("quiet");
});

// `var`, so the hint below may run while the first list is still being built.
var muted = senderList({
  id: "quiet",
  read: () => qtApi.quiet(),
  remove: (value) => qtApi.quietRemove(value),
  emptyText: "Choose Mute on a notification to add a sender.",
  drawn: () => qtBlockedHint(),
});
const qtTrusted = senderList({
  id: "trusted",
  read: () => qtApi.trusted(),
  remove: (value) => qtApi.trustedRemove(value),
  emptyText: "Type an address above, or choose Trust on a notification or in Recent mail.",
});

const qtAdd = document.getElementById("trusted-add");
qtAdd.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("trusted-add-value");
  const button = qtAdd.querySelector("button");
  // Main checks the value again: this page is untrusted.
  button.disabled = true;
  void qtApi
    .trustedAdd(input.value.trim())
    .catch(() => null)
    .then((reply) => {
      button.disabled = false;
      if (reply === null) {
        qtTrusted.status("Could not add it. Try again, or see the log.");
        return;
      }
      if (reply.tone === "ok") input.value = "";
      qtTrusted.status(reply.text, reply.tone);
    });
});
