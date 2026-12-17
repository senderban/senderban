// The notice window's page (ADR 0021). Sandboxed, no Node: it draws the cards main sends and sends back only a card's key, a fixed
// act and a fixed scope. Mail text is set with textContent only; main checks every message again.
const api = window.notice;
const stack = document.getElementById("stack");
const template = document.getElementById("card-template");

const HEIGHT_MIN = 40;
// NOTICE_HEIGHT in core: four cards of 300 and three gaps of 8.
const HEIGHT_MAX = 1224;
const MARK = { ok: "", warn: "! ", error: "✗ " };

function send(message) {
  void api.send(message).catch(() => undefined);
}

function reportSize() {
  window.requestAnimationFrame(() => {
    const height = Math.ceil(stack.getBoundingClientRect().height);
    if (height >= HEIGHT_MIN) send({ type: "size", height: Math.min(height, HEIGHT_MAX) });
  });
}

function text(root, selector, value) {
  root.querySelector(selector).textContent = value;
}

function drawCard(card) {
  const node = template.content.firstElementChild.cloneNode(true);
  node.dataset.key = card.key;
  node.setAttribute(
    "aria-label",
    `New mail from ${card.name === null ? card.identity : `${card.name}, ${card.identity}`}`,
  );

  node.querySelector(".name").hidden = card.name === null;
  node.querySelector(".sep").hidden = card.name === null;
  text(node, ".name", card.name ?? "");
  text(node, ".identity", card.identity);
  text(node, ".subject", card.subject);
  text(node, ".from", card.from);
  text(node, ".to", card.to);

  const score = node.querySelector(".score");
  const strip = node.querySelector(".strip");
  if (card.spam === null) {
    score.hidden = true;
    strip.hidden = true;
  } else {
    node.dataset.level = card.spam.level;
    text(node, ".score-text", `Spam ${card.spam.score}`);
    text(node, ".level", card.spam.level);
  }

  const note = node.querySelector(".note");
  note.hidden = card.note === null;
  note.textContent = card.note ?? "";

  // One name per card: the two boxes are one choice.
  for (const input of node.querySelectorAll(".scope input")) input.name = `scope-${card.key}`;
  const domain = node.querySelector(".domain-tile input");
  domain.disabled = !card.domainChoice;
  if (card.domainChoice) node.querySelector(".domain-tile").removeAttribute("title");

  for (const button of node.querySelectorAll("[data-act]")) {
    const act = button.dataset.act;
    button.hidden = act !== "mute" && act !== "trust" && !card.acts.includes(act);
    button.disabled = card.phase !== "idle";
  }
  node.dataset.phase = card.phase;

  const outcome = node.querySelector(".outcome");
  const scope = node.querySelector(".scope");
  const buttons = node.querySelector(".buttons");
  if (card.phase === "working") {
    outcome.textContent = "Working…";
  } else if (card.phase === "done" && card.result !== null) {
    scope.hidden = true;
    buttons.hidden = true;
    outcome.dataset.tone = card.result.tone;
    outcome.textContent = `${MARK[card.result.tone] ?? ""}${card.result.text}`;
  } else {
    outcome.hidden = true;
    scope.hidden = card.trusted;
    buttons.hidden = card.trusted;
  }
  return node;
}

// The "You wrote to someone you blocked" card: main's text only, one button per choice main offered (textContent, no markup).
function drawSent(card) {
  const node = document.getElementById("sent-template").content.firstElementChild.cloneNode(true);
  node.dataset.key = card.key;
  node.dataset.kind = "sent";
  node.setAttribute("aria-label", card.title);
  text(node, ".headline", card.title);
  text(node, ".question", card.question);
  // The consent card names no one: no "To" row.
  node.querySelector(".facts").hidden = card.address === null;
  text(node, ".address", card.address ?? "");

  const note = node.querySelector(".note");
  note.hidden = card.note === null;
  note.textContent = card.note ?? "";

  const buttons = node.querySelector(".buttons");
  card.choices.forEach((choice, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = index === 0 ? "btn primary" : "btn";
    button.dataset.choice = choice.id;
    button.textContent = choice.label;
    button.disabled = card.phase !== "idle";
    buttons.append(button);
  });
  node.dataset.phase = card.phase;

  const outcome = node.querySelector(".outcome");
  if (card.phase === "working") {
    outcome.textContent = "Working…";
  } else if (card.phase === "done" && card.result !== null) {
    buttons.hidden = true;
    outcome.dataset.tone = card.result.tone;
    outcome.textContent = `${MARK[card.result.tone] ?? ""}${card.result.text}`;
  } else {
    outcome.hidden = true;
  }
  return node;
}

// A redraw keeps the choice a person made on a card that is still there.
function chosenScopes() {
  const chosen = new Map();
  for (const card of stack.children) {
    const input = card.querySelector(".scope input:checked");
    if (input !== null) chosen.set(card.dataset.key, input.value);
  }
  return chosen;
}

api.onView((view) => {
  const chosen = chosenScopes();
  const nodes = view.cards.map((card) => {
    if (card.kind === "sent") return drawSent(card);
    const node = drawCard(card);
    const value = chosen.get(card.key);
    if (value !== undefined) {
      const input = node.querySelector(
        `.scope input[value="${value === "domain" ? "domain" : "address"}"]`,
      );
      if (input !== null && !input.disabled) input.checked = true;
    }
    return node;
  });
  stack.replaceChildren(...nodes);
  reportSize();
});

stack.addEventListener("click", (event) => {
  const card = event.target.closest(".card");
  if (card === null) return;
  const key = card.dataset.key;
  if (event.target.closest("[data-close]") !== null) {
    send({ type: "close", card: key });
    return;
  }
  const choice = event.target.closest("[data-choice]");
  if (choice !== null) {
    if (!choice.disabled) send({ type: "sent", card: key, choice: choice.dataset.choice });
    return;
  }
  // The sent-mail question has no body to open: nothing Recent mail shows belongs to it.
  if (card.dataset.kind === "sent") return;
  const button = event.target.closest("[data-act]");
  if (button !== null) {
    if (button.disabled) return;
    const input = card.querySelector(".scope input:checked");
    const scope = input !== null && input.value === "domain" ? "domain" : "address";
    send({ type: "act", card: key, act: button.dataset.act, scope });
    return;
  }
  // The card's body, not a control: open Recent mail, as a toast's body does.
  if (event.target.closest("button, label, input, fieldset") === null) {
    send({ type: "open", card: key });
  }
});

document.documentElement.addEventListener("mouseenter", () => {
  send({ type: "hover", on: true });
});
document.documentElement.addEventListener("mouseleave", () => {
  send({ type: "hover", on: false });
});

send({ type: "ready" });
