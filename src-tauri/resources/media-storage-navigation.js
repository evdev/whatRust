(function (root) {
  "use strict";
  if (root.location?.origin !== "https://web.whatsapp.com") return;

  function wid(value) {
    return typeof value === "string" ? value : value?._serialized || "";
  }

  function chatKey(value) {
    const match = /^([\d-]{1,60})(?::\d{1,8})?@(c\.us|s\.whatsapp\.net|lid|g\.us|newsletter)$/.exec(wid(value));
    return match ? `${match[1]}@${match[2] === "s.whatsapp.net" ? "c.us" : match[2]}` : "";
  }

  function identity() {
    const wpp = root.WPP;
    try {
      if (root.__whatrustLocked || !wpp?.isReady || wpp.conn.isAuthenticated() !== true ||
          wpp.conn.getStreamData?.()?.mode === "QR") return "";
      const socket = wpp.whatsapp?.Socket?.state;
      const states = wpp.whatsapp?.enums?.SOCKET_STATE;
      if (["UNPAIRED", "UNPAIRED_IDLE"].some(state => socket === state ||
          (states?.[state] !== undefined && socket === states[state]))) return "";
      for (const method of ["getMyUserWid", "getMyUserId", "getMyUserLid"]) {
        try {
          const id = chatKey(wpp.conn[method]?.());
          if (id.endsWith("@c.us") || id.endsWith("@lid")) return id;
        } catch {}
      }
    } catch {}
    return "";
  }

  function chatName(value) {
    const id = chatKey(value);
    if (!id) return "";
    try {
      const model = root.WPP?.chat?.get?.(id);
      for (const name of [model?.formattedTitle, model?.name, model?.contact?.name]) {
        if (typeof name === "string" && name.trim() && !chatKey(name)) return name.trim().slice(0, 150);
      }
    } catch {}
    return "";
  }

  async function openMessage(messageId, expectedChat) {
    const account = identity();
    if (!account || typeof messageId !== "string" || messageId.length > 512) return false;
    const target = /^(?:false|true)_([^_]+)_[^\s]+$/.exec(messageId);
    const chat = chatKey(target?.[1]);
    if (!chat || (expectedChat && chatKey(expectedChat) !== chat)) return false;

    let timer;
    try {
      const open = root.WPP?.chat?.openChatAt;
      if (typeof open !== "function") return false;
      const result = await Promise.race([
        open.call(root.WPP.chat, chat, messageId),
        new Promise(resolve => { timer = root.setTimeout(() => resolve(false), 8000); }),
      ]);
      return result !== false && identity() === account;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) root.clearTimeout(timer);
    }
  }

  root.__wrMediaAccountIdentity = identity;
  root.__wrMediaChatName = chatName;
  root.__whatrustOpenMediaMessage = openMessage;
})(globalThis);
