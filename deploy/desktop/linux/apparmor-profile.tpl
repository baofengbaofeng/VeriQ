# The Ubuntu application policy grants user-namespace use only to the package manager's fixed, root-owned GUI and
# host test Chrome, and must not match user-writable directories or alter global restrictions. The actual sandbox
# startup after installation must still be separately accepted on the native target.
abi <abi/4.0>,
include <tunables/global>

profile "veriq" "/opt/${sanitizedProductName}/veriq" flags=(unconfined) {
    userns,
}

profile "veriq_test_chrome" "/opt/${sanitizedProductName}/resources/runtime/browser/chrome-linux64/chrome"
    flags=(unconfined) {
    userns,
}
