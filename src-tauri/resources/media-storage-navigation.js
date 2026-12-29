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

  function identity(allowLocked = false, phoneOnly = false) {
    const wpp = root.WPP;
    try {
      if ((!allowLocked && root.__whatrustLocked) || !wpp?.isReady || wpp.conn.isAuthenticated() !== true ||
          wpp.conn.getStreamData?.()?.mode === "QR") return "";
      const socket = wpp.whatsapp?.Socket?.state;
      const states = wpp.whatsapp?.enums?.SOCKET_STATE;
      if (["UNPAIRED", "UNPAIRED_IDLE"].some(state => socket === state ||
          (states?.[state] !== undefined && socket === states[state]))) return "";
      for (const method of ["getMyUserWid", "getMyUserId", "getMyUserLid"]) {
        try {
          const id = chatKey(wpp.conn[method]?.());
          if (id.endsWith("@c.us") || (!phoneOnly && id.endsWith("@lid"))) return id;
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
    const connection = root.WPP, model = connection?.conn, chatApi = connection?.chat;
    if (!account || typeof messageId !== "string" || messageId.length > 512) return false;
    const target = /^(?:false|true)_([^_]+)_[^\s]+$/.exec(messageId);
    const chat = chatKey(target?.[1]);
    if (!chat || (expectedChat && chatKey(expectedChat) !== chat)) return false;

    let timer;
    try {
      const open = chatApi?.openChatAt;
      if (typeof open !== "function") return false;
      const result = await Promise.race([
        open.call(chatApi, chat, messageId),
        new Promise(resolve => { timer = root.setTimeout(() => resolve(false), 8000); }),
      ]);
      return result !== false && root.WPP === connection && connection?.conn === model &&
        connection?.chat === chatApi && identity() === account;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) root.clearTimeout(timer);
    }
  }

  root.__wrMediaAccountIdentity = () => identity(false, true);
  /* The account of the news reader. Its stories and read marks are WhatRust's
   * own, so it must also work while WA-JS is missing or the connection is
   * down. WhatsApp keeps the linked phone in local storage and removes it on
   * logout. It only counts beside a chat list, never on the login page. */
  root.__wrNewsAccountIdentity = () => {
    const live = identity(false, true);
    if (live || root.__whatrustLocked) return live;
    try {
      const doc = root.document, wpp = root.WPP;
      if (!doc.getElementById("side") || doc.querySelector("[data-testid='qrcode'], [data-testid='link-device-qrcode'], [data-testid='qr-code']")) return "";
      if (wpp?.isReady && (wpp.conn?.getStreamData?.()?.mode === "QR" || /^UNPAIRED/.test(String(wpp.whatsapp?.Socket?.state)))) return "";
      const id = chatKey(JSON.parse(root.localStorage.getItem("last-wid-md")));
      return id.endsWith("@c.us") ? id : "";
    } catch { return ""; }
  };
  // Stand-in is a background feature and may continue while the window is
  // locked, but it must still stop if WhatsApp signs out or changes account.
  root.__wrStandinAccountIdentity = () => identity(true, true);
  // Migrate a legacy LID only after WhatsApp confirms it maps to this phone.
  let verifiedLegacy = null, legacyRetry = null, legacyRetryDelay = 30000;
  function legacyCandidate() {
    const wpp = root.WPP, model = wpp?.conn, phone = identity(true, true);
    if (!phone) return null;
    try {
      const lid = chatKey(model?.getMyUserLid?.());
      return lid.endsWith("@lid") && root.WPP === wpp && wpp.conn === model && identity(true, true) === phone
        ? { wpp, model, phone, lid } : null;
    } catch { return null; }
  }
  function sameLegacy(a, b) {
    return !!a && !!b && a.wpp === b.wpp && a.model === b.model && a.phone === b.phone && a.lid === b.lid;
  }
  root.__wrLegacyAccountIdentity = () => sameLegacy(verifiedLegacy, legacyCandidate()) ? verifiedLegacy.lid : "";
  function retryLegacy() {
    const current = legacyCandidate();
    if (legacyRetry !== null || !current || sameLegacy(verifiedLegacy, current)) return;
    legacyRetry = root.setTimeout(() => {
      legacyRetry = null;
      root.__wrVerifyLegacyAccountIdentity().catch(() => {});
    }, legacyRetryDelay);
    legacyRetry?.unref?.();
    legacyRetryDelay = Math.min(300000, legacyRetryDelay * 2);
  }
  root.__wrVerifyLegacyAccountIdentity = async () => {
    const candidate = legacyCandidate();
    if (!candidate) return "";
    if (sameLegacy(candidate, verifiedLegacy)) return candidate.lid;
    const lookup = candidate.wpp.contact?.getPnLidEntry;
    if (typeof lookup !== "function") { retryLegacy(); return ""; }
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => lookup.call(candidate.wpp.contact, candidate.phone)),
        new Promise(resolve => { timer = root.setTimeout(() => resolve(null), 1500); }),
      ]);
      if (sameLegacy(candidate, legacyCandidate()) && chatKey(result?.phoneNumber) === candidate.phone && chatKey(result?.lid) === candidate.lid) {
        const newlyVerified = !sameLegacy(verifiedLegacy, candidate);
        verifiedLegacy = candidate;
        if (legacyRetry !== null) root.clearTimeout(legacyRetry);
        legacyRetry = null;
        legacyRetryDelay = 30000;
        if (newlyVerified && typeof root.dispatchEvent === "function" && typeof root.Event === "function") {
          root.dispatchEvent(new root.Event("whatrust-legacy-identity-verified"));
        }
        return candidate.lid;
      }
    } catch {}
    finally { if (timer !== undefined) root.clearTimeout(timer); }
    retryLegacy();
    return "";
  };
  root.__wrVoiceInvoke = (command, args) => {
    const current = () => typeof root.__wrScheduleIdentity === "function" ? root.__wrScheduleIdentity() || "" : identity(false);
    const account = current(), connection = root.WPP, model = connection?.conn;
    if (!account || !account.endsWith("@c.us") || root.__whatrustLocked || !root.__TAURI__?.core?.invoke) {
      return Promise.reject(new Error("identity_unavailable"));
    }
    return Promise.resolve().then(() => {
      if (root.__whatrustLocked || root.WPP !== connection || root.WPP?.conn !== model || current() !== account) throw new Error("identity_changed");
      return root.__TAURI__.core.invoke(command, args === undefined ? {} : args,
        { headers: { "x-whatrust-identity": account } });
    }).then(result => {
      if (root.__whatrustLocked || root.WPP !== connection || root.WPP?.conn !== model || current() !== account) {
        throw new Error("identity_changed");
      }
      return result;
    });
  };
  root.__wrMediaChatName = chatName;
  root.__whatrustOpenMediaMessage = openMessage;
})(globalThis);
