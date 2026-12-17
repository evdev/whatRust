// Some WKWebView versions report a zero outer size for a real native window.
// Give WhatsApp's call shell the live viewport size when WebKit does that.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com" ||
      !/^\/call\/popout\/?$/.test(location.pathname) || !window.opener) return;

  for (const [outer, inner] of [["outerWidth", "innerWidth"], ["outerHeight", "innerHeight"]]) {
    const descriptor = Object.getOwnPropertyDescriptor(window, outer);
    if (!descriptor?.configurable || !descriptor.get) continue;
    Object.defineProperty(window, outer, {
      ...descriptor,
      get() {
        const size = descriptor.get.call(this);
        return size === 0 ? this[inner] : size;
      },
    });
  }
})();
