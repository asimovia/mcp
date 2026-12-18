/**
 * Open teams (AC-48): on one computer, a team in mode 3 (direct) or mode 2 (this computer's
 * daemon) is open to the same operating-system user by its name. The team's invite is kept in
 * that user's private store (keychain, else a 0600 file in a 0700 directory) under the
 * normalized name; a second client of the same user resolves the name there and joins with no
 * dialog and nothing to copy. Payloads stay sealed with the same keys. Another user of the
 * machine cannot read the store and needs the invite. Cloud teams (mode 1) are never open.
 */
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { subDir } from "../paths.js";
import { deleteSecret, getValue, putValue } from "../store/secrets.js";
import { parseInvite } from "../protocol/invite.js";
import { registerSecret } from "../log.js";
/**
 * The name two clients must agree on: Unicode-normalized, lower case, runs of spaces, `_` and
 * `-` become one `-`, anything else outside letters, digits and `.` dropped. "Harlock Team",
 * "harlock_team" and "HARLOCK-team" are the same open team.
 */
export function teamKey(name) {
    const k = name
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\s_-]+/gu, "-")
        .replace(/[^\p{L}\p{N}.-]/gu, "")
        .replace(/^[-.]+|[-.]+$/g, "")
        .slice(0, 64);
    if (!k)
        throw new Error("A team name needs at least one letter or digit");
    return k;
}
const account = (mode, key) => `team.${mode}.${key}`;
/** The invite of this user's open team `key` in `mode`, or null. */
export function findOpenTeam(mode, key) {
    const v = getValue(account(mode, key));
    if (!v)
        return null;
    try {
        const i = parseInvite(v);
        if (i.transport !== mode)
            return null;
        registerSecret(i.token, i.secret);
        return v;
    }
    catch {
        return null;
    }
}
export function rememberOpenTeam(mode, key, invite) {
    deleteSecret(account(mode, key));
    putValue(account(mode, key), invite);
}
export function forgetOpenTeam(mode, key) {
    deleteSecret(account(mode, key));
}
/**
 * One creator per name: look-up, creation and record happen under this user's lock, so two
 * clients started together end up in the same team. A lock older than 30 s is a crashed holder.
 */
export async function withTeamsLock(fn) {
    const lock = join(subDir("locks"), "open-teams.lock");
    const deadline = Date.now() + 20_000;
    for (;;) {
        try {
            mkdirSync(lock, { mode: 0o700 });
            break;
        }
        catch (e) {
            if (e.code !== "EEXIST")
                throw e;
            try {
                if (Date.now() - statSync(lock).mtimeMs > 30_000)
                    rmSync(lock, { recursive: true, force: true });
            }
            catch {
                /* gone already */
            }
            if (Date.now() > deadline)
                throw new Error("Another MeshKore client is setting up a team; try again in a moment");
            await new Promise((r) => setTimeout(r, 50));
        }
    }
    try {
        return await fn();
    }
    finally {
        rmSync(lock, { recursive: true, force: true });
    }
}
