import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("account shortcuts do not initialize in the call pop-out", () => {
  for (const pathname of ["/call/popout", "/call/popout/"]) {
    for (const script of ["todo.js", "attention.js"]) {
      const location = { origin: "https://web.whatsapp.com", pathname };
      const window = { location };
      runInNewContext(readFileSync(new URL(script, import.meta.url), "utf8"), { window, location });
      assert.deepEqual(Object.keys(window), ["location"], `${script} initialized at ${pathname}`);
    }
  }
});

const macOsFix = readFileSync(new URL("macos-call-popout.js", import.meta.url), "utf8");

function testWindow({ pathname = "/call/popout", opener = {}, origin = "https://web.whatsapp.com" } = {}) {
  const window = {
    opener,
    innerWidth: 640,
    innerHeight: 512,
    nativeWidth: 0,
    nativeHeight: 0,
    get outerWidth() { return this.nativeWidth; },
    get outerHeight() { return this.nativeHeight; },
  };
  runInNewContext(macOsFix, { window, location: { origin, pathname } });
  return window;
}

test("a macOS call window with zero outer dimensions reports its live viewport", () => {
  const popup = testWindow({ pathname: "/call/popout/" });
  assert.deepEqual([popup.outerWidth, popup.outerHeight], [640, 512]);
  popup.innerWidth = 1053;
  popup.innerHeight = 732;
  assert.deepEqual([popup.outerWidth, popup.outerHeight], [1053, 732]);

  popup.nativeWidth = 1060;
  popup.nativeHeight = 760;
  assert.deepEqual([popup.outerWidth, popup.outerHeight], [1060, 760]);
});

test("the fix is limited to the WhatsApp call window with an opener", () => {
  for (const options of [{ pathname: "/" }, { opener: null }, { origin: "https://example.com" }]) {
    const window = testWindow(options);
    assert.deepEqual([window.outerWidth, window.outerHeight], [0, 0]);
  }
});
