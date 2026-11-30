import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.value = "";
    this.textContent = "";
  }
  append(...children) { this.children.push(...children); }
  add(option) {
    this.children.push(option);
    if (this.children.length === 1) this.value = option.value;
  }
  replaceChildren(...children) { this.children = children; }
  get valueAsNumber() {
    if (this.type === "time") {
      const [hour, minute] = this.value.split(":").map(Number);
      return (hour * 60 + minute) * 60000;
    }
    return Number(this.value);
  }
}

function all(node) {
  return [node, ...node.children.flatMap(all)];
}

for (const lang of ["en", "pt"]) {
  const host = new Element("div");
  const status = new Element("div");
  const calls = [];
  const data = {
    accounts: [{ id: "account", name: "Account", since: 1,
      prefs: { enabled: true, provider: "openai", time_zone: "UTC" },
      schedule: { start_minute: 420, end_minute: 60, interval_minutes: 60 } }],
    providers: {}, budget_cents: 500, usage: [],
  };
  const document = {
    documentElement: { lang },
    getElementById: id => id === "attention-settings" ? host : status,
    createElement: tag => new Element(tag),
  };
  const window = {
    __TAURI__: { core: { invoke: async (name, args) => {
      calls.push({ name, args });
      return name === "attention_settings" ? data : undefined;
    } } },
    addEventListener() {},
    dispatchEvent() {},
  };
  runInNewContext(readFileSync(new URL("./attention-settings.js", import.meta.url), "utf8"),
    { document, window, Intl, Event: class {} });
  await new Promise(resolve => setTimeout(resolve, 0));
  const label = all(host).find(node => node.tag === "span" &&
    node.textContent === (lang === "en" ? "Automatically clear resolved items" : "Limpar automaticamente itens resolvidos"));
  assert.ok(label, "setting is localized");
  const row = all(host).find(node => node.tag === "label" && all(node).includes(label));
  const checkbox = all(row).find(node => node.tag === "input");
  assert.equal(Boolean(checkbox.checked), false, "legacy accounts default to off");
  checkbox.checked = true;
  const outgoingLabel = all(host).find(node => node.tag === "span" &&
    node.textContent === (lang === "en" ? "Create reminders from messages I send" : "Criar lembretes a partir de mensagens que envio"));
  assert.ok(outgoingLabel, "outgoing message setting is localized");
  const outgoingRow = all(host).find(node => node.tag === "label" && all(node).includes(outgoingLabel));
  const outgoing = all(outgoingRow).find(node => node.tag === "input");
  assert.equal(Boolean(outgoing.checked), false, "outgoing reminders require opt-in");
  outgoing.checked = true;
  const form = all(host).find(node => node.tag === "form");
  form.onsubmit({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 0));
  const configure = calls.find(call => call.name === "attention_configure");
  assert.equal(configure.args.account_id, "account");
  assert.equal(configure.args.options.auto_clear_resolved, true);
  assert.equal(configure.args.options.include_outgoing, true);
}
