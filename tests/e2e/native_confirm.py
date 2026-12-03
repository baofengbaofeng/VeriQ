"""Inside a private Xvfb display, confirmation keys go only to a real modal owned by the current Electron main window.

The focused window's parent chain is first checked against WM_TRANSIENT_FOR, avoiding fake user confirmation
via replaced dialog return values or targetless global keyboard events.
"""

import ctypes as c
import sys

x = c.CDLL("libX11.so.6")
t = c.CDLL("libXtst.so.6")
x.XOpenDisplay.argtypes = [c.c_char_p]
x.XOpenDisplay.restype = c.c_void_p
x.XGetInputFocus.argtypes = [c.c_void_p, c.POINTER(c.c_ulong), c.POINTER(c.c_int)]
x.XGetTransientForHint.argtypes = [c.c_void_p, c.c_ulong, c.POINTER(c.c_ulong)]
x.XQueryTree.argtypes = [
    c.c_void_p,
    c.c_ulong,
    c.POINTER(c.c_ulong),
    c.POINTER(c.c_ulong),
    c.POINTER(c.POINTER(c.c_ulong)),
    c.POINTER(c.c_uint),
]
x.XStringToKeysym.argtypes = [c.c_char_p]
x.XStringToKeysym.restype = c.c_ulong
x.XKeysymToKeycode.argtypes = [c.c_void_p, c.c_ulong]
x.XKeysymToKeycode.restype = c.c_uint
x.XFlush.argtypes = [c.c_void_p]
x.XFree.argtypes = [c.c_void_p]
x.XCloseDisplay.argtypes = [c.c_void_p]
t.XTestFakeKeyEvent.argtypes = [c.c_void_p, c.c_uint, c.c_int, c.c_ulong]
# An empty display handle cannot read focus or close the connection, and a zero keycode cannot send keys; explicit
# checks keep both guards effective under optimization.
display = x.XOpenDisplay(None)
if not display:
    raise RuntimeError("Private test display unavailable")
try:
    target = int(sys.argv[1])
    focus, revert = c.c_ulong(0), c.c_int(0)
    x.XGetInputFocus(display, c.byref(focus), c.byref(revert))
    window = focus.value
    matched = False
    for _ in range(20):
        transient = c.c_ulong(0)
        if (
            x.XGetTransientForHint(display, window, c.byref(transient))
            and transient.value == target
        ):
            matched = True
            break
        root, parent, count = c.c_ulong(0), c.c_ulong(0), c.c_uint(0)
        children = c.POINTER(c.c_ulong)()
        if not x.XQueryTree(
            display,
            window,
            c.byref(root),
            c.byref(parent),
            c.byref(children),
            c.byref(count),
        ):
            break
        if children:
            x.XFree(children)
        if parent.value in (0, window):
            break
        window = parent.value
    if not matched:
        raise RuntimeError("Owned native modal is not focused")
    for key in (
        (b"Escape",) if len(sys.argv) > 2 and sys.argv[2] == "cancel" else (b"Right", b"Return")
    ):
        code = x.XKeysymToKeycode(display, x.XStringToKeysym(key))
        if not code:
            raise RuntimeError("Native modal keycode unavailable")
        t.XTestFakeKeyEvent(display, code, 1, 0)
        t.XTestFakeKeyEvent(display, code, 0, 0)
    x.XFlush(display)
    print("Handled owned native dialog")
finally:
    x.XCloseDisplay(display)
