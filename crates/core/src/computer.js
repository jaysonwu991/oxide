ObjC.import("AppKit");
ObjC.import("CoreGraphics");

function run() {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const a = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
    const workspace = $.NSWorkspace.sharedWorkspace;
    const screen = $.NSScreen.screens.objectAtIndex(0).frame.size;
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
    if (a.action === "click") {
        if (![a.x, a.y].every(Number.isInteger) || a.x < 0 || a.y < 0 ||
            a.x >= screen.width || a.y >= screen.height) throw Error("Click outside main display");
    } else if (a.action === "type") {
        if (typeof a.text !== "string" || !a.text.length || a.text.length > 1000) throw Error("Expected 1–1000 characters");
    } else if (a.action === "scroll") {
        if (!Number.isInteger(a.lines) || !a.lines || Math.abs(a.lines) > 40) throw Error("Expected ±1–40 lines");
    } else if (a.action !== "screenshot" && a.action !== "key") throw Error("Unknown action");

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
    // These CoreGraphics functions are missing from the system JXA metadata.
    const access = a.action === "screenshot" ? "ScreenCaptureAccess" : "PostEventAccess";
    for (const prefix of ["CGPreflight", "CGRequest"]) {
        if (typeof $[prefix + access] !== "function") ObjC.bindFunction(prefix + access, ["bool", []]);
    }
    if (a.action === "screenshot" && !$.CGPreflightScreenCaptureAccess()) {
        $.CGRequestScreenCaptureAccess();
        throw Error("Allow Screen Recording in System Settings > Privacy & Security and retry");
    }
    if (a.action !== "screenshot" && !$.CGPreflightPostEventAccess()) {
        $.CGRequestPostEventAccess();
        throw Error("Allow Accessibility in System Settings > Privacy & Security and retry");
    }
    function checkFocus() {
        if (workspace.frontmostApplication.processIdentifier !== a.pid) throw Error("Target app is not frontmost");
    }
    app.activateWithOptions(2);
    delay(0.35);
    checkFocus();
    if (a.action === "screenshot") return JSON.stringify(screen);
    function post(event) {
        if (!event) throw Error("Could not create input event");
        $.CGEventPostToPid(a.pid, event);
    }
    if (a.action === "click") {
        const point = $.CGPointMake(a.x, a.y);
        for (const kind of [5,1,2]) post($.CGEventCreateMouseEvent(null, kind, point, 0));
    } else if (a.action === "scroll") {
        post($.CGEventCreateScrollWheelEvent(null, 1, 1, -a.lines));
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
    return "Input posted. Verify with screenshot.";
}
