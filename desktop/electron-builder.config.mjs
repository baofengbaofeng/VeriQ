import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const deploy = fileURLToPath(new URL("../deploy/desktop/", import.meta.url));

/**
 * Installation configuration accepts only staging paths whose entries have been fully verified and explicit signing
 * choices; the four targets are generated separately and contain no automatic business-browser download step.
 * The standalone Runtime is placed as-is outside the ASAR, and Electron's bundled Node only handles the GUI.
 * The preinstall script using pkg refuses product processes that are still running, preventing a Finder overwrite from
 * bypassing lifecycle checks. Windows NSIS forbids automatically closing the application, and Ubuntu deb likewise
 * refuses a busy upgrade in its package management script. Signing identities come from explicit operator input, and an
 * unselected mode is never automatically promoted by a certificate that happens to exist on the machine. No auto-update
 * feed is generated and auto-publishing is not enabled; subsequent official releases still require all quality and
 * target installation acceptance.
 */
export function desktopBuilderConfiguration({
    appDirectory,
    runtimeDirectory,
    releaseFile,
    outputDirectory,
    release,
    signing,
}) {
    const signed = signing.mode === "NATIVE_SIGNED";
    return {
        /**
         * The fixed bundle ID, user-facing product name, and real lowercase role file name each express a distinct
         * identity, and the installer must not change them with version or architecture; the executable name also
         * determines the Mac technical directory veriq.app, while the Finder display name is separately kept as VeriQ
         * by Info.plist. artifactName includes the target OS and architecture so the two Mac artifacts do not overwrite
         * each other. The version comes from the verified staging package.json, not from the build machine's Electron
         * or Node version. All resource directories are absolute paths explicitly passed in this call. GUI dependencies
         * come from a physical copy of the verified Runtime, and the collector is not allowed to read development
         * workspace links.
         */
        appId: "io.github.baofengbaofeng.veriq",
        productName: "VeriQ",
        executableName: "veriq",
        artifactName: `VeriQ-\${version}-\${os}-\${arch}.\${ext}`,
        directories: { app: appDirectory, output: outputDirectory },
        files: ["out/**/*", "package.json", "node_modules/**/*"],
        /**
         * The standalone Node cannot read ASAR virtual files, so the Agent, Runner, npm, engine, and host Chrome all
         * remain in the real resource directory; the desktop description is placed outside the Runtime to avoid adding
         * expected files to the inventory tree it is itself meant to authorize. The Runtime tree is not split, browsers
         * are not reselected, and no Linux-to-Mac compatibility mapping is created. Complete Framework links are
         * decided by the existing Mac inventory policy and are still fully re-verified after copying. Business
         * packages, device profiles, and local reports never enter the installation resources from the build machine.
         * The truthfulness of this description is ultimately protected by native installer signatures and release
         * approval.
         */
        extraResources: [
            { from: runtimeDirectory, to: "runtime", filter: ["**/*"] },
            { from: releaseFile, to: "desktop-release.json" },
        ],
        /**
         * The Electron tool version is pinned and production Cookie encryption and the host-injected fuse are
         * configured explicitly; the standalone business Node is unaffected by these GUI binary switches.
         * Modifications occur only in the builder's copy and cannot pollute the shared pnpm download cache in place.
         * With runAsNode off, the GUI shell cannot replace the Node24 background role. NODE_OPTIONS and the
         * command-line inspector cannot inject extra code into the installed GUI.
         * OnlyLoadAppFromAsar pins the host application entry and rejects an adjacent loose app override. Supported
         * platforms also enable ASAR integrity validation, and Linux retains its complete installation manifest and
         * native package trust. The main process actually reads back the Cookie fuse before running the OS provider
         * probe.
         * Extra file protocol privileges are off because the UI already has the secure veriq local protocol.
         */
        electronVersion: "45.3.1",
        electronFuses: {
            runAsNode: false,
            enableCookieEncryption: true,
            enableNodeOptionsEnvironmentVariable: false,
            enableNodeCliInspectArguments: false,
            enableEmbeddedAsarIntegrityValidation: release.platform !== "linux",
            onlyLoadAppFromAsar: true,
            grantFileProtocolExtraPrivileges: false,
        },
        asar: true,
        asarUnpack: ["**/*.node"],
        /**
         * Dependencies are already pinned by the Runtime producer and verified against the complete inventory, so the
         * builder cannot install others or rebuild target native modules against the Electron host. Disabling the
         * default package.json cleanup also retains original package metadata, making it easier to later compare load
         * paths item by item with the original inventory. The false value for beforeBuild only skips builder dependency
         * installation and does not skip any outer inventory or release gate. Both npmRebuild and nodeGypRebuild are
         * off, so the installer does not require a compiler on the user's machine. Differential auto-update is not
         * enabled and first-version updates are always initiated explicitly by the user. publish is null and the caller
         * passes publish=never, so a successful build never uploads automatically.
         */
        beforeBuild: async () => false,
        removePackageScripts: false,
        removePackageKeywords: false,
        npmRebuild: false,
        nodeGypRebuild: false,
        buildDependenciesFromSource: false,
        forceCodeSigning: signed && release.platform !== "linux",
        publish: null,
        compression: "normal",
        /**
         * Both Mac architectures use the native pkg and pin a minimum of macOS15; the application signature and
         * installer signature are explicitly chosen by two independent identities. There is no automatic notarization
         * and no certificate request, and discovering some certificate on the machine does not change the unsigned
         * candidate's nature. hardenedRuntime is enabled only in publisher signing mode, so ad-hoc does not masquerade
         * as a production publisher. The original Runtime subtree is signed before being sealed into the inventory,
         * and signIgnore forbids the builder from rewriting those bytes. afterPack and afterSign re-verify the
         * complete inventory, and any signing side effect fails the candidate. Native addons keep the Node-API ABI,
         * and the Electron main process must still pass the target load check. Entitlements retain only Electron JIT
         * and do not open arbitrary dynamic libraries or application sandbox bypasses. Real Cookie, console, and
         * Keychain acceptance remain independent of this configuration.
         */
        mac: {
            target: [{ target: "pkg", arch: [release.arch] }],
            category: "public.app-category.developer-tools",
            minimumSystemVersion: "15.0",
            hardenedRuntime: signed,
            identity: signed ? signing.identity : signing.mode === "AD_HOC" ? "-" : null,
            signIgnore: [".*/Contents/Resources/runtime/.*"],
            notarize: false,
            gatekeeperAssess: false,
            entitlements: resolve(deploy, "macos/entitlements.plist"),
            entitlementsInherit: resolve(deploy, "macos/entitlements.plist"),
            extendInfo: { CFBundleDisplayName: "VeriQ", LSMinimumSystemVersion: "15.0" },
        },
        /**
         * The pkg preinstall script only refuses active roles and never force-kills processes, and a fixed system
         * installation location makes the application identity and resource roots repeatably verifiable. Manual
         * rollback relies on the explicit source version and identical data format in the signature manifest and
         * must not be blocked early by the default version check. isVersionChecked=false only allows the system
         * package management flow to install an older version; it does not authorize the GUI to downgrade
         * automatically. GUI rollback must still verify signatures, match the current version and engine, and obtain
         * proof of sustained idleness. Installation to arbitrary volumes or the current user's Home is forbidden,
         * preventing multiple resource copies of the same bundle ID. Installation scripts come from fixed paths in
         * this repository and cannot be supplied arbitrarily by a candidate recipe. User profiles live outside the
         * application, and neither installation nor rollback deletes historical data.
         */
        pkg: {
            scripts: resolve(deploy, "macos/scripts"),
            installLocation: "/Applications",
            identity: signed ? signing.installerIdentity : null,
            isRelocatable: false,
            isVersionChecked: false,
            allowAnywhere: false,
            allowCurrentUserHome: false,
            allowRootDirectory: true,
        },
        /**
         * Windows uses a fixed x64 NSIS and an explicit Authenticode certificate subject; the installer includes
         * product-role busy checks and replaces the framework's default close-application action. Unknown query errors
         * are likewise refused, so an upgrade is not allowed just because processes cannot be enumerated. Installation
         * is per-user by default and the desktop does not need to take over machine-level services. The installation
         * directory is not provided by the renderer or business package. Uninstall keeps appData by default, and secret
         * retirement is handled by a separate explicit process. runAfterFinish is off to avoid automatically triggering
         * credential or browser operations before target acceptance is complete. differentialPackage is off because
         * fully manual signed upgrades have not yet authorized an automatic differential protocol.
         */
        win: {
            target: [{ target: "nsis", arch: ["x64"] }],
            signAndEditExecutable: signed,
            ...(signed
                ? {
                      signtoolOptions: {
                          certificateSubjectName: signing.identity,
                          publisherName: signing.identity,
                      },
                  }
                : {}),
        },
        nsis: {
            oneClick: false,
            perMachine: false,
            allowToChangeInstallationDirectory: false,
            deleteAppDataOnUninstall: false,
            runAfterFinish: false,
            include: resolve(deploy, "windows/installer.nsh"),
            differentialPackage: false,
        },
        /**
         * Ubuntu delivers a native x64 deb and declares system runtime libraries; the test Chrome uses the package
         * manager's AppArmor user-namespace policy at a fixed root-owned path. Build-host system libraries are not
         * copied and global sandbox restrictions are not modified. The GUI and business Chrome each have exact-path
         * policies, with no arbitrary writable-path wildcards. The default electron-builder post-install script deploys
         * this application-local policy. The pre-install and pre-remove scripts first refuse still-running owned roles,
         * so user data is not wiped. The system library list is an installation prerequisite, and the complete offline
         * closure must still be verified on a clean Ubuntu24.04. Linux publisher authenticity comes from an independent
         * signature manifest or package repository authentication and cannot impersonate native Mac/Windows signatures.
         */
        linux: {
            target: [{ target: "deb", arch: ["x64"] }],
            category: "Development",
            executableName: "veriq",
            maintainer: "VeriQ contributors",
            appArmorProfile: resolve(deploy, "linux/apparmor-profile.tpl"),
            desktop: { entry: { Name: "VeriQ", StartupWMClass: "VeriQ", Terminal: "false" } },
        },
        deb: {
            beforeInstall: resolve(deploy, "linux/before-install.sh"),
            beforeRemove: resolve(deploy, "linux/before-remove.sh"),
            depends: [
                "libgtk-3-0",
                "libnss3",
                "libsecret-1-0",
                "libgbm1",
                "libasound2t64",
                "libxss1",
                "libxtst6",
                "libatspi2.0-0",
                "libdrm2",
                "libxkbcommon0",
                "libx11-xcb1",
                "libxdamage1",
                "libxrandr2",
            ],
        },
    };
}
