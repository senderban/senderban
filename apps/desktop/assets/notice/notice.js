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
    button.hidden = act !== "mute" && !card.acts.includes(act);
    button.disabled = card.phase !== "idle";
  }
  node.dataset.phase = card.phase;
  // The key is a UUID (main's schema), so the id is unique on the page and safe as an attribute.
  const blockNote = node.querySelector(".block-note");
  blockNote.id = `block-note-${card.key}`;
  node.querySelector('[data-act="reject"]').setAttribute("aria-describedby", blockNote.id);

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
  }
  syncBlock(node);
  return node;
}

// A whole domain is never refused at the server: while it is chosen, "Block" stays in its place greyed out, with a short note.
function syncBlock(node) {
  const block = node.querySelector('[data-act="reject"]');
  const idle = node.dataset.phase === "idle";
  const domainChosen = node.querySelector(".domain-tile input:checked") !== null;
  block.disabled = !idle || domainChosen;
  node.querySelector(".block-note").hidden = block.hidden || !idle || !domainChosen;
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
    const node = drawCard(card);
    const value = chosen.get(card.key);
    if (value !== undefined) {
      const input = node.querySelector(
        `.scope input[value="${value === "domain" ? "domain" : "address"}"]`,
      );
      if (input !== null && !input.disabled) input.checked = true;
      syncBlock(node);
    }
    return node;
  });
  stack.replaceChildren(...nodes);
  reportSize();
});

// The note under the buttons comes and goes with the choice: the window is sized again.
stack.addEventListener("change", (event) => {
  const card = event.target.closest(".card");
  if (card === null) return;
  syncBlock(card);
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
