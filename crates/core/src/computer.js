ObjC.import("AppKit");
ObjC.import("CoreGraphics");

function requireAccess(app, screenshot) {
    const version = $.NSProcessInfo.processInfo.operatingSystemVersion;
    const major = Number(version.majorVersion);
    if (!screenshot && (major > 27 || (major === 27 && Number(version.minorVersion) >= 3))) {
        ObjC.import("ApplicationServices");
        const bundle = ObjC.unwrap(app.bundleIdentifier);
        if (!bundle) throw Error("Cannot request control of an app without a bundle identifier");
        // Global PostEvent preflight rejects per-app grants. JXA lacks the
        // new kAXTrustedCheckOptionTargetBundleIdentifier constant.
        if (!$.AXIsProcessTrustedWithOptions($({
            AXTrustedCheckOptionTargetBundleIdentifier: bundle,
            AXTrustedCheckOptionPrompt: true
        }))) {
            throw Error("Input not sent. Approve Oxide control of " + bundle +
                " in the macOS prompt or System Settings > Privacy & Security > System & App Protection Override > Oxide, then retry");
        }
        if (typeof $.CGPreflightPostEventAccess !== "function") {
            ObjC.bindFunction("CGPreflightPostEventAccess", ["bool", []]);
        }
        return !$.CGPreflightPostEventAccess();
    }
    // These CoreGraphics functions are missing from the system JXA metadata.
    const access = screenshot ? "ScreenCaptureAccess" : "PostEventAccess";
    for (const prefix of ["CGPreflight", "CGRequest"]) {
        if (typeof $[prefix + access] !== "function") ObjC.bindFunction(prefix + access, ["bool", []]);
    }
    if (!$["CGPreflight" + access]() && !$["CGRequest" + access]()) {
        const pane = screenshot ? "Screen & System Audio Recording" :
            major === 27 ? "Device Control and Data Access" : "Accessibility";
        throw Error("Allow Oxide in System Settings > Privacy & Security > " + pane + " and retry");
    }
}

function targetWindow(a) {
    // Window Server orders windows front to back, including obscured windows.
    const list = $.CGWindowListCopyWindowInfo(17, 0); // on-screen, excluding desktop elements
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject(list));
    // TextEdit and other apps put tiny floating controls ahead of their document.
    const item = windows.find(w => Number(w.kCGWindowOwnerPID) === a.pid &&
        Number(w.kCGWindowLayer) === 0 && Number(w.kCGWindowAlpha) > 0 &&
        w.kCGWindowBounds.Width >= 100 && w.kCGWindowBounds.Height >= 60);
    if (!item) throw Error("No visible window. Open or restore the target window and retry");
    const window = Number(item.kCGWindowNumber);
    if (a.window !== undefined && a.window !== window) throw Error("Target window changed. Take a new screenshot");
    const bounds = item.kCGWindowBounds;
    return {window, width: Math.round(bounds.Width), height: Math.round(bounds.Height),
        x: Number(bounds.X), y: Number(bounds.Y)};
}

function windowPoint(a, frame) {
    if (!a.window || ![a.x, a.y].every(Number.isInteger) || a.x < 0 || a.y < 0 ||
        a.x >= frame.width || a.y >= frame.height) throw Error("Supply window, x and y from a fresh window screenshot");
    return {x: frame.x + a.x, y: frame.y + a.y};
}

function attribute(element, name) {
    const value = Ref();
    if (Number($.AXUIElementCopyAttributeValue(element, $(name), value)) !== 0) return null;
    return ObjC.castRefToObject(value[0]);
}

function menuShortcut(target, key) {
    const parts = key.toLowerCase().split("+");
    const letter = parts.pop();
    if (!parts.includes("cmd") || letter.length !== 1) throw Error("Use an app menu shortcut or a visible control");
    const modifiers = (parts.includes("shift") ? 1 : 0) | (parts.includes("alt") ? 2 : 0) |
        (parts.includes("ctrl") ? 4 : 0);
    function children(element) {
        const items = element && attribute(element, "AXChildren");
        return items ? ObjC.unwrap(items) : [];
    }
    // Skip the system Apple menu. Only match an exact app shortcut.
    for (const heading of children(attribute(target, "AXMenuBar")).slice(1)) {
        for (const item of children(children(heading)[0])) {
            const command = attribute(item, "AXMenuItemCmdChar");
            if (!command || String(ObjC.unwrap(command)).toLowerCase() !== letter) continue;
            const flags = attribute(item, "AXMenuItemCmdModifiers");
            if (flags !== null && Number(ObjC.unwrap(flags)) === modifiers) return item;
        }
    }
    throw Error("Shortcut unavailable in the app menu. Inspect the window for a control");
}

// With per-app access macOS can silently discard CGEventPostToPid events.
// Never retry a write through a second input mechanism.
function scopedInput(a, checkFocus) {
    const target = $.AXUIElementCreateApplication(a.pid);
    function check(status, operation) {
        if (Number(status) !== 0) throw Error(operation + " failed (AX " + status + "). Verify before retrying");
    }
    let control;
    if (a.action === "type") {
        control = attribute(target, "AXFocusedUIElement");
        if (!control) throw Error("No focused field. Focus an editable field first");
    } else if (a.action === "key") {
        control = menuShortcut(target, a.key);
    } else {
        const element = Ref();
        check($.AXUIElementCopyElementAtPosition(target, a.x, a.y, element), "Finding control");
        control = ObjC.castRefToObject(element[0]);
    }
    if (a.action === "scroll") {
        let bar = null;
        for (let depth = 0; control && depth < 12 && !bar; depth++) {
            bar = attribute(control, "AXVerticalScrollBar");
            if (!bar) control = attribute(control, "AXParent");
        }
        if (!bar) throw Error("No accessible vertical scroll bar at this point");
        control = bar;
    }
    const pid = Ref();
    check($.AXUIElementGetPid(control, pid), "Checking target");
    if (Number(pid[0]) !== a.pid) throw Error("Control belongs to a different app");
    checkFocus();
    if (a.action === "move") {
        const role = attribute(control, "AXRole");
        return "Virtual pointer moved" + (role ? " over " + ObjC.unwrap(role) : "") +
            ". This app has per-app access only. No hover event was sent.";
    }
    if (a.action === "type") {
        const subrole = attribute(control, "AXSubrole");
        if (subrole && ObjC.unwrap(subrole) === "AXSecureTextField") throw Error("Cannot type into a secure field");
        check($.AXUIElementSetAttributeValue(control, $("AXSelectedText"), $(a.text)), "Inserting text");
    } else if (a.action === "scroll") {
        const action = $(a.lines > 0 ? "AXIncrement" : "AXDecrement");
        for (let i = 0; i < Math.abs(a.lines); i++) {
            checkFocus();
            check($.AXUIElementPerformAction(control, action), "Scrolling");
        }
    } else if (a.action === "click" && a.button === "right") {
        check($.AXUIElementPerformAction(control, $("AXShowMenu")), "Opening context menu");
    } else {
        const role = attribute(control, "AXRole");
        if (role && ["AXTextField", "AXTextArea", "AXComboBox"].includes(ObjC.unwrap(role))) {
            check($.AXUIElementSetAttributeValue(control, $("AXFocused"), $(true)), "Focusing field");
        } else {
            check($.AXUIElementPerformAction(control, $("AXPress")), "Pressing control");
        }
    }
    return "Control accepted the request. Verify with screenshot.";
}

// PID-targeted events use local pointer coordinates translated into display
// space. Never warp the hardware pointer or post to the global event stream.
function pointerEvents(a, end, post, checkFocus) {
    const right = a.button === "right";
    function mouse(kind, x, y, count) {
        const event = $.CGEventCreateMouseEvent(null, kind, $.CGPointMake(x, y), right ? 1 : 0);
        if (!event) throw Error("Could not create pointer event");
        if (count) $.CGEventSetIntegerValueField(event, 1, count);
        post(event);
    }
    mouse(5, a.x, a.y);
    if (a.action === "move") return;
    if (a.action === "drag") {
        let x = a.x, y = a.y;
        mouse(1, x, y, 1);
        try {
            for (let i = 1; i <= 16; i++) {
                if (i % 4 === 1) checkFocus();
                x = a.x + (end.x - a.x) * i / 16;
                y = a.y + (end.y - a.y) * i / 16;
                mouse(6, x, y);
                delay(0.012);
            }
        } finally {
            mouse(2, x, y, 1);
        }
        return;
    }
    for (let i = 1; i <= (a.count || 1); i++) {
        checkFocus();
        mouse(right ? 3 : 1, a.x, a.y, i);
        mouse(right ? 4 : 2, a.x, a.y, i);
    }
}

function run() {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const a = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
    const workspace = $.NSWorkspace.sharedWorkspace;
    // JXA can expose NSApplicationActivationPolicy as a string. Only regular
    // GUI apps (policy 0) can be selected from the list or targeted by PID.
    if (a.action === "apps") {
        const apps = ObjC.unwrap(workspace.runningApplications)
            .filter(app => Number(app.activationPolicy) === 0)
            .map(app => ({pid: app.processIdentifier, name: ObjC.unwrap(app.localizedName)}));
        return JSON.stringify(apps);
    }
    if (!Number.isInteger(a.pid) || a.pid <= 0) throw Error("Select a pid from apps");
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(a.pid);
    if (!app || app.isNil() || Number(app.activationPolicy) !== 0) throw Error("App unavailable. Refresh apps");
    if (a.window !== undefined && (!Number.isInteger(a.window) || a.window <= 0)) throw Error("Invalid window ID");
    if (a.action === "screenshot") {
        requireAccess(app, true);
        return JSON.stringify(targetWindow(a));
    }
    const pointing = ["move", "click", "drag", "scroll"].includes(a.action);
    if (pointing && !a.window) throw Error("Take a screenshot first and specify its window ID");
    if (a.button !== undefined && (a.action !== "click" || !["left", "right"].includes(a.button)))
        throw Error("Choose left or right for click");
    if (a.count !== undefined && (a.action !== "click" || ![1, 2, 3].includes(a.count)))
        throw Error("Click count must be 1, 2 or 3");
    if (a.action === "type") {
        if (typeof a.text !== "string" || !a.text.length || a.text.length > 1000) throw Error("Expected 1–1000 characters");
    } else if (a.action === "scroll") {
        if (!Number.isInteger(a.lines) || !a.lines || Math.abs(a.lines) > 40) throw Error("Expected ±1–40 lines");
    } else if (!pointing && a.action !== "key") throw Error("Unknown action");

    const keys = {return:36, tab:48, space:49, delete:51, escape:53, left:123, right:124, down:125, up:126,
        a:0, s:1, d:2, f:3, h:4, g:5, z:6, x:7, c:8, v:9, b:11, q:12, w:13, e:14, r:15, y:16, t:17,
        o:31, u:32, i:34, p:35, l:37, j:38, k:40, n:45, m:46};
    let flags = 0, code = 0;
    if (a.action === "key") {
        const parts = a.key.toLowerCase().split("+");
        code = keys[parts.pop()];
        if (!Number.isInteger(code)) throw Error("Unsupported key");
        for (const mod of parts) {
            const flag = {cmd:1048576, shift:131072, ctrl:262144, alt:524288}[mod];
            if (!Number.isInteger(flag)) throw Error("Unsupported modifier");
            flags |= flag;
        }
    }
    const scoped = requireAccess(app, false);
    const foreground = a.foreground === true;
    if (foreground) {
        app.activateWithOptions(2);
        delay(0.35);
    }
    const frame = pointing || a.window !== undefined ? targetWindow(a) : null;
    if (frame && a._size && (frame.width !== a._size[0] || frame.height !== a._size[1]))
        throw Error("Target window resized. Take a new screenshot");
    const end = a.action === "drag" ? windowPoint({window: a.window, x: a.to_x, y: a.to_y}, frame) : null;
    if (pointing) Object.assign(a, windowPoint(a, frame));
    function checkFocus() {
        if (Number(app.activationPolicy) !== 0) throw Error("App quit. Refresh apps");
        if (foreground && workspace.frontmostApplication.processIdentifier !== a.pid) throw Error("Target app is not frontmost");
        if (frame) {
            const now = targetWindow(a);
            if (now.x !== frame.x || now.y !== frame.y || now.width !== frame.width || now.height !== frame.height)
                throw Error("Window moved or resized. Take a new screenshot");
        }
    }
    checkFocus();
    const needsEvents = a.action === "drag" || a.count > 1;
    if (scoped && needsEvents) throw Error("Drag and multiple clicks require event posting access");
    const direct = needsEvents || a.action === "move" ||
        (a.action === "key" && !(flags & 1048576));
    if (scoped || (!foreground && !direct)) {
        ObjC.import("ApplicationServices");
        return scopedInput(a, checkFocus);
    }
    function post(event) {
        if (!event) throw Error("Could not create input event");
        $.CGEventPostToPid(a.pid, event);
    }
    if (pointing && a.action !== "scroll") {
        pointerEvents(a, end, post, checkFocus);
    } else if (a.action === "scroll") {
        const event = $.CGEventCreateScrollWheelEvent(null, 1, 1, -a.lines);
        $.CGEventSetLocation(event, $.CGPointMake(a.x, a.y));
        post(event);
    } else {
        for (const char of a.action === "type" ? Array.from(a.text) : [""]) {
            // A dialog or user action can change focus halfway through typing.
            checkFocus();
            for (const down of [true, false]) {
                const event = $.CGEventCreateKeyboardEvent(null, code, down);
                $.CGEventSetFlags(event, flags);
                if (char) {
                    const units = Array.from({length: char.length}, (_, i) => char.charCodeAt(i));
                    $.CGEventKeyboardSetUnicodeString(event, char.length, units);
                }
                post(event);
            }
        }
    }
    return "Input requested. Delivery unconfirmed. Verify with screenshot.";
}
