// Load the picker only when it is needed; every notification has its own webview.
const panel = document.getElementById("emoji-panel");
const text = document.getElementById("text");
const card = document.querySelector(".card");
const actions = document.querySelector(".actions");
const buttons = {
  reply: document.getElementById("emoji"),
  reaction: document.getElementById("react"),
};
let picker;
let loading;
let mode = "reply";
let reactionTarget = "";

function positionPicker() {
  // The action row can wrap at small widths or with translated labels.
  const bottom = card.getBoundingClientRect().bottom - actions.getBoundingClientRect().top + 4;
  panel.style.bottom = `${Math.max(50, bottom)}px`;
}

if (window.ResizeObserver) {
  const observer = new ResizeObserver(positionPicker);
  observer.observe(card);
  observer.observe(actions);
}
window.addEventListener("resize", positionPicker);
card.addEventListener("scroll", positionPicker);

function closePicker() {
  panel.hidden = true;
  for (const button of Object.values(buttons)) button.setAttribute("aria-expanded", "false");
}

async function makePicker() {
  if (picker) return picker;
  if (!loading) {
    loading = (async () => {
      const [{ default: Picker }, pt] = await Promise.all([
        import("./vendor/emoji-picker/picker.js"),
        import("./vendor/emoji-picker/i18n/pt_BR.js"),
      ]);
      const portuguese = document.documentElement.lang === "pt-BR";
      const element = new Picker({
        locale: portuguese ? "pt" : "en",
        dataSource: new URL(portuguese ? "./vendor/emoji-picker/data/pt-1.9.0.json" : "./vendor/emoji-picker/data/en-1.9.0.json", import.meta.url).href,
        ...(portuguese ? { i18n: pt.default } : {}),
      });
      element.addEventListener("emoji-click-sync", async (event) => {
        // The component resolves selection asynchronously. Capture the action
        // and target now, before another click can switch the picker mode.
        const action = mode;
        const target = reactionTarget;
        closePicker();
        let emoji;
        try { emoji = (await event.detail).unicode; }
        catch (error) {
          document.getElementById("error").textContent = window.t
            ? window.t("Could not open the emoji picker.") : "Could not open the emoji picker.";
          return;
        }
        if (!emoji) return;
        if (action === "reaction") {
          window.__whatrustMentionReact(emoji, target);
          return;
        }
        const start = text.selectionStart;
        const end = text.selectionEnd;
        if (text.value.length - (end - start) + emoji.length > text.maxLength) {
          text.focus();
          return;
        }
        text.setRangeText(emoji, start, end, "end");
        text.dispatchEvent(new Event("input", { bubbles: true }));
        text.focus();
      });
      panel.appendChild(element);
      picker = element;
      return element;
    })().catch((error) => { loading = null; throw error; });
  }
  return loading;
}

for (const [action, button] of Object.entries(buttons)) {
  // Keep the caret in the reply field when the mouse opens the picker.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", async () => {
    if (!panel.hidden && mode === action) {
      closePicker();
      return;
    }
    mode = action;
    if (action === "reaction") reactionTarget = window.__whatrustMentionTarget();
    positionPicker();
    panel.hidden = false;
    for (const [name, item] of Object.entries(buttons)) item.setAttribute("aria-expanded", String(name === action));
    try {
      const element = await makePicker();
      if (!panel.hidden && mode === action) {
        await element.refreshFavorites();
        if (!panel.hidden && mode === action) element.shadowRoot.querySelector("input.search")?.focus();
      }
    } catch (error) {
      closePicker();
      document.getElementById("error").textContent = window.t
        ? window.t("Could not open the emoji picker.") : "Could not open the emoji picker.";
    }
  });
}

document.addEventListener("pointerdown", (event) => {
  if (panel.hidden) return;
  const path = event.composedPath();
  if (!path.includes(panel) && !Object.values(buttons).some((button) => path.includes(button))) closePicker();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || panel.hidden) return;
  closePicker();
  buttons[mode].focus();
  event.preventDefault();
});
