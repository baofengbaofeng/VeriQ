/**
 * Desktop migration must distinguish the background lock actually held by this process from an external
 * background still active, and capability is issued only after successfully acquiring the real cooperation lock; the
 * private map stores the root path and active state, and a configuration object, boolean flag, or cloned object cannot
 * fake the obtained stop-coordination right.
 */
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { VaultFiles } from "./files.ts";

/**
 * This opaque object only indicates that the current process has acquired the desktop background cooperation lock
 * for the specified profile, and cannot be used to stop a process or skip business execution latches; it becomes
 * invalid immediately on release, and migration must still separately hold the online Agent and profile transaction
 * locks to block other execution and credential writes.
 */
export type DesktopProfileOwner = Readonly<{ kind: "desktop-profile-owner" }>;
const owners = new WeakMap<DesktopProfileOwner, { directory: string; active: boolean }>();

/**
 * Acquiring desktop background ownership uses the existing fixed lock directory and strict private directory
 * validation, and creates the capability only after the lock actually succeeds; the returned release function revokes
 * the capability first and then releases the cooperation lock, and an unknown release error cannot let the old object
 * continue authorizing subsequent credential migration.
 */
export async function acquireDesktopProfileOwner(directory: string) {
    const canonical = resolve(directory);
    const files = await VaultFiles.acquire(join(canonical, "desktop-owner"));
    await files.close();
    {
        const unlock = await lockfile.lock(join(canonical, "desktop-owner"), {
            realpath: false,
            retries: 0,
        });
        const owner: DesktopProfileOwner = Object.freeze({ kind: "desktop-profile-owner" });
        const state = { directory: canonical, active: true };
        owners.set(owner, state);
        return {
            owner,
            /**
             * The release action revokes the in-memory capability first, then releases the actual cooperation lock,
             * ensuring a release exception does not let the old object continue authorizing migration; the caller must
             * still handle this error and cannot mistake capability invalidation for the operating system or another
             * background having completed stopping and resource cleanup.
             */
            async release() {
                state.active = false;
                await unlock();
            },
        };
    }
}

/**
 * The check must hit the real capability record of the current process and match the canonical root path, and public
 * properties are only type hints and do not constitute authorization; the migration entry uses this to decide whether
 * to reuse the desktop lock it already holds, and any forged, cross-profile, or released capability fails closed
 * directly.
 */
export function ownsDesktopProfile(owner: DesktopProfileOwner, directory: string): boolean {
    const state = owners.get(owner);
    return state?.active === true && state.directory === resolve(directory);
}
