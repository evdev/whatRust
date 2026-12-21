//! Show the macOS camera and microphone prompts when WhatsApp asks for them.
//!
//! The bundled app is signed with the Hardened Runtime. Camera and microphone
//! access also need the entitlements in `Entitlements.plist`; without them
//! macOS never shows a prompt. Wry's UI delegate then answers
//! `WKPermissionDecisionGrant` immediately, which does not contact the
//! system. A second account runs in its own WebContent process, so that
//! process never gets a dialog or a capture session. Asking `AVCaptureDevice`
//! here is what shows the dialog and lets that process capture afterwards.

use std::ffi::{c_char, c_void, CStr};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use block2::RcBlock;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{msg_send, sel};
use objc2_foundation::NSString;

const GRANT: isize = 1;
const DENY: isize = 2;

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeAudio: *const NSString;
    static AVMediaTypeVideo: *const NSString;
}

#[link(name = "System", kind = "dylib")]
extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_async_f(
        queue: *mut c_void,
        context: *mut c_void,
        work: unsafe extern "C" fn(*mut c_void),
    );
}

/// Replace Wry's immediate grant with a real system prompt. Idempotent.
/// Does nothing until the webview class exists.
pub fn install() {
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.load(Ordering::Acquire) {
        return;
    }
    let Some(class) = AnyClass::get(c"WryWebViewUIDelegate") else {
        return;
    };
    let selector =
        sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:);
    let method = unsafe { objc2::ffi::class_getInstanceMethod(class, selector) };
    if method.is_null() {
        crate::dlog::log("capture: webview has no media-capture method");
        return;
    }
    let encoding = unsafe { objc2::ffi::method_getTypeEncoding(method) };
    if !capture_method_encoding(encoding) {
        let found = unsafe { CStr::from_ptr(encoding) }.to_string_lossy();
        crate::dlog::log(&format!("capture: unexpected method encoding {found}"));
        return;
    }
    let imp: Imp = unsafe { std::mem::transmute(decide_media_capture as *const ()) };
    unsafe { objc2::ffi::method_setImplementation(method, imp) };
    DONE.store(true, Ordering::Release);
    crate::dlog::log("capture: camera and microphone requests ask the system");
}

/// objc2 stores `v@:@@@q@?`. The runtime may add stack offsets
/// (`v48@0:8@16@24@32q40@?48`). Digits are only those offsets.
fn capture_method_encoding(encoding: *const c_char) -> bool {
    if encoding.is_null() {
        return false;
    }
    let bytes = unsafe { CStr::from_ptr(encoding) }.to_bytes();
    let mut bare = Vec::with_capacity(bytes.len());
    for byte in bytes {
        if !byte.is_ascii_digit() {
            bare.push(*byte);
        }
    }
    bare == b"v@:@@@q@?"
}

/// WhatsApp Web, and this app's own pages (the reply voice note).
pub(crate) fn capture_allowed(protocol: &str, host: &str) -> bool {
    let protocol = protocol.trim();
    let host = host.trim().trim_end_matches('.');
    if protocol.eq_ignore_ascii_case("https") && host.eq_ignore_ascii_case("web.whatsapp.com") {
        return true;
    }
    if host.eq_ignore_ascii_case("tauri.localhost")
        && (protocol.eq_ignore_ascii_case("http") || protocol.eq_ignore_ascii_case("https"))
    {
        return true;
    }
    protocol.eq_ignore_ascii_case("tauri") && host.eq_ignore_ascii_case("localhost")
}

/// `(microphone, camera)` for a `WKMediaCaptureType` raw value.
pub(crate) fn devices_for_kind(kind: isize) -> Option<(bool, bool)> {
    match kind {
        0 => Some((false, true)),
        1 => Some((true, false)),
        2 => Some((true, true)),
        _ => None,
    }
}

struct Shared {
    left: AtomicU8,
    ok: AtomicBool,
}

struct Gate {
    shared: Shared,
    decision: RcBlock<dyn Fn(isize)>,
}

unsafe extern "C-unwind" fn decide_media_capture(
    _this: *mut AnyObject,
    _cmd: Sel,
    _webview: *mut AnyObject,
    origin: *mut AnyObject,
    _frame: *mut AnyObject,
    kind: isize,
    decision: *mut block2::Block<dyn Fn(isize)>,
) {
    let Some(decision) = (unsafe { RcBlock::copy(decision) }) else {
        crate::dlog::log("capture: media decision block was missing");
        return;
    };
    // `protocol` is a Rust keyword, so the selector is registered by name.
    let protocol = origin_string(origin, Sel::register(c"protocol"));
    let host = origin_string(origin, sel!(host));
    if !capture_allowed(&protocol, &host) {
        crate::dlog::log(&format!("capture: denied {protocol}://{host}"));
        finish(decision, false);
        return;
    }
    let Some((microphone, camera)) = devices_for_kind(kind) else {
        crate::dlog::log(&format!("capture: unknown media kind {kind}"));
        finish(decision, false);
        return;
    };
    if AnyClass::get(c"AVCaptureDevice").is_none() {
        crate::dlog::log("capture: AVCaptureDevice is unavailable");
        finish(decision, false);
        return;
    }
    let mut count = 0u8;
    if microphone {
        count += 1;
    }
    if camera {
        count += 1;
    }
    let gate = Box::into_raw(Box::new(Gate {
        shared: Shared {
            left: AtomicU8::new(count),
            ok: AtomicBool::new(true),
        },
        decision,
    }));
    let mut asked = 0u8;
    if microphone {
        asked += u8::from(request_access(gate, true));
    }
    if camera {
        asked += u8::from(request_access(gate, false));
    }
    if asked != count {
        // A request that was not registered must not leave the decision waiting.
        let missing = count - asked;
        settle(gate, false, missing);
    }
}

fn request_access(gate: *mut Gate, microphone: bool) -> bool {
    let Some(class) = AnyClass::get(c"AVCaptureDevice") else {
        return false;
    };
    let media = unsafe {
        if microphone {
            AVMediaTypeAudio
        } else {
            AVMediaTypeVideo
        }
    };
    if media.is_null() {
        return false;
    }
    let block = RcBlock::new(move |granted: Bool| {
        settle(gate, granted.as_bool(), 1);
    });
    let handler: &block2::Block<dyn Fn(Bool)> = &block;
    unsafe {
        let _: () = msg_send![
            class,
            requestAccessForMediaType: media,
            completionHandler: handler
        ];
    }
    true
}

/// Record one answer. The last answer delivers the webview decision on the main queue.
fn settle(gate: *mut Gate, granted: bool, steps: u8) {
    if gate.is_null() || steps == 0 {
        return;
    }
    let shared = unsafe { &(*gate).shared };
    if !granted {
        shared.ok.store(false, Ordering::Release);
    }
    let previous = shared.left.fetch_sub(steps, Ordering::AcqRel);
    // Only the call that lands on zero answers WebKit. An extra callback must
    // not deliver a second decision.
    if previous < steps {
        return;
    }
    if previous == steps {
        unsafe {
            let queue = std::ptr::addr_of!(_dispatch_main_q).cast_mut().cast();
            dispatch_async_f(queue, gate.cast(), deliver);
        }
    }
}

unsafe extern "C" fn deliver(ctx: *mut c_void) {
    let gate = unsafe { Box::from_raw(ctx.cast::<Gate>()) };
    let granted = gate.shared.ok.load(Ordering::Acquire);
    let label = if granted { "granted" } else { "denied" };
    crate::dlog::log(&format!("capture: system {label}"));
    gate.decision.call((if granted { GRANT } else { DENY },));
}

fn finish(decision: RcBlock<dyn Fn(isize)>, granted: bool) {
    let gate = Box::into_raw(Box::new(Gate {
        shared: Shared {
            left: AtomicU8::new(1),
            ok: AtomicBool::new(granted),
        },
        decision,
    }));
    settle(gate, granted, 1);
}

fn origin_string(origin: *mut AnyObject, selector: Sel) -> String {
    if origin.is_null() {
        return String::new();
    }
    let value: *mut NSString = unsafe { msg_send![origin, performSelector: selector] };
    if value.is_null() {
        return String::new();
    }
    unsafe { &*value }.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whatsapp_and_app_pages_may_capture() {
        assert!(capture_allowed("https", "web.whatsapp.com"));
        assert!(capture_allowed("HTTPS", "Web.WhatsApp.com."));
        assert!(capture_allowed("http", "tauri.localhost"));
        assert!(capture_allowed("https", "tauri.localhost"));
        assert!(capture_allowed("tauri", "localhost"));
        assert!(!capture_allowed("http", "web.whatsapp.com"));
        assert!(!capture_allowed("https", "web.whatsapp.com.evil.test"));
        assert!(!capture_allowed("https", "example.com"));
        assert!(!capture_allowed("file", "localhost"));
        assert!(!capture_allowed("", ""));
    }

    #[test]
    fn method_encoding_matches_with_or_without_stack_offsets() {
        assert!(capture_method_encoding(c"v@:@@@q@?".as_ptr()));
        assert!(capture_method_encoding(c"v48@0:8@16@24@32q40@?48".as_ptr()));
        assert!(!capture_method_encoding(c"v@:@@@".as_ptr()));
        assert!(!capture_method_encoding(std::ptr::null()));
    }

    #[test]
    fn capture_kinds_map_to_microphone_and_camera() {
        assert_eq!(devices_for_kind(0), Some((false, true)));
        assert_eq!(devices_for_kind(1), Some((true, false)));
        assert_eq!(devices_for_kind(2), Some((true, true)));
        assert_eq!(devices_for_kind(3), None);
        assert_eq!(devices_for_kind(-1), None);
    }
}
