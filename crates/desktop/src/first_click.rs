//! Make the window under the pointer key before AppKit dispatches a mouse press.
//!
//! macOS spends the first press into a background window on activating the app,
//! and AppKit will not deliver that press to a window it is still keying. The
//! Tauri window's `acceptFirstMouse` setting lets the webview accept the press,
//! but it does not settle that activation timing. This local monitor runs before
//! the view receives the event, so the control under the pointer answers the
//! first click rather than requiring a second one.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::runtime::NSObjectProtocol;
use objc2::{sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSWindow};

pub fn install() {
    let handler = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit keeps the event alive for the monitor call, and the
        // pointer is handed straight back after the window has been keyed.
        let press = unsafe { event.as_ref() };
        if let Some(mtm) = MainThreadMarker::new() {
            if let Some(window) = press.window(mtm) {
                let app = NSApplication::sharedApplication(mtm);
                if !app.isActive() {
                    take_key(&window, &app);
                } else if !window.isKeyWindow() {
                    window.makeKeyAndOrderFront(None);
                }
            }
        }
        event.as_ptr()
    });
    // SAFETY: the monitor filters the two press types that can activate a
    // window, and `handler` stays alive for the lifetime of the process.
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown,
            &handler,
        )
    };
    // AppKit holds the block through the monitor, and owns the monitor until it
    // is removed. Dropping either value here would undo this installation.
    std::mem::forget(handler);
    std::mem::forget(monitor);
}

fn take_key(window: &NSWindow, app: &NSApplication) {
    // The press is already in flight. Activate synchronously with the deprecated
    // call, then use the newer API where the running AppKit provides it.
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
    if app.respondsToSelector(sel!(activate)) {
        app.activate();
    }
    window.makeKeyAndOrderFront(None);
}
