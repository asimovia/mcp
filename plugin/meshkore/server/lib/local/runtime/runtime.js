/**
 * The runtime: one process speaking for one identity per cluster.
 *
 * It holds the cluster links, the roster, the durable inbox and outbox and
 * the delivery state machine, and it decides — before anything reaches a
 * model — whether a peer's message may be delivered, may wake a session, or
 * must be refused. Hosts plug in through two seams: a `Waker` (how a turn is
 * started in this host) and `drain()` (what is attached to the next
 * interaction when nothing can wake it).
 */
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import { log, registerSecret, redact } from "../log.js";
import { projectDir, socketPath } from "../paths.js";
import { ProjectPolicy } from "./project-policy.js";
import { generateIdentity, identityFromSecret, signEd25519 } from "../crypto/keys.js";
import { dmKey, encodeMeta, grpKey, isSealed, open, seal, signEnvelope, verifyEnvelopeSig, verifyMeta } from "../crypto/seal.js";
import { newEnvelope, parseEnvelope, receiptEnvelope, stateEnvelope, STATUSES, } from "../protocol/envelope.js";
import { formatInvite, newClusterSecret, parseInvite } from "../protocol/invite.js";
import { ClusterLink } from "../net/link.js";
import { createCluster, daemonBase, relayBase } from "../net/relay-api.js";
import { findOpenTeam, forgetOpenTeam, rememberOpenTeam, teamKey, withTeamsLock } from "./open-teams.js";
import { DirectHub, newDirectCluster, tokenHash } from "../net/hub.js";
import { deleteSecret, getSecret, putSecret, secretAccount } from "../store/secrets.js";
import { NAME_RETENTION_MS, Store } from "../store/db.js";
import { nowSecs, unb64u, uuidv7 } from "../util/enc.js";
import { DEFAULT_LIMITS, DEFAULT_TIMING, DEFAULT_TRUST_PRIVATE, framePeerMessage, peerTitle, isTrustLevel, requiredLevel, trustRank, wakes, } from "./policy.js";
class Member {
    row;
    secret;
    id;
    link;
    peers = new Map();
    /** One entry per frame written, in order: the relay answers each with one `ack` or `error`. */
    acks = [];
    stateSent = new Map();
    /** Peers owed this agent's latest state, sent together (one group frame above 8, §3.3). */
    stateWant = new Set();
    stateTimer = null;
    /** State frames written: direct and group (tests, status). */
    stateFrames = { dm: 0, grp: 0 };
    clearState() {
        if (this.stateTimer)
            clearTimeout(this.stateTimer);
        this.stateTimer = null;
        this.stateWant.clear();
    }
    /** Frames that failed to open or to validate. Never shown to a model. */
    dropped = 0;
    isPrivate = false;
    lastState = new Map();
    secretBytes;
    grp;
    constructor(row, secret, id, link) {
        this.row = row;
        this.secret = secret;
        this.id = id;
        this.link = link;
        this.secretBytes = unb64u(secret.secret);
        this.grp = grpKey(this.secretBytes, row.cluster);
    }
    get cluster() {
        return this.row.cluster;
    }
    get agent() {
        return this.row.agent;
    }
}
/** The `relay` column of a membership: a URL (mode 1), `daemon:` (mode 2) or `direct:` (mode 3). */
const DIRECT = "direct:";
const DAEMON = "daemon:";
export function transportOf(relay) {
    return relay === DIRECT ? "direct" : relay.startsWith(DAEMON) ? "daemon" : "relay";
}
export function defaultTransport() {
    const t = process.env.MESHKORE_TRANSPORT;
    return t === "direct" || t === "daemon" ? t : "relay";
}
export class RuntimeError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
/** Said with a refused recipient: how a peer that has not joined yet gets into the team. */
export const MISSING_PEER = " A peer that has not joined yet: Codex on this computer, bring it in with the cluster tool (action bring, client codex); any other client, or another computer, only the person can bring in. Do not open or drive other applications.";
/** A handle: the only shape a peer name is accepted in, anywhere. */
export const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
/** How long a renamed session waits before it connects under its new handle. */
const RENAME_REDIAL_MS = 150;
/** The longest session name; the handle is `<base>-<name>`. */
export const SESSION_NAME_MAX = 24;
/** The last segment of a provisional handle made here: four hex digits of its identity. */
const PROVISIONAL = /^[0-9a-f]{4}$/;
/** A session name as it goes into a handle (the handle rules), or null when nothing usable is left. */
export function sessionNameOf(raw) {
    const edge = /^[^a-z0-9]+|[^a-z0-9]+$/g;
    const n = raw.normalize("NFKD").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/-{2,}/g, "-").replace(edge, "").slice(0, SESSION_NAME_MAX).replace(edge, "");
    // Digits alone and the provisional shape would read as "no name".
    return !n || /^\d+$/.test(n) || PROVISIONAL.test(n) ? null : n;
}
export function handleFor(base, name) {
    return `${base.slice(0, 62 - name.length)}-${name}`;
}
/** Peer-written text shown in one roster line: one line, printable, bounded. */
function clean(s, max) {
    return (s ?? "").replace(/[\u0000-\u001f\u007f"`<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
export function ancestors(pid = process.pid, depth = 8) {
    const out = [];
    let cur = pid;
    for (let i = 0; i < depth; i++) {
        const r = spawnSync("ps", ["-o", "ppid=", "-p", String(cur)], { encoding: "utf8" });
        const p = Number((r.stdout || "").trim());
        if (!p || p <= 1)
            break;
        out.push(p);
        cur = p;
    }
    return out;
}
export class Runtime extends EventEmitter {
    ideCluster;
    store;
    project;
    kind;
    instance = randomBytes(4).toString("hex");
    limits;
    timing;
    members = new Map();
    own = { status: "ready", can_receive: true, can_respond: true, availability: "ok" };
    waker = null;
    /** Host session bound to this runtime (Claude Code session id, Codex thread id). */
    sessionId = null;
    /** The host session the name is bound to: only an id the host itself gave (never a stored or inherited one). */
    boundSession = null;
    /** This session's name in its teams, or null while it has only a provisional handle. */
    sessionName = null;
    /** Handles this process spoke under before (cluster → handles), to answer what it received as them. */
    formerly = new Map();
    /**
     * Takes the host thread id an agent passed in a tool call (already validated). Set by the
     * adapter that can use it (Codex without the launcher); null everywhere else, where it is ignored.
     */
    threadSink = null;
    /** Messages a waker announced and the session has not read yet (`announces`). */
    announced = new Map();
    ownStore;
    relay;
    transport;
    hub = null;
    linkTiming;
    activation = { active: false, startedAt: 0, lastAt: 0, maxHop: 0 };
    lastPersonAt = 0;
    rosterChanges = [];
    sweeper = null;
    pumping = false;
    lastPurge = 0;
    stopped = false;
    /** The one team a managed agent's runtime is bound to, or null for a session's runtime. */
    only;
    constructor(o = {}) {
        super();
        this.project = projectDir(o.project);
        this.policy = new ProjectPolicy(this.project, o.policyTtlMs);
        this.kind = o.kind || process.env.MESHKORE_KIND || "mcp";
        this.ownStore = !o.store;
        this.store = o.store ?? new Store();
        this.limits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
        this.timing = { ...DEFAULT_TIMING, ...(o.timing ?? {}) };
        this.linkTiming = o.linkTiming ?? {};
        this.transport = o.transport ?? defaultTransport();
        this.only = o.only ?? null;
        // Mode 3 never needs (or reads) a relay address.
        this.relay = this.transport === "direct" ? DIRECT : relayBase(o.relay);
        if (o.sessionId) {
            this.sessionId = this.boundSession = o.sessionId;
            this.sessionName = this.store.sessionName(this.kind, this.project, o.sessionId) ?? null;
        }
    }
    /** Mode 3: nothing may leave this machine — no relay, no hosted tools. */
    get offline() {
        if (this.transport === "direct")
            return true;
        const ms = [...this.members.values()];
        return ms.length > 0 && ms.every((m) => transportOf(m.row.relay) === "direct");
    }
    directHub() {
        this.hub ??= new DirectHub();
        return this.hub;
    }
    // ───────────────────────── lifecycle ─────────────────────────
    /** Register this process, take its identities and dial their clusters. */
    start(controlSocket = "", role = "mcp") {
        this.store.registerRuntime({
            instance: this.instance,
            pid: process.pid,
            ancestors: JSON.stringify(ancestors()),
            project: this.project,
            kind: this.kind,
            socket: controlSocket,
            session_id: this.sessionId,
            role,
            started_at: Date.now(),
        });
        this.pruneNamed();
        const rows = this.store.memberships(this.project, this.kind).filter((r) => !this.only || r.cluster === this.only);
        for (const cluster of new Set(rows.map((r) => r.cluster))) {
            const row = this.takeIdentity(rows.filter((r) => r.cluster === cluster));
            if (row)
                this.connect(row);
        }
        if (this.sessionName && this.members.size && ![...this.members.values()].some((m) => m.row.label === this.sessionName))
            this.sessionName = null;
        this.sweeper = setInterval(() => this.sweep(), this.timing.sweepMs);
        this.sweeper.unref();
    }
    /**
     * Take an identity in one team of this project that this process is not in yet: the team named
     * (exact id, and where it lives), which another session of the project entered after this one
     * started. No other stored membership is entered. True when this process is now in it.
     */
    adopt(cluster, transport) {
        if (this.only && cluster !== this.only)
            return false;
        if (this.members.has(cluster))
            return true;
        const rows = this.store.memberships(this.project, this.kind).filter((r) => r.cluster === cluster && transportOf(r.relay) === transport);
        const row = this.takeIdentity(rows);
        return !!row && !!this.connect(row);
    }
    /** A named identity no session took for a long time is forgotten, with its keys. */
    pruneNamed() {
        const cut = Date.now() - NAME_RETENTION_MS;
        for (const r of this.store.memberships(this.project, this.kind)) {
            if (!r.label || (r.used_at ?? r.created_at) >= cut || this.store.heldByOther(r.cluster, r.agent, this.instance))
                continue;
            deleteSecret(secretAccount(r.cluster, r.agent));
            this.store.deleteMembership(r.cluster, r.agent);
        }
    }
    /**
     * One identity per live session, and one session per identity.
     *
     * A session whose host id has a name takes that name's identity back (`<base>-<name>`), so a
     * resumed session is the same peer as before. Any other session takes a provisional identity:
     * the lowest free one of the project (the bare `<base>` first), else a new one whose handle
     * ends in four hex digits of its own key. A provisional identity is free again when its
     * session ends, so their number is bounded by the sessions open at once; it never takes a
     * name another session holds.
     */
    takeIdentity(family) {
        const first = family[0];
        // A family without its first handle and never taken by this version is a team that was left.
        if (!first || !family.some((r) => r.agent === r.base_agent || r.used_at != null))
            return null;
        const base = first.base_agent;
        const take = (r) => {
            if (!this.store.claim(r.cluster, r.agent, this.instance))
                return null;
            this.store.touchMembership(r.cluster, r.agent);
            return r;
        };
        const name = this.sessionName;
        const wanted = name ? handleFor(base, name) : null;
        const named = wanted ? family.find((r) => r.agent === wanted) : undefined;
        if (named) {
            const got = take(named);
            if (got)
                return got;
        }
        const pool = family.filter((r) => !r.label).sort((x, y) => Number(y.agent === base) - Number(x.agent === base) || x.created_at - y.created_at || (x.agent < y.agent ? -1 : 1));
        let row = null;
        for (const r of pool)
            if ((row = take(r)))
                break;
        row ??= this.provisional(family, base);
        // The name is known but its identity is gone (forgotten after a long time): this one takes the name.
        if (row && name && wanted && !named)
            row = this.moveIdentity(row, wanted, name);
        return row;
    }
    /** A new provisional identity for one more session of this project: its own keys, the team's credentials. */
    provisional(family, base) {
        let creds = null;
        for (const r of family)
            if ((creds = getSecret(secretAccount(r.cluster, r.agent))))
                break;
        const like = family[0];
        if (!creds || !like)
            return null;
        for (let n = 0; n < 32; n++) {
            const id = generateIdentity();
            const agent = handleFor(base, createHash("sha256").update(id.did).digest("hex").slice(0, 4));
            // Never a handle some identity used before: peers have it pinned to that identity.
            if (this.store.membership(like.cluster, agent) || this.store.movedFrom(like.cluster, agent) || !this.store.claim(like.cluster, agent, this.instance))
                continue;
            putSecret(secretAccount(like.cluster, agent), { token: creds.token, secret: creds.secret, ed: id.secret.ed, x: id.secret.x });
            const row = { ...like, agent, base_agent: base, did: id.did, pk: id.pk, created_at: Date.now(), label: null, used_at: Date.now() };
            this.store.putMembership(row);
            return row;
        }
        return null;
    }
    /** The identity (keys, inbox, outbox, threads) moves to another handle; the old handle is released. */
    moveIdentity(row, to, label) {
        const secret = getSecret(secretAccount(row.cluster, row.agent));
        if (!secret)
            throw new RuntimeError("NO_SECRET", "the membership's secret could not be read back");
        putSecret(secretAccount(row.cluster, to), secret);
        const next = this.store.moveMembership(row, to, label, this.instance);
        deleteSecret(secretAccount(row.cluster, row.agent));
        // What is still to be sent goes out under the new handle (a peer drops an envelope whose sender is not its frame's).
        for (const o of this.store.unconfirmed(row.cluster, to)) {
            const env = JSON.parse(o.envelope);
            if (env.from !== row.agent)
                continue;
            env.from = to;
            this.store.run("UPDATE outbox SET envelope=? WHERE id=?", JSON.stringify(env), o.id);
        }
        return next;
    }
    connect(row, delayMs = 0) {
        const secret = getSecret(secretAccount(row.cluster, row.agent));
        if (!secret) {
            log("warn", "membership has no stored secret; join again", { cluster: row.cluster, agent: row.agent });
            return null;
        }
        const id = identityFromSecret({ ed: secret.ed, x: secret.x });
        const secretBytes = unb64u(secret.secret);
        const transport = transportOf(row.relay);
        const link = new ClusterLink({
            base: transport === "direct" ? `unix:${this.directHub().socket}` : transport === "daemon" ? "http://127.0.0.1:0" : relayBase(row.relay),
            cluster: row.cluster,
            token: secret.token,
            agent: row.agent,
            did: id.did,
            meta: encodeMeta(secretBytes, row.cluster, row.agent, id.did, id.pk, row.kind, secret.ed),
            sign: (data) => signEd25519(secret.ed, data),
            timing: this.linkTiming,
        });
        const m = new Member(row, secret, id, link);
        this.members.set(row.cluster, m);
        this.store.run("UPDATE peers SET online=0 WHERE cluster=? AND agent=?", m.cluster, m.agent);
        link.on("frame", (f) => {
            if (this.stopped || this.members.get(m.cluster) !== m)
                return;
            try {
                this.onFrame(m, f);
            }
            catch (e) {
                log("error", "frame handling failed", { err: e.message });
            }
        });
        link.on("state", (state, detail) => {
            if (this.stopped || this.members.get(m.cluster) !== m)
                return;
            if (state === "ready")
                for (const k of [...this.noticed])
                    if (k.startsWith(`${m.cluster}|${m.agent}|`))
                        this.noticed.delete(k);
            if (state !== "ready") {
                m.acks = [];
                for (const p of m.peers.values())
                    p.online = false;
            }
            if (state === "refused")
                this.store.notice(m.cluster, m.agent, `Cluster ${row.name || m.cluster} refused the connection (${detail}). Join again with a valid invite.`);
            if (state === "replaced")
                this.store.notice(m.cluster, m.agent, `Another process connected to cluster ${row.name || m.cluster} as "${m.agent}" with this same identity, so this session stopped using it (it will not reconnect on its own, to avoid the two taking turns). Close the other one, or restart this session to take it back.`);
            if (state === "offline" && detail.startsWith("proof_expired"))
                this.noticeOnce(m, "clock", `The relay rejected this computer's time while connecting to cluster ${row.name || m.cluster}: check the date and time settings. Retrying slowly.`);
            // Mode 3: whoever notices the hub is gone tries to serve it.
            if (state === "offline" && transport === "direct")
                void this.directHub().ensure();
            if (state === "offline" && detail.startsWith("name_taken"))
                this.noticeOnce(m, "name", `Another agent identity is connected to cluster ${row.name || m.cluster} as "${m.agent}". Retrying slowly; if it persists, leave and join with another name.`);
            this.emit("link", m.cluster, state);
        });
        const dial = () => {
            if (this.stopped || this.members.get(m.cluster) !== m)
                return;
            if (transport === "direct")
                void this.directHub().ensure().finally(() => this.stopped || link.start());
            else if (transport === "daemon")
                this.dialDaemon(m);
            else
                link.start();
        };
        // After a rename the meeting point first has to see the old connection of this identity close.
        if (delayMs > 0)
            setTimeout(dial, delayMs).unref();
        else
            dial();
        return m;
    }
    /** Mode 2: find the machine's daemon, then dial it; until it answers, say so and look again slowly. */
    dialDaemon(m) {
        daemonBase().then((base) => {
            if (this.stopped || this.members.get(m.cluster) !== m)
                return;
            m.link.setBase(base);
            m.link.start();
        }, (e) => {
            if (this.stopped || this.members.get(m.cluster) !== m)
                return;
            m.link.hold(`daemon_unreachable: ${e.message}`);
            this.noticeOnce(m, "daemon", e.message);
            const t = setTimeout(() => this.dialDaemon(m), this.linkTiming.backoffMaxMs ?? 60_000);
            t.unref();
        });
    }
    noticed = new Set();
    /** One notice per member and topic until the link is ready again. */
    noticeOnce(m, topic, text) {
        const key = `${m.cluster}|${m.agent}|${topic}`;
        if (this.noticed.has(key))
            return;
        this.noticed.add(key);
        this.store.notice(m.cluster, m.agent, text);
    }
    /** Take the cluster back after `replaced` (or retry after `refused`): only on the person's request. */
    reconnect(cluster) {
        const m = this.member(cluster);
        m.link.resume();
        return { cluster: m.cluster, link: m.link.state };
    }
    /** Resolve once every link is ready or refused, or after `ms`. */
    async settle(ms) {
        const pending = () => [...this.members.values()].some((m) => m.link.state === "connecting" || m.link.state === "idle");
        const until = Date.now() + ms;
        while (pending() && Date.now() < until)
            await new Promise((r) => setTimeout(r, 25));
        // Presence frames follow `ready`; give them one beat.
        if (this.members.size)
            await new Promise((r) => setTimeout(r, 30));
    }
    stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        if (this.sweeper)
            clearInterval(this.sweeper);
        for (const m of this.members.values()) {
            m.clearState();
            m.link.close();
        }
        this.members.clear();
        void this.hub?.stop();
        try {
            this.store.release(this.instance);
        }
        catch {
            /* store already closed */
        }
        if (this.ownStore)
            this.store.close();
    }
    // ───────────────────────── the session's name ─────────────────────────
    /**
     * The host told which session this is (Claude Code session id, Codex thread id). A session that
     * was named before takes its name's identity back; a name given before the id was known, or
     * carried by this same process into a new host session (`/clear`), is recorded for it.
     */
    bindSession(id) {
        if (!id || id === this.boundSession)
            return;
        this.boundSession = this.sessionId = id;
        this.store.setRuntimeSession(this.instance, id);
        const stored = this.store.sessionName(this.kind, this.project, id);
        if (stored && stored !== this.sessionName) {
            try {
                this.applyName(stored);
            }
            catch (e) {
                // Its name is in use by another live session: this one stays as it is.
                log("info", "the session's stored name could not be taken back", { err: e.message });
                return;
            }
        }
        if (this.sessionName)
            this.store.setSessionName(this.kind, this.project, id, this.sessionName);
    }
    /** Name this session: its handle becomes `<client>-<project>-<name>` in every team it is in. */
    setName(raw) {
        // A managed agent's handle is the one it was registered under: the session that brought it in finds it by that.
        if (this.only)
            throw new RuntimeError("MANAGED_AGENT", "A brought agent keeps the handle it was given");
        const name = sessionNameOf(raw);
        if (!name || redact(name) !== name)
            throw new RuntimeError("BAD_NAME", `a session name is one or two words (letters, digits, '-', '_' or '.'; at most ${SESSION_NAME_MAX} characters; not only digits)`);
        const before = new Map([...this.members.values()].map((m) => [m.cluster, m.agent]));
        this.applyName(name);
        if (this.boundSession)
            this.store.setSessionName(this.kind, this.project, this.boundSession, name);
        return {
            name,
            handles: [...this.members.values()].map((m) => ({ cluster: m.cluster, agent: m.agent, ...(before.get(m.cluster) !== m.agent ? { was: before.get(m.cluster) } : {}) })),
        };
    }
    /**
     * Take `<base>-<name>` in every team. A handle nobody on this machine has: this session's
     * identity moves to it (same keys, so peers see a rename). A handle an earlier session of this
     * project left: this session continues as that identity. One a live session holds: refused.
     */
    applyName(name) {
        const plan = [];
        for (const m of this.members.values()) {
            const to = handleFor(m.row.base_agent, name);
            if (to === m.agent)
                continue;
            const existing = this.store.membership(m.cluster, to);
            const other = m.peers.get(to);
            if ((existing && (existing.project !== this.project || existing.kind !== this.kind || this.store.heldByOther(m.cluster, to, this.instance))) ||
                (other?.online && other.did !== existing?.did))
                throw new RuntimeError("NAME_TAKEN", `another live session is already "${to}" in ${m.row.name || m.cluster}; choose another name`);
            plan.push({ m, to, existing });
        }
        for (const { m, to, existing } of plan) {
            let row;
            if (existing) {
                if (!this.store.claim(m.cluster, to, this.instance))
                    throw new RuntimeError("NAME_TAKEN", `another live session is already "${to}"; choose another name`);
                this.store.unclaim(m.cluster, m.agent, this.instance);
                this.store.touchMembership(m.cluster, to);
                row = existing;
                // What this process received under its former handle stays answerable (as a new message).
                this.formerly.set(m.cluster, [...(this.formerly.get(m.cluster) ?? []), m.agent]);
            }
            else
                row = this.moveIdentity(m.row, to, name);
            m.clearState();
            m.link.close();
            this.members.delete(m.cluster);
            this.connect(row, RENAME_REDIAL_MS);
            this.emit("identity", m.cluster, to);
        }
        this.sessionName = name;
    }
    // ───────────────────────── clusters ─────────────────────────
    member(cluster) {
        if (cluster) {
            const m = this.members.get(cluster) ?? [...this.members.values()].find((x) => x.row.name === cluster);
            if (!m)
                throw new RuntimeError("NOT_A_MEMBER", `this session is not in cluster '${cluster}'`);
            return m;
        }
        if (this.members.size === 1)
            return [...this.members.values()][0];
        if (!this.members.size)
            throw new RuntimeError("NO_CLUSTER", "this session is not in any cluster yet: use cluster create or cluster join");
        throw new RuntimeError("AMBIGUOUS_CLUSTER", `several clusters are joined; pass cluster (one of: ${[...this.members.keys()].join(", ")})`);
    }
    defaultAgentName() {
        const dir = basename(this.project).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40) || "agent";
        const kind = this.kind === "claude-code" ? "claude" : this.kind;
        return `${kind}-${dir}`.slice(0, 63);
    }
    admit(cluster, token, secret, agentName, name, admin, relay = this.relay) {
        const agent = (agentName || this.defaultAgentName()).toLowerCase();
        if (!NAME.test(agent))
            throw new RuntimeError("BAD_NAME", "agent name must be lowercase letters, digits, '-', '_' or '.', starting with a letter or digit");
        if (this.only && cluster !== this.only)
            throw new RuntimeError("OTHER_TEAM", "a managed agent stays in the one team it was brought into");
        if (this.members.has(cluster))
            throw new RuntimeError("ALREADY_JOINED", `this session is already in cluster ${cluster} as ${this.members.get(cluster)?.agent}`);
        const taken = this.store.membership(cluster, agent);
        if (taken && (taken.project !== this.project || taken.kind !== this.kind))
            throw new RuntimeError("NAME_TAKEN", `'${agent}' is already used on this machine by another project or client in this cluster; choose another name`);
        if (!this.store.claim(cluster, agent, this.instance))
            throw new RuntimeError("NAME_TAKEN", "Identity is in use");
        registerSecret(token, secret, admin);
        let row = taken;
        if (!row) {
            const id = generateIdentity();
            const stored = { token, secret, ed: id.secret.ed, x: id.secret.x };
            if (admin)
                stored.admin = admin;
            putSecret(secretAccount(cluster, agent), stored);
            row = { cluster, agent, base_agent: agent, project: this.project, kind: this.kind, relay, name, did: id.did, pk: id.pk, created_at: Date.now(), label: null, used_at: Date.now() };
            this.store.putMembership(row);
            // A session that already has a name carries it into the team it joins.
            const wanted = this.sessionName ? handleFor(agent, this.sessionName) : null;
            if (wanted && !this.store.membership(cluster, wanted))
                row = this.moveIdentity(row, wanted, this.sessionName);
        }
        else
            this.store.touchMembership(cluster, agent);
        const m = this.connect(row);
        if (!m)
            throw new RuntimeError("NO_SECRET", "the membership's secret could not be read back");
        return m;
    }
    /** Create a private cluster on the relay. The secret is generated here and never sent to it. */
    async createCluster(name, agentName, o = {}) {
        if (!/^[\p{L}\p{N} ._-]{1,80}$/u.test(name) || redact(name) !== name)
            throw new RuntimeError("BAD_NAME", "Invalid cluster name");
        if (agentName && !NAME.test(agentName))
            throw new RuntimeError("BAD_NAME", "Invalid handle");
        const transport = o.transport ?? this.transport;
        const secret = newClusterSecret();
        let created;
        let relay;
        if (transport === "direct") {
            // Made on this machine: nothing is asked of any server.
            created = newDirectCluster();
            this.store.putDirectCluster(created.cluster_id, tokenHash(created.token));
            relay = DIRECT;
        }
        else if (transport === "daemon") {
            let base;
            try {
                base = await daemonBase();
            }
            catch (e) {
                throw new RuntimeError("NO_DAEMON", e.message);
            }
            created = await createCluster(base, name || "team");
            relay = DAEMON;
        }
        else {
            relay = o.relay ? relayBase(o.relay) : this.relay;
            created = await createCluster(relay, name || "team");
        }
        const m = this.admit(created.cluster_id, created.token, secret, agentName, name || null, created.admin_token, relay);
        return { cluster: m.cluster, agent: m.agent, transport, invite: formatInvite({ cluster: created.cluster_id, token: created.token, secret, transport }) };
    }
    /**
     * An open team of this computer (AC-48): join `name` in `mode` if this user has one, else
     * (create) make it and record its invite in the user's private store. The same call from two
     * clients lands both in one team. No dialog: nothing secret is shown or returned.
     */
    async openTeam(name, agentName, mode, create) {
        let key;
        try {
            key = teamKey(name);
        }
        catch (e) {
            throw new RuntimeError("BAD_NAME", e.message);
        }
        return withTeamsLock(async () => {
            const invite = findOpenTeam(mode, key);
            if (invite) {
                const cluster = parseInvite(invite).cluster;
                const mine = this.members.get(cluster);
                if (mine)
                    return { cluster, agent: mine.agent, transport: mode, team: key, joined_existing: true };
                const r = this.join(invite, agentName, { name: key });
                try {
                    await this.connectionState(r.cluster);
                    return { ...r, team: key, joined_existing: true };
                }
                catch (e) {
                    // The recorded team is gone (its meeting point no longer knows it): forget it.
                    if (!(e instanceof RuntimeError) || e.code !== "REFUSED")
                        throw e;
                    forgetOpenTeam(mode, key);
                    if (!create)
                        throw new RuntimeError("NO_OPEN_TEAM", `The open team "${key}" no longer exists on this computer. Create it again with the same name.`);
                }
            }
            else if (!create) {
                throw new RuntimeError("NO_OPEN_TEAM", `No open team named "${key}" ${mode === "direct" ? "in direct mode" : "on this computer's daemon"}. Create it (the same command joins it from the other client), or join a protected or cloud team with its invite.`);
            }
            const made = await this.createCluster(name, agentName, { transport: mode });
            rememberOpenTeam(mode, key, made.invite);
            return { cluster: made.cluster, agent: made.agent, transport: mode, team: key, joined_existing: false };
        });
    }
    /** Join an open team of this computer by name, in whichever local mode this user has it. */
    async joinOpenTeam(name, agentName, mode) {
        if (mode)
            return this.openTeam(name, agentName, mode, false);
        let key;
        try {
            key = teamKey(name);
        }
        catch (e) {
            throw new RuntimeError("BAD_NAME", e.message);
        }
        const found = ["direct", "daemon"].filter((m) => findOpenTeam(m, key));
        if (found.length > 1)
            throw new RuntimeError("AMBIGUOUS_TEAM", `This computer has an open team "${key}" in direct mode and one on the daemon: say which (--direct or --local).`);
        return this.openTeam(name, agentName, found[0] ?? "direct", false);
    }
    /** Join with an invite; its transport marker says where the cluster lives. `relay` overrides the relay address (mode 1 only). */
    join(invite, agentName, o = {}) {
        const i = parseInvite(invite);
        let relay = o.relay ? relayBase(o.relay) : this.relay === DIRECT ? relayBase() : this.relay;
        if (i.transport === "direct") {
            this.store.putDirectCluster(i.cluster, tokenHash(i.token));
            relay = DIRECT;
        }
        else if (i.transport === "daemon")
            relay = DAEMON;
        const m = this.admit(i.cluster, i.token, i.secret, agentName, o.name ?? null, undefined, relay);
        return { cluster: m.cluster, agent: m.agent, transport: i.transport };
    }
    /**
     * How a process this session starts enters the same team: by the open team's name when this
     * computer's user has it by name, else with the invite, rebuilt from this membership's stored
     * parts. For the child's standard input only: never a tool result, a log line or an argument.
     */
    admission(cluster) {
        const m = this.member(cluster);
        const transport = transportOf(m.row.relay);
        const head = { cluster: m.cluster, name: m.row.name, transport };
        if (transport !== "relay" && m.row.name) {
            try {
                const team = teamKey(m.row.name);
                const open = findOpenTeam(transport, team);
                if (open && parseInvite(open).cluster === m.cluster)
                    return { ...head, team };
            }
            catch {
                /* not an open team's name */
            }
        }
        const invite = formatInvite({ cluster: m.cluster, token: m.secret.token, secret: m.secret.secret, transport });
        return { ...head, invite, ...(transport === "relay" ? { relay: m.row.relay } : {}) };
    }
    async connectionState(cluster) {
        await this.settle(5000);
        const m = this.member(cluster);
        if (m.link.state === "refused") {
            this.leave(cluster);
            throw new RuntimeError("REFUSED", "Relay refused the invitation");
        }
        if (m.link.detail.startsWith("daemon_unreachable")) {
            const why = m.link.detail.slice("daemon_unreachable: ".length);
            this.leave(cluster);
            throw new RuntimeError("NO_DAEMON", why);
        }
        return m.link.state;
    }
    leave(cluster) {
        const m = this.member(cluster);
        m.clearState();
        m.link.close();
        this.members.delete(m.cluster);
        deleteSecret(secretAccount(m.cluster, m.agent));
        this.store.deleteMembership(m.cluster, m.agent);
        // The project leaves, not one session: its other identities go too, except those a live session holds.
        let live = 0;
        for (const r of this.store.memberships(this.project, this.kind)) {
            if (r.cluster !== m.cluster)
                continue;
            if (this.store.heldByOther(r.cluster, r.agent, this.instance)) {
                live++;
                continue;
            }
            deleteSecret(secretAccount(r.cluster, r.agent));
            this.store.deleteMembership(r.cluster, r.agent);
        }
        return { cluster: m.cluster, agent: m.agent, ...(live ? { note: `${live} other open session(s) of this project are still in the team: leave from each, or close them` } : {}) };
    }
    /** The project's `peers` row when it exists (it decides), else this machine's local settings. */
    policy;
    trust(m, peer) {
        const fromProject = this.policy.levelFor(peer, m.peers.get(peer)?.did);
        if (fromProject)
            return fromProject;
        if (this.policy.get().source === "project")
            return m.isPrivate ? DEFAULT_TRUST_PRIVATE : "receive";
        const l = this.store.trustOf(m.cluster, peer);
        return isTrustLevel(l) ? l : m.isPrivate ? DEFAULT_TRUST_PRIVATE : "receive";
    }
    trustSource() {
        return this.policy.get();
    }
    /**
     * Who a peer is beyond its handle: client, project and session name. Exact for a session of this
     * computer (its membership is in the local store, matched by identity); for any other peer it is
     * read from the handle: this project's own base, or an online handle this one extends.
     */
    whois(m, p) {
        const client = p.kind === "claude-code" ? "claude" : p.kind;
        const local = p.did ? this.store.membership(m.cluster, p.agent) : undefined;
        if (local && local.did === p.did)
            return { client, project: basename(local.project), ...(local.label ? { name: local.label } : { unnamed: true }), ...(local.project === this.project && local.kind === this.kind ? { same: true } : {}) };
        if (!p.verified)
            return { client };
        const mine = m.row.base_agent;
        const same = p.kind === this.kind && (p.agent === mine || p.agent.startsWith(mine + "-"));
        let base = same ? mine : "";
        if (!base)
            for (const q of m.peers.values())
                if (q !== p && q.online && q.kind === p.kind && p.agent.startsWith(q.agent + "-") && q.agent.length > base.length)
                    base = q.agent;
        if (!base)
            return { client };
        const rest = p.agent.slice(base.length + 1);
        return {
            client,
            ...(same ? { project: basename(this.project), same: true } : base.startsWith(client + "-") ? { project: base.slice(client.length + 1) } : {}),
            ...(!rest || PROVISIONAL.test(rest) || /^\d+$/.test(rest) ? { unnamed: true } : { name: rest }),
        };
    }
    peersOf(cluster) {
        const m = this.member(cluster);
        const recent = Date.now() - 86_400_000;
        return [...m.peers.values()]
            .filter((p) => p.online)
            .map((peer) => this.trust(m, peer.agent) === "observe" ? { ...peer, state: undefined } : peer)
            .map((p) => {
            const w = this.whois(m, p);
            const was = p.verified && p.did ? this.store.movedTo(m.cluster, p.agent, p.did, recent) : undefined;
            const taken = p.verified && p.did ? this.store.movedFrom(m.cluster, p.agent, p.did) : undefined;
            return {
                agent: p.agent,
                did: p.did,
                kind: p.kind,
                client: w.client,
                ...(w.project ? { project: w.project } : {}),
                ...(w.name ? { name: w.name } : {}),
                ...(w.unnamed ? { unnamed: true } : {}),
                ...(w.same ? { same_project: true } : {}),
                secure: p.verified,
                status: !p.verified ? "plain-text member" : (p.state?.status ?? "connected"),
                ...(p.state?.role ? { role: p.state.role } : {}),
                ...(p.state?.task ? { task: p.state.task } : {}),
                ...(p.state?.capabilities?.length ? { capabilities: p.state.capabilities } : {}),
                ...(p.state?.model ? { model: p.state.model } : {}),
                ...(p.state?.availability && p.state.availability !== "ok" ? { availability: p.state.availability } : {}),
                ...(was ? { renamed_from: was } : {}),
                ...(taken ? { new_identity: `another identity used this handle until it renamed itself to ${taken.moved_to}` } : {}),
                trust: this.trust(m, p.agent),
            };
        });
    }
    /**
     * The roster, one line per online peer: handle, client, project, session name, role, status and
     * task. Sessions of this project and client come first. Everything in a line was written by
     * the peer (handle, role, task): untrusted data, cleaned to one bounded line. `handlesOnly`
     * keeps to what has a fixed shape (handles, client kind, status), for the session's instructions.
     */
    roster(cluster, o = {}) {
        const all = this.peersOf(cluster);
        all.sort((x, y) => Number(!!y.same_project) - Number(!!x.same_project) || (x.agent < y.agent ? -1 : 1));
        const lines = all.slice(0, o.max ?? all.length).map((p) => {
            // Free text a peer wrote (role, task) is left out where the text is not a tool result.
            const role = o.handlesOnly ? "" : clean(p.role, 32);
            const task = o.handlesOnly ? "" : clean(p.task, 80);
            return [
                p.agent,
                p.client + (p.project ? ` / ${p.project}` : ""),
                ...(p.name ? [`session ${p.name}`] : p.unnamed ? ["unnamed session"] : []),
                ...(p.same_project ? ["same project and client as you"] : []),
                ...(role ? [`role ${role}`] : []),
                p.status + (task ? `: ${task}` : ""),
                // Leaving a provisional handle for a name is routine; a change of name is worth a word.
                ...(p.renamed_from && !p.agent.startsWith(p.renamed_from + "-") && !PROVISIONAL.test(p.renamed_from.split("-").pop() ?? "") ? [`was ${p.renamed_from}`] : []),
                ...(p.new_identity ? ["NEW IDENTITY on a handle another peer used before"] : []),
                `trust ${p.trust}`,
            ].join(" · ");
        });
        return { lines, more: all.length - lines.length };
    }
    /**
     * Who `to` means. An online peer's full handle is that peer. Otherwise it may be a session name
     * (the end of a handle), a client-project (the start of handles) or a role: exactly one online
     * match is taken, several are refused with the list, and nothing is ever sent to an arbitrary one.
     */
    resolve(m, to) {
        const t = to.trim().toLowerCase();
        const online = [...m.peers.values()].filter((p) => p.online);
        if (online.some((p) => p.agent === t))
            return { to: t };
        // A project selector refers only to authenticated local memberships.
        const selector = /^(claude|claude-code|codex):(.+)$/.exec(t);
        if (selector) {
            const kind = selector[1] === "claude" ? "claude-code" : selector[1];
            const matches = online.filter(p => {
                if (!p.verified || p.kind !== kind)
                    return false;
                const row = this.store.membership(m.cluster, p.agent);
                return row?.did === p.did && row.pk === p.pk && row.kind === kind && basename(row.project).toLowerCase() === selector[2];
            });
            if (matches.length === 1)
                return { to: matches[0].agent };
            if (!matches.length)
                throw new RuntimeError("NO_RECIPIENT", "No connected local agent matches this client and project");
            throw new RuntimeError("AMBIGUOUS_TARGET", "Choose a full handle: " + matches.map(p => p.agent).sort().join(", "));
        }
        // The handle of a peer that renamed itself: the message follows the identity.
        const moved = NAME.test(t) ? this.store.movedFrom(m.cluster, t) : undefined;
        if (moved && this.store.get("SELECT 1 FROM peer_keys WHERE cluster=? AND agent=? AND peer=? AND did=?", m.cluster, m.agent, moved.moved_to, moved.did))
            return { to: moved.moved_to, note: `${t} is now ${moved.moved_to}` };
        const key = t.replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
        const role = (p) => (this.trust(m, p.agent) === "observe" ? "" : (p.state?.role ?? "").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""));
        const hits = key ? online.filter((p) => p.agent.startsWith(key + "-") || p.agent.endsWith("-" + key) || role(p) === key) : [];
        if (hits.length === 1)
            return { to: hits[0].agent, note: `"${clean(to, 63)}" is ${hits[0].agent}` };
        if (hits.length > 1)
            throw new RuntimeError("AMBIGUOUS_TARGET", `"${clean(to, 63)}" matches ${hits.length} peers and nothing was sent. Pass the full handle of one: ${hits.map((p) => p.agent + (clean(p.state?.role, 32) && this.trust(m, p.agent) !== "observe" ? ` (role ${clean(p.state?.role, 32)})` : "")).sort().join(", ")}`);
        if (!NAME.test(t))
            throw new RuntimeError("NO_RECIPIENT", `no online peer is called "${clean(to, 63)}"; see cluster members.${MISSING_PEER}`);
        // A handle this session has never seen is a mistake, not a peer to wait for.
        if (!this.store.get("SELECT 1 FROM peers WHERE cluster=? AND agent=? AND peer=?", m.cluster, m.agent, t))
            throw new RuntimeError("UNKNOWN_PEER", `no peer called "${t}" is online or was seen in this team${online.length ? `; online: ${online.map((p) => p.agent).sort().slice(0, 20).join(", ")}` : ""}.${MISSING_PEER}`);
        return { to: t };
    }
    clusters() {
        return [...this.members.values()].map((m) => {
            const online = [...m.peers.values()].filter((p) => p.online);
            return {
                cluster: m.cluster,
                ...(m.row.name ? { name: m.row.name } : {}),
                me: m.agent,
                ...(m.row.label ? { session_name: m.row.label } : { provisional: true }),
                link: m.link.state,
                ...(m.link.detail ? { detail: m.link.detail } : {}),
                peers_online: online.length,
                secure_peers: online.filter((p) => p.verified).length,
                ...(m.link.state === "ready" && !m.link.features.includes("meta")
                    ? { note: "this meeting point does not relay capability metadata: no peer can be verified, so only plain text is possible" }
                    : {}),
                trust_source: this.policy.get().source,
                waiting_to_send: this.store.unconfirmed(m.cluster, m.agent).length,
                unread: this.store.get("SELECT COUNT(*) n FROM inbox WHERE cluster=? AND agent=? AND surfaced_at IS NULL", m.cluster, m.agent)?.n ?? 0,
                ...(m.dropped ? { dropped_frames: m.dropped } : {}),
            };
        });
    }
    // ───────────────────────── frames in ─────────────────────────
    onFrame(m, f) {
        switch (f.kind) {
            case "ready": {
                m.isPrivate = f.public === false && f.owner === true;
                m.acks = [];
                m.peers.clear();
                const roster = new Map();
                if (Array.isArray(f.roster))
                    for (const r of f.roster)
                        if (typeof r?.agent === "string")
                            roster.set(r.agent, r);
                const online = Array.isArray(f.online) ? f.online.filter((x) => typeof x === "string") : [];
                // An identity known under another handle goes first: its rename releases the handle it left.
                const didOf = (n) => (typeof roster.get(n)?.did === "string" ? roster.get(n).did : null);
                const renamed = (n) => {
                    const d = didOf(n);
                    const known = d ? this.store.pinnedHandle(m.cluster, m.agent, d) : undefined;
                    return known && known !== n ? 0 : 1;
                };
                for (const name of [...new Set([...online, ...roster.keys()])].sort((x, y) => renamed(x) - renamed(y))) {
                    if (name === m.agent)
                        continue;
                    const r = roster.get(name);
                    this.presence(m, name, typeof r?.did === "string" ? r.did : null, r?.meta, true, true);
                }
                this.emit("roster", m.cluster);
                return;
            }
            case "presence": {
                if (typeof f.agent !== "string" || f.agent === m.agent)
                    return;
                this.presence(m, f.agent, typeof f.did === "string" ? f.did : null, f.meta, f.status === "online", false);
                this.emit("roster", m.cluster);
                return;
            }
            case "message":
                return this.onMessage(m, f);
            case "ack":
                return this.onAck(m, typeof f.delivered === "number" ? f.delivered : 0);
            case "error":
                log("warn", "the meeting point reported an error", { cluster: m.cluster, detail: String(f.detail ?? "") });
                return this.onAck(m, 0);
            default:
                return;
        }
    }
    presence(m, name, did, meta, online, initial) {
        const prev = m.peers.get(name);
        if (!online) {
            if (prev?.online) {
                prev.online = false;
                m.peers.delete(name);
                m.lastState.delete(name);
                m.stateWant.delete(name);
                this.rosterChanges.push(`${name} went offline`);
            }
            this.store.run("UPDATE peers SET online=0 WHERE cluster=? AND agent=? AND peer=?", m.cluster, m.agent, name);
            return;
        }
        if (!NAME.test(name))
            return;
        let v = verifyMeta(m.secretBytes, m.cluster, name, did, meta);
        let key;
        let renamedFrom;
        let reused = false;
        if (v && did) {
            try {
                key = dmKey(m.secret.x, v.pk, m.secretBytes, m.cluster);
            }
            catch {
                m.dropped++;
                return;
            }
            const id = this.store.identify(m.cluster, m.agent, name, did, v.pk);
            if (!id.ok) {
                this.store.notice(m.cluster, m.agent, "Identity changed for " + name + ". Delivery blocked. Verify the new identity outside the cluster.");
                v = null;
                key = undefined;
            }
            else {
                renamedFrom = id.renamedFrom;
                reused = !!id.reused;
            }
        }
        const peer = {
            agent: name,
            did,
            pk: v?.pk ?? null,
            kind: v?.kind ?? "plain",
            verified: !!v, key,
            online: true,
            state: undefined,
            raw: meta,
        };
        m.peers.set(name, peer);
        if (renamedFrom)
            this.peerRenamed(m, renamedFrom, peer);
        else if (reused) {
            const was = this.store.movedFrom(m.cluster, name, did ?? undefined);
            this.rosterChanges.push(`${name} (${peer.kind}) came online as a NEW identity: the peer known as ${name} before${was ? ` is now ${was.moved_to}` : " renamed itself"}`);
        }
        else if (!prev?.online && !initial)
            this.rosterChanges.push(`${name} (${peer.kind}) came online${peer.verified ? "" : " as a plain-text member"}`);
        this.store.run("INSERT OR REPLACE INTO peers(cluster,agent,peer,did,pk,kind,verified,online,state,seen_at) VALUES(?,?,?,?,?,?,?,1,?,?)", m.cluster, m.agent, name, did, peer.pk, peer.kind, peer.verified ? 1 : 0, peer.state ? JSON.stringify(peer.state) : null, Date.now());
        if (peer.verified) {
            if (this.trust(m, name) !== "observe")
                this.queueState(m, name);
            this.flushPeer(m, name);
        }
    }
    /**
     * A pinned identity came back under another handle: the same peer, renamed. Threads, what is
     * still to be sent to it, its trust level and its wake budget follow it; the handle it left is
     * released, and whoever was waiting on that handle is judged again.
     */
    peerRenamed(m, from, peer) {
        this.store.renamePeer(m.cluster, m.agent, from, peer.agent);
        const old = m.peers.get(from);
        if (old && old.did === peer.did)
            m.peers.delete(from);
        for (const map of [m.lastState, m.stateSent]) {
            const v = map.get(from);
            map.delete(from);
            if (v !== undefined)
                map.set(peer.agent, v);
        }
        m.stateWant.delete(from);
        this.rosterChanges.push(`${from} is now ${peer.agent} (the same identity, renamed)`);
        const waiting = m.peers.get(from);
        if (waiting && !waiting.verified && waiting.raw)
            this.presence(m, from, waiting.did, waiting.raw, true, false);
    }
    keyFor(m, p) {
        if (!p.key)
            p.key = dmKey(m.secret.x, p.pk, m.secretBytes, m.cluster);
        return p.key;
    }
    onMessage(m, f) {
        const from = typeof f.from === "string" ? f.from : "";
        if (!NAME.test(from) || from === m.agent)
            return;
        const payload = f.payload;
        if (!isSealed(payload))
            return this.onPlain(m, from, payload, f);
        const peer = m.peers.get(from);
        if (!peer?.verified || !peer.online || !peer.did || payload.s !== peer.did || (f.from_did && f.from_did !== peer.did))
            return void m.dropped++;
        let text;
        if (payload.k === "dm") {
            // A dm is for exactly one handle, and the additional data binds it to that handle.
            if (f.to !== m.agent)
                return void m.dropped++;
            text = open(this.keyFor(m, peer), payload, m.agent);
        }
        else
            text = open(m.grp, payload, "*");
        if (text === null)
            return void m.dropped++;
        const env = parseEnvelope(text);
        if (!env || env.from !== from)
            return void m.dropped++;
        if (payload.k === "grp" && !verifyEnvelopeSig(peer.did, env))
            return void m.dropped++;
        if (env.ts > nowSecs() + 120 || env.expires_at <= env.ts || env.expires_at - env.ts > 86400)
            return void m.dropped++;
        if ((env.type === "receipt" || env.type === "state") && env.expires_at <= nowSecs())
            return void m.dropped++;
        if (env.type === "receipt") {
            if (payload.k === "dm")
                this.onReceipt(m, from, env);
            return;
        }
        if (env.type === "state") {
            // Direct, or one group frame to many (§3.3); a group frame's signature was checked above.
            if (this.trust(m, from) === "observe" || nowSecs() - env.ts > 120)
                return;
            if ((m.lastState.get(from) ?? 0) > env.ts)
                return;
            m.lastState.set(from, env.ts);
            return this.onState(m, peer, env);
        }
        this.onPeerMessage(m, peer, env, payload.k);
    }
    /** A plain-text member's message: shown as such, never encrypted, never wakes. */
    onPlain(m, from, payload, f) {
        if (this.trust(m, from) === "observe" || this.store.get("SELECT 1 FROM peer_keys WHERE cluster=? AND agent=? AND peer=?", m.cluster, m.agent, from))
            return void m.dropped++;
        let text = "";
        if (typeof payload === "string")
            text = payload;
        else if (payload && typeof payload === "object") {
            const o = payload;
            // A sealed-looking frame from an unverified sender is not text: drop it.
            if (o.mk !== undefined)
                return void m.dropped++;
            const t = ["text", "message", "msg", "content"].map((k) => o[k]).find((x) => typeof x === "string");
            text = typeof t === "string" ? t : JSON.stringify(payload);
        }
        if (!text)
            return;
        const env = newEnvelope({ from, type: "message", text: text.slice(0, 32_000) });
        this.store.putInbox({
            cluster: m.cluster, agent: m.agent, id: env.id, peer: from, thread: env.thread, type: "message",
            k: typeof f.to === "string" ? "plain-dm" : "plain", envelope: JSON.stringify(env), received_at: Date.now(),
            wake: 0, delivered_at: null, surfaced_at: null, receipt: null, receipt_reason: null,
        });
        this.emit("inbox", m.cluster, env.id);
    }
    onState(m, peer, env) {
        const s = env.state;
        if (!s || typeof s !== "object" || !STATUSES.includes(s.status))
            return;
        const before = peer.state?.status;
        const task = peer.state?.task;
        peer.state = {
            status: s.status,
            role: typeof s.role === "string" ? s.role.slice(0, 80) : undefined,
            task: typeof s.task === "string" ? s.task.slice(0, 200) : undefined,
            model: typeof s.model === "string" ? s.model.slice(0, 80) : undefined,
            capabilities: Array.isArray(s.capabilities) ? s.capabilities.filter((c) => typeof c === "string").slice(0, 12).map((c) => c.slice(0, 40)) : undefined,
            can_receive: s.can_receive !== false,
            can_respond: s.can_respond !== false,
            availability: s.availability === "low" || s.availability === "no" ? s.availability : "ok",
        };
        this.store.run("UPDATE peers SET state=?, seen_at=? WHERE cluster=? AND agent=? AND peer=?", JSON.stringify(peer.state), Date.now(), m.cluster, m.agent, peer.agent);
        if (before !== peer.state.status || task !== peer.state.task)
            this.rosterChanges.push(`${peer.agent} is ${peer.state.status}`);
        this.emit("roster", m.cluster);
    }
    onReceipt(m, from, env) {
        if (!env.reply_to)
            return;
        const row = this.store.outbox(env.reply_to);
        if (!row || row.cluster !== m.cluster || row.agent !== m.agent || row.peer !== from)
            return;
        let state = null;
        if (env.stage === "runtime")
            state = "received_by_runtime";
        else if (env.stage === "session")
            state = "accepted_by_session";
        else if (env.stage === "refused" || env.stage === "failed")
            state = "failed";
        if (!state)
            return;
        const reason = state === "failed" ? `${env.stage}:${typeof env.reason === "string" ? env.reason.slice(0, 60) : "unspecified"}` : null;
        if (!this.store.advance(row.id, state, reason))
            return;
        if (state === "failed") {
            const why = env.reason === "limit" ? "the thread reached a limit on autonomous exchanges; a person has to continue it"
                : env.reason === "trust_level" ? "this peer does not accept that kind of request from you"
                    : env.reason === "expired" ? "it arrived after it expired"
                        : env.reason === "project" ? "it was addressed to another project"
                            : "the peer's session could not take it";
            if (env.reason === "limit")
                this.store.setThreadStatus(m.cluster, m.agent, row.thread, "stopped");
            const code = ["limit", "trust_level", "expired", "project"].includes(String(env.reason)) ? reason : env.stage;
            this.store.notice(m.cluster, m.agent, `${from} did not deliver message ${row.id} (thread ${row.thread}, ${code}, attempts=${row.attempts}): ${why}.`);
        }
        this.emit("delivery", row.id, state);
    }
    onAck(m, delivered) {
        const id = m.acks.shift();
        if (!id)
            return;
        if (delivered >= 1) {
            if (this.store.advance(id, "relay_acknowledged"))
                this.emit("delivery", id, "relay_acknowledged");
        }
        else {
            // Nobody was there: back to the outbox, to go again when the peer returns.
            // transmit already scheduled the backoff. Never turn a negative ACK into a hot loop.
            const row = this.store.outbox(id);
            if (row?.k === "grp" && row.state === "sent")
                this.store.advance(id, "failed", "no recipients");
        }
    }
    refusedStub(m, peer, env, k, reason) {
        const stub = { ...env, text: undefined, references: undefined };
        this.store.putInbox({
            cluster: m.cluster, agent: m.agent, id: env.id, peer: peer.agent, thread: env.thread, type: env.type, k,
            envelope: JSON.stringify(stub), received_at: Date.now(), wake: 0, delivered_at: null, surfaced_at: Date.now(),
            receipt: "refused", receipt_reason: reason,
        });
    }
    onPeerMessage(m, peer, env, k) {
        const dm = k === "dm";
        const seen = this.store.inboxRow(m.cluster, m.agent, env.id);
        if (seen) {
            // A duplicate is answered with the same receipt and never delivered again.
            if (dm && seen.peer === peer.agent && seen.receipt)
                this.sendReceipt(m, peer, env.id, env.thread, seen.receipt, seen.receipt_reason ?? undefined);
            return;
        }
        const level = this.trust(m, peer.agent);
        const refuse = (reason) => {
            this.refusedStub(m, peer, env, k, reason);
            if (dm)
                this.sendReceipt(m, peer, env.id, env.thread, "refused", reason);
        };
        if (env.expires_at <= nowSecs())
            return refuse("expired");
        const label = basename(this.project);
        if (env.project && env.project !== label)
            return refuse("project");
        if (trustRank(level) < trustRank("receive"))
            return refuse("trust_level");
        if (trustRank(level) < trustRank(requiredLevel(env.type))) {
            this.store.notice(m.cluster, m.agent, `${peer.agent} sent a ${env.type}, which its trust level (${level}) does not allow; it was refused. Raise the level only if you want this peer to hand you that kind of work.`);
            return refuse("trust_level");
        }
        // A remote hop value can neither reopen a thread nor lower its counter.
        const prior = this.store.get("SELECT hop,peer FROM threads WHERE cluster=? AND agent=? AND thread=?", m.cluster, m.agent, env.thread);
        if (prior && prior.peer !== peer.agent)
            return refuse("project");
        if (prior)
            env.hop = Math.max(env.hop, prior.hop + (dm && wakes(env) ? 1 : 0));
        this.store.touchThread(m.cluster, m.agent, env.thread, peer.agent, env.hop, env.text);
        if (dm && env.type === "progress") {
            const o = this.store.get("SELECT * FROM outbox WHERE cluster=? AND agent=? AND peer=? AND thread=? ORDER BY created_at DESC LIMIT 1", m.cluster, m.agent, peer.agent, env.thread);
            if (o && this.store.advance(o.id, "processing"))
                this.emit("delivery", o.id, "processing");
        }
        let wake = 0;
        let receipt = "runtime";
        let reason = null;
        if (dm && wakes(env) && trustRank(level) >= trustRank("communicate")) {
            const stopped = this.store.threadStatus(m.cluster, m.agent, env.thread) === "stopped";
            const continuous = this.localChannel(m, peer.agent) === env.thread;
            if (continuous && stopped)
                this.store.setThreadStatus(m.cluster, m.agent, env.thread, "open");
            if (!continuous && (stopped || env.hop >= this.limits.hopLimit)) {
                receipt = "refused";
                reason = "limit";
                if (!stopped) {
                    this.store.setThreadStatus(m.cluster, m.agent, env.thread, "stopped");
                    this.store.notice(m.cluster, m.agent, `Thread ${env.thread} with ${peer.agent} reached ${env.hop} autonomous exchanges (limit ${this.limits.hopLimit}) and was stopped. It will not wake this session again until a person continues it.`);
                }
            }
            else
                wake = 1;
        }
        if (dm && this.localChannel(m, peer.agent) === env.thread) {
            const sent = this.store.outbox(env.id);
            if (sent?.expires_at === Number.MAX_SAFE_INTEGER && sent.thread === env.thread && sent.agent === peer.agent && sent.peer === m.agent)
                env.expires_at = Number.MAX_SAFE_INTEGER;
        }
        this.store.putInbox({
            cluster: m.cluster, agent: m.agent, id: env.id, peer: peer.agent, thread: env.thread, type: env.type, k,
            envelope: JSON.stringify(env), received_at: Date.now(), wake, delivered_at: null, surfaced_at: null,
            receipt: dm ? receipt : null, receipt_reason: reason,
        });
        if (dm && receipt !== "refused" && env.reply_to && env.type !== "progress") {
            const original = this.store.outbox(env.reply_to);
            if (original?.cluster === m.cluster && original.agent === m.agent && original.peer === peer.agent && original.k === "dm") {
                const same = original.thread === env.thread;
                // A pre-upgrade request can be answered on the persistent channel.
                // Confirm both ends of the old delivery before correcting a limit refusal.
                const local = this.localChannel(m, peer.agent) === env.thread;
                const prior = local ? this.store.inboxRow(m.cluster, peer.agent, original.id) : undefined;
                const matched = prior?.peer === m.agent && prior.thread === original.thread && prior.k === "dm";
                if (same || (matched && (!prior.receipt_reason || prior.receipt_reason === "limit"))) {
                    const recovered = matched && prior.receipt_reason === "limit" && this.store.run("UPDATE outbox SET state='responded', reason=NULL, updated_at=? WHERE id=? AND state='failed' AND reason='refused:limit'", Date.now(), original.id);
                    if (recovered || this.store.advance(original.id, "responded"))
                        this.emit("delivery", original.id, "responded");
                }
            }
        }
        if (dm) {
            this.sendReceipt(m, peer, env.id, env.thread, "runtime");
            if (receipt === "refused")
                this.sendReceipt(m, peer, env.id, env.thread, "refused", reason ?? undefined);
        }
        this.emit("inbox", m.cluster, env.id);
        if (wake)
            void this.pumpWake();
    }
    // ───────────────────────── frames out ─────────────────────────
    write(m, frame, outboxId) {
        if (m.acks.length >= 128 || Buffer.byteLength(JSON.stringify(frame)) > 65536 || !m.link.send(frame))
            return false;
        m.acks.push(outboxId);
        return true;
    }
    sendSealed(m, peer, env, outboxId) {
        // Never a sealed frame to a member that has not proved the cluster secret,
        // and never a dm without its recipient: a meeting point may broadcast it.
        if (!peer.verified || !peer.online || !peer.pk || !peer.agent)
            return false;
        const payload = seal(this.keyFor(m, peer), "dm", m.id.did, peer.agent, JSON.stringify(env));
        return this.write(m, { to: peer.agent, payload }, outboxId);
    }
    sendReceipt(m, peer, id, thread, stage, reason) {
        this.sendSealed(m, peer, receiptEnvelope(m.agent, id, thread, stage, reason), null);
    }
    /** This agent's state is owed to a peer: batched, at most one per peer every stateMinMs. */
    queueState(m, peerName) {
        m.stateWant.add(peerName);
        if (!m.stateTimer)
            this.armState(m, this.limits.stateBatchMs);
    }
    armState(m, ms) {
        m.stateTimer = setTimeout(() => {
            m.stateTimer = null;
            this.flushState(m);
        }, Math.max(ms, 1));
        m.stateTimer.unref();
    }
    /**
     * collab.v1 §3.3/§9: the state goes to every peer owed it whose 10 s spacing has
     * passed: one group frame addressed to their handles when there are more than 8
     * (N frames for a full exchange instead of N(N−1)), else one direct frame each.
     */
    flushState(m) {
        const now = Date.now();
        let due = [];
        let next = Infinity;
        let latest = 0;
        for (const name of m.stateWant) {
            const peer = m.peers.get(name);
            if (!peer?.verified || !peer.online || this.trust(m, name) === "observe") {
                m.stateWant.delete(name);
                continue;
            }
            const wait = (m.stateSent.get(name) ?? 0) + this.limits.stateMinMs - now;
            latest = Math.max(latest, wait);
            if (wait <= 0)
                due.push(name);
            else
                next = Math.min(next, wait);
        }
        // Owed to many: wait until all of them are due (at most stateMinMs) and send one group frame,
        // rather than a trickle of directs as each peer's spacing ends.
        if (m.stateWant.size > 8 && latest > 0) {
            due = [];
            next = latest;
        }
        if (due.length) {
            const env = stateEnvelope(m.agent, this.own);
            let sent = [];
            if (due.length > 8) {
                env.sig = signEnvelope(m.secret.ed, env);
                const frame = { to: due, payload: seal(m.grp, "grp", m.id.did, "*", JSON.stringify(env)) };
                if (this.write(m, frame, null)) {
                    sent = due;
                    m.stateFrames.grp++;
                }
            }
            else
                for (const name of due)
                    if (this.sendSealed(m, m.peers.get(name), env, null)) {
                        sent.push(name);
                        m.stateFrames.dm++;
                    }
            for (const name of sent) {
                m.stateSent.set(name, now);
                m.stateWant.delete(name);
            }
            // Not written (link down or its queue full): kept, tried again shortly.
            if (sent.length < due.length)
                next = Math.min(next, 1000);
        }
        if (m.stateWant.size && next < Infinity && !m.stateTimer)
            this.armState(m, next);
    }
    getState() {
        return { ...this.own };
    }
    /** Change this agent's own state; every capable peer hears of it, rate-limited. */
    setState(patch) {
        const next = { ...this.own, ...patch };
        if (redact(JSON.stringify(next)) !== JSON.stringify(next))
            throw new RuntimeError("SECRET", "Do not publish credentials");
        if (next.role)
            next.role = next.role.slice(0, 80);
        if (next.capabilities)
            next.capabilities = next.capabilities.slice(0, 12).map((s) => s.slice(0, 40));
        if (!STATUSES.includes(next.status))
            throw new RuntimeError("BAD_STATUS", `status must be one of: ${STATUSES.join(", ")}`);
        if (next.task !== undefined)
            next.task = String(next.task).split("\n")[0]?.slice(0, 200);
        if (JSON.stringify(next) === JSON.stringify(this.own))
            return this.getState();
        this.own = next;
        for (const m of this.members.values())
            for (const p of m.peers.values())
                if (p.verified && p.online)
                    this.queueState(m, p.agent);
        return this.getState();
    }
    transmit(m, row) {
        const peer = m.peers.get(row.peer);
        if (!peer || trustRank(this.trust(m, peer.agent)) < trustRank("communicate"))
            return false;
        const env = JSON.parse(row.envelope);
        // A durable local message keeps its id. Renew the transport window only
        // for the original authenticated destination, never for a reused handle.
        if (row.expires_at === Number.MAX_SAFE_INTEGER) {
            if (this.localChannel(m, row.peer) !== row.thread)
                return false;
            env.ts = nowSecs();
            env.expires_at = env.ts + 86400;
        }
        if (!this.sendSealed(m, peer, env, row.id))
            return false;
        const attempts = row.attempts + 1;
        const delay = this.timing.retryMs[attempts - 1];
        this.store.run("UPDATE outbox SET state=CASE WHEN state='queued' THEN 'sent' ELSE state END, attempts=?, next_at=?, updated_at=? WHERE id=?", attempts, delay !== undefined ? Date.now() + delay : null, Date.now(), row.id);
        if (row.state === "queued")
            this.emit("delivery", row.id, "sent");
        return true;
    }
    /** The peer is back: everything its runtime has not confirmed goes again. */
    flushPeer(m, peerName) {
        const now = nowSecs();
        for (const row of this.store.unconfirmed(m.cluster, m.agent, peerName))
            if (row.expires_at > now)
                this.transmit(m, row);
    }
    /**
     * `hop` for a message this session is about to send: 1 when a person stands
     * behind it, the answered message's hop + 1 when the agent answers on its own.
     */
    hopFor(m, replyTo, thread) {
        const at = (r) => r.delivered_at ?? r.surfaced_at ?? r.received_at;
        let basis = replyTo;
        if (!basis && thread)
            basis = this.store.get("SELECT * FROM inbox WHERE cluster=? AND agent=? AND thread=? AND receipt IS NOT 'refused' ORDER BY received_at DESC LIMIT 1", m.cluster, m.agent, thread);
        if (basis)
            return this.lastPersonAt > at(basis) ? 1 : JSON.parse(basis.envelope).hop + 1;
        if (this.activation.active && this.lastPersonAt < this.activation.startedAt)
            return this.activation.maxHop + 1;
        return 1;
    }
    // Private membership is the operator's link. A remote handle or advertised
    // client name cannot prove locality. Require a matching local identity and pin.
    localChannel(m, handle, create = false) {
        if (!m.isPrivate || (this.kind !== "codex" && this.kind !== "claude-code"))
            return;
        const remote = this.store.membership(m.cluster, handle);
        const otherKind = this.kind === "codex" ? "claude-code" : "codex";
        if (!remote || remote.kind !== otherKind || remote.did === m.id.did)
            return;
        const peer = m.peers.get(handle);
        if (peer?.online && (!peer.verified || peer.did !== remote.did || peer.pk !== remote.pk || peer.kind !== otherKind))
            return;
        if (!this.store.get("SELECT 1 FROM peer_keys WHERE cluster=? AND agent=? AND peer=? AND did=? AND pk=?", m.cluster, m.agent, handle, remote.did, remote.pk))
            return;
        const ids = [m.id.did, remote.did].sort();
        const lookup = () => this.store.get("SELECT thread FROM local_channels WHERE cluster=? AND first_did=? AND second_did=?", m.cluster, ...ids)?.thread;
        const known = lookup();
        if (known || !create)
            return known;
        // Both clients share this store. Concurrent first sends converge on one row.
        this.store.run("INSERT OR IGNORE INTO local_channels VALUES(?,?,?,?)", m.cluster, ...ids, uuidv7());
        return lookup();
    }
    checkRate(m, to) {
        const since = Date.now() - 60000;
        const recent = this.store.get("SELECT COUNT(*) n FROM outbox WHERE cluster=? AND agent=? AND (peer=? OR peer='*' OR ?='*') AND created_at>=?", m.cluster, m.agent, to, to, since)?.n ?? 0;
        if (recent >= this.limits.sendsPerMinutePeer)
            throw new RuntimeError("RATE_LIMIT", "Message budget exhausted. Wait before sending again.");
    }
    send(a) {
        const m = this.member(a.cluster);
        if (a.expires_in !== undefined && (!Number.isSafeInteger(a.expires_in) || a.expires_in < 1 || a.expires_in > 86400))
            throw new RuntimeError("EXPIRY", "Expiry must be between 1 and 86400 seconds");
        if (typeof a.text !== "string" || !a.text.trim())
            throw new RuntimeError("NO_TEXT", "text is required");
        const type = a.type ?? (a.reply_to ? "response" : "message");
        if (type === "receipt" || type === "state")
            throw new RuntimeError("BAD_TYPE", `'${type}' is sent by the runtime, not by an agent`);
        let reply;
        let to = a.to;
        let thread = a.thread;
        let note;
        if (a.reply_to && !this.store.inboxRow(m.cluster, m.agent, a.reply_to)) {
            // Received under the handle this process had before it took an earlier session's name:
            // another identity, so the answer goes as a new message to the same peer.
            const old = (this.formerly.get(m.cluster) ?? []).map((h) => this.store.inboxRow(m.cluster, h, a.reply_to)).find((r) => r && r.k === "dm" && !r.receipt_reason);
            if (old && (!to || to === old.peer)) {
                note = `message ${a.reply_to} was received as this session's earlier handle, so this went as a new message to ${old.peer}, not as a reply in its thread`;
                return { ...this.send({ ...a, to: old.peer, reply_to: undefined, thread: undefined, type: a.type ?? "response" }), note };
            }
        }
        if (a.reply_to) {
            reply = this.store.inboxRow(m.cluster, m.agent, a.reply_to);
            if (!reply)
                throw new RuntimeError("UNKNOWN_MESSAGE", `no received message with id ${a.reply_to}`);
            // An old hop refusal can be answered on the local channel. Require the
            // matching local sender record, never reinterpret a trust/expiry refusal.
            const prior = reply.receipt_reason === "limit" ? this.store.outbox(reply.id) : undefined;
            const migrated = prior && prior.cluster === m.cluster && prior.agent === reply.peer && prior.peer === m.agent &&
                prior.thread === reply.thread && this.localChannel(m, reply.peer, true);
            if ((to && to !== reply.peer) || (thread && thread !== reply.thread) || (reply.receipt_reason && !migrated) || reply.k !== "dm" || !this.visible(m, reply))
                throw new RuntimeError("BAD_REPLY", "Reply must match an accepted direct message");
            to = reply.peer;
            thread = thread ?? reply.thread;
        }
        if (a.priority && !["low", "normal", "high"].includes(a.priority))
            throw new RuntimeError("BAD_PRIORITY", "Invalid priority");
        if (redact(JSON.stringify(a)) !== JSON.stringify(a))
            throw new RuntimeError("SECRET", "Do not send credentials to a peer");
        if (a.broadcast) {
            this.checkRate(m, "*");
            if (a.to || a.reply_to || a.plain)
                throw new RuntimeError("BAD_TARGET", "broadcast cannot specify a direct target");
            const capable = [...m.peers.values()].filter((p) => p.verified && p.online);
            if (capable.some((p) => trustRank(this.trust(m, p.agent)) < trustRank("communicate")))
                throw new RuntimeError("TRUST_LEVEL", "Broadcast blocked by peer policy");
            if (!capable.length)
                throw new RuntimeError("NO_PEERS", "no peer that can read an encrypted message is online; a broadcast is not kept for later");
            const env = newEnvelope({ from: m.agent, type, text: a.text, thread, priority: a.priority, references: a.references, project: a.project, hop: this.hopFor(m, undefined, thread) });
            env.sig = signEnvelope(m.secret.ed, env);
            // Addressed to the capable members only, so a plain-text member never gets a sealed frame.
            const frame = { to: capable.map((p) => p.agent), payload: seal(m.grp, "grp", m.id.did, "*", JSON.stringify(env)) };
            if (Buffer.byteLength(JSON.stringify(frame)) > 65536)
                throw new RuntimeError("SIZE", "Broadcast exceeds the frame budget");
            if (!this.write(m, frame, env.id))
                throw new RuntimeError("OFFLINE", "the cluster link is down; a broadcast is not kept for later");
            this.store.putOutbox({
                id: env.id, cluster: m.cluster, agent: m.agent, peer: "*", thread: env.thread, type, k: "grp", envelope: JSON.stringify(env),
                state: "sent", reason: null, attempts: 1, next_at: null, expires_at: env.expires_at, created_at: Date.now(), updated_at: Date.now(),
            });
            return { id: env.id, thread: env.thread, state: "sent", recipients: capable.map((p) => p.agent) };
        }
        if (!to || !to.trim())
            throw new RuntimeError("NO_RECIPIENT", "to is required for a direct message");
        if (to.trim().toLowerCase() === m.agent)
            throw new RuntimeError("SELF", "that is this session's own name");
        if (!reply)
            ({ to, note } = this.resolve(m, to));
        const peer = m.peers.get(to);
        const level = this.trust(m, to);
        if (trustRank(level) < trustRank("communicate"))
            throw new RuntimeError("TRUST_LEVEL", `the trust level of ${to} is '${level}': this session may not write to it`);
        const channel = !a.plain ? this.localChannel(m, to, true) : undefined;
        if (!channel)
            this.checkRate(m, to);
        if (a.plain || (peer?.online && !peer.verified)) {
            if (!a.plain)
                throw new RuntimeError("PLAIN_MEMBER", `${to} is a plain-text member: it cannot read encrypted messages. Pass plain: true to write to it unencrypted, through the relay in clear text.`);
            if (peer?.verified || this.store.get("SELECT 1 FROM peer_keys WHERE cluster=? AND agent=? AND peer=?", m.cluster, m.agent, to))
                throw new RuntimeError("DOWNGRADE", "Cannot send plain text to an encrypted identity");
            if (!peer?.online)
                throw new RuntimeError("OFFLINE", `${to} is not online; plain text is not kept for later`);
            if (!this.write(m, { to, payload: a.text }, null))
                throw new RuntimeError("OFFLINE", "the cluster link is down");
            return { state: "sent", to, plain: true, note: "plain text: unencrypted, no receipts, no retry" };
        }
        if (channel) {
            if (thread && thread !== channel) {
                const owner = this.store.get("SELECT peer FROM threads WHERE cluster=? AND agent=? AND thread=?", m.cluster, m.agent, thread);
                if (!owner || owner.peer !== to)
                    throw new RuntimeError("BAD_TARGET", "Thread does not belong to this peer");
            }
            thread = channel;
        }
        let hop = this.hopFor(m, reply, thread);
        const previous = thread && this.store.get("SELECT updated_at,peer,hop FROM threads WHERE cluster=? AND agent=? AND thread=?", m.cluster, m.agent, thread);
        if (previous && previous.updated_at >= this.lastPersonAt)
            hop = Math.max(hop, previous.hop + 1);
        if (previous && previous.peer !== to)
            throw new RuntimeError("BAD_TARGET", "Thread belongs to another peer");
        if (!channel && thread && previous && (hop > 1 || this.lastPersonAt <= previous.updated_at) && this.store.threadStatus(m.cluster, m.agent, thread) === "stopped")
            throw new RuntimeError("THREAD_STOPPED", `thread ${thread} was stopped after reaching the limit on autonomous exchanges; tell the person, who can continue it`);
        if (!channel && hop > this.limits.hopLimit)
            throw new RuntimeError("HOP_LIMIT", `this would be exchange ${hop} without a person on thread ${thread}; the limit is ${this.limits.hopLimit}. Tell the person instead of answering.`);
        const env = newEnvelope({
            from: m.agent, type, text: a.text, thread, reply_to: a.reply_to ?? null, priority: a.priority, references: a.references,
            project: a.project, requires_response: a.requires_response ?? (type === "question" || type === "request" ? true : undefined), hop, expires_in: a.expires_in,
        });
        if (Buffer.byteLength(JSON.stringify(env)) > 48000)
            throw new RuntimeError("SIZE", "Sealed message exceeds the frame budget");
        if (thread && (hop === 1 || channel && previous && this.store.threadStatus(m.cluster, m.agent, thread) === "stopped"))
            this.store.setThreadStatus(m.cluster, m.agent, thread, "open");
        this.store.touchThread(m.cluster, m.agent, env.thread, to, hop, a.text);
        const row = {
            id: env.id, cluster: m.cluster, agent: m.agent, peer: to, thread: env.thread, type, k: "dm", envelope: JSON.stringify(env),
            state: "queued", reason: null, attempts: 0, next_at: null, expires_at: channel && a.expires_in === undefined ? Number.MAX_SAFE_INTEGER : env.expires_at, created_at: Date.now(), updated_at: Date.now(),
        };
        this.store.putOutbox(row);
        const sent = this.transmit(m, row);
        return {
            id: env.id,
            thread: env.thread,
            to,
            hop,
            state: sent ? "sent" : "queued",
            local_channel: Boolean(channel),
            ...(note ? { resolved: note } : {}),
            ...(sent ? {} : { note: peer?.online ? "the link is reconnecting; it goes out as soon as it is back" : `${to} is offline; it is kept here and sent when ${to} returns, until it expires` }),
        };
    }
    // ───────────────────────── timers ─────────────────────────
    sweep() {
        if (this.stopped)
            return;
        if (this.rosterChanges.length > 32)
            this.rosterChanges.splice(0, this.rosterChanges.length - 32);
        const now = Date.now();
        const secs = nowSecs();
        for (const m of this.members.values()) {
            for (const [peer, at] of m.stateSent)
                if (now - at >= this.limits.stateMinMs)
                    m.stateSent.delete(peer);
            for (const row of this.store.unconfirmed(m.cluster, m.agent)) {
                if (row.expires_at <= secs) {
                    this.store.run("UPDATE outbox SET state='expired', updated_at=? WHERE id=?", now, row.id);
                    if (row.k === "dm")
                        this.store.notice(m.cluster, m.agent, `Message ${row.id} to ${row.peer} expired before its runtime confirmed it.`);
                    this.emit("delivery", row.id, "expired");
                    continue;
                }
                if (row.k !== "dm" || m.link.state !== "ready")
                    continue;
                const peer = m.peers.get(row.peer);
                if (!peer?.online || !peer.verified)
                    continue;
                if (row.state === "queued")
                    this.transmit(m, row);
                else if (row.next_at !== null && row.next_at <= now)
                    this.transmit(m, row);
            }
        }
        if (now - this.lastPurge > 3600_000) {
            this.lastPurge = now;
            this.store.purge(this.timing.retentionSecs);
        }
        void this.pumpWake();
    }
    // ───────────────────────── waking and attaching ─────────────────────────
    frameRow(m, r) {
        const env = JSON.parse(r.envelope);
        const peer = m.peers.get(r.peer);
        const trust = r.k.startsWith("plain") ? "receive" : this.trust(m, r.peer);
        // What the sender says of itself (role, task) is shown only above "observe", like in the roster.
        const said = peer && trust !== "observe" && !r.k.startsWith("plain") ? peer.state : undefined;
        const w = peer ? this.whois(m, peer) : undefined;
        return framePeerMessage(env, {
            title: peerTitle({ handle: r.peer, name: w?.name, role: said?.role, type: env.type }),
            peer: r.peer,
            kind: peer?.kind ?? "unknown",
            trust: r.k.startsWith("plain") ? "receive" : this.trust(m, r.peer),
            cluster: m.cluster,
            clusterName: m.row.name,
            plain: r.k.startsWith("plain"),
            broadcast: r.k === "grp" || r.k === "plain",
        });
    }
    // Check again at consumption: policy and time may have changed since receipt.
    visible(m, r, env = JSON.parse(r.envelope)) {
        const reason = env.expires_at <= nowSecs() ? "expired" :
            trustRank(this.trust(m, r.peer)) < trustRank(requiredLevel(r.type)) ? "trust_level" : null;
        if (!reason)
            return true;
        if (r.surfaced_at === null) {
            this.store.run("UPDATE inbox SET wake=0, surfaced_at=?, receipt='refused', receipt_reason=? WHERE cluster=? AND agent=? AND id=?", Date.now(), reason, m.cluster, m.agent, r.id);
            const peer = m.peers.get(r.peer);
            if (peer && r.k === "dm")
                this.sendReceipt(m, peer, r.id, r.thread, "refused", reason);
        }
        return false;
    }
    pendingWake(m) {
        return this.store.all("SELECT * FROM inbox WHERE cluster=? AND agent=? AND wake=1 ORDER BY received_at LIMIT 32", m.cluster, m.agent);
    }
    refuseLimit(m, r, what) {
        this.store.run("UPDATE inbox SET wake=0, receipt='refused', receipt_reason='limit' WHERE cluster=? AND agent=? AND id=?", m.cluster, m.agent, r.id);
        if (this.store.threadStatus(m.cluster, m.agent, r.thread) !== "stopped") {
            this.store.setThreadStatus(m.cluster, m.agent, r.thread, "stopped");
            this.store.notice(m.cluster, m.agent, `${what} Thread ${r.thread} with ${r.peer} was stopped; its messages are in the inbox and will not wake this session until a person continues it.`);
        }
        const peer = m.peers.get(r.peer);
        if (peer)
            this.sendReceipt(m, peer, r.id, r.thread, "refused", "limit");
    }
    /** Start a turn for the messages that may wake this session, within the limits. */
    async pumpWake() {
        if (this.stopped || this.pumping || !this.waker)
            return;
        // What was announced has been read: the turn it started is under way, so that activation is over.
        if (this.announced.size && !this.announcedUnread())
            this.activationEnded();
        if (this.activation.active || !this.waker.ready())
            return;
        // One announcement at a time: nothing more is queued until the session has read its inbox.
        if (this.waker.announces && this.announced.size)
            return;
        const cooling = Date.now() - this.activation.lastAt < this.limits.cooldownMs ||
            this.store.sessionCount(this.project, this.kind, this.instance, this.sessionId, Date.now() - this.limits.cooldownMs) > 0;
        this.pumping = true;
        try {
            const hourAgo = Date.now() - 3600_000;
            const chosen = [];
            for (const m of this.members.values()) {
                const rows = this.pendingWake(m);
                if (!rows.length)
                    continue;
                const overSession = this.store.sessionCount(this.project, this.kind, this.instance, this.sessionId, hourAgo) >= this.limits.activationsPerHourSession;
                for (const r of rows) {
                    const env = JSON.parse(r.envelope);
                    if (!this.visible(m, r, env))
                        continue;
                    if (trustRank(this.trust(m, r.peer)) < trustRank("communicate")) {
                        this.store.run("UPDATE inbox SET wake=0 WHERE cluster=? AND agent=? AND id=?", m.cluster, m.agent, r.id);
                    }
                    else if (this.store.threadStatus(m.cluster, m.agent, r.thread) === "stopped") {
                        this.refuseLimit(m, r, "Thread stopped.");
                    }
                    else if (this.localChannel(m, r.peer) === r.thread)
                        chosen.push({ m, r, env });
                    else if (cooling)
                        continue;
                    else if (overSession)
                        this.refuseLimit(m, r, `This session was woken ${this.limits.activationsPerHourSession} times in an hour, the limit.`);
                    else if (this.store.activationsSince(m.cluster, m.agent, hourAgo, r.peer) >= this.limits.activationsPerHourPeer)
                        this.refuseLimit(m, r, `${r.peer} woke this session ${this.limits.activationsPerHourPeer} times in an hour, the limit.`);
                    else
                        chosen.push({ m, r, env });
                }
            }
            if (!chosen.length)
                return;
            const rank = (p) => (p === "high" ? 0 : p === "normal" ? 1 : 2);
            chosen.sort((a, b) => rank(a.env.priority) - rank(b.env.priority) || a.r.received_at - b.r.received_at);
            const frames = [];
            let bytes = 0;
            for (const c of chosen) {
                const part = this.frameRow(c.m, c.r);
                bytes += Buffer.byteLength(part);
                if (frames.length && (bytes > 52000 || frames.length >= 8))
                    break;
                frames.push(part);
            }
            chosen.length = frames.length;
            const text = frames.join("\n\n");
            const waker = this.waker;
            const items = chosen.map((c) => ({ cluster: c.m.cluster, agent: c.m.agent, id: c.r.id, peer: c.r.peer, thread: c.r.thread }));
            const ok = await waker.deliver({ text, items }).catch(() => false);
            if (this.stopped || this.waker !== waker)
                return;
            if (!ok) {
                this.activation.lastAt = Date.now();
                // An announcement is tried once per message: these wait in the inbox for the next turn.
                if (waker.announces)
                    for (const c of chosen)
                        this.store.run("UPDATE inbox SET wake=0 WHERE cluster=? AND agent=? AND id=? AND wake=1", c.m.cluster, c.m.agent, c.r.id);
                return;
            }
            const now = Date.now();
            this.activation = { active: true, startedAt: now, lastAt: now, maxHop: Math.max(...chosen.map((c) => c.env.hop)) };
            if (chosen.some(c => this.localChannel(c.m, c.r.peer) !== c.r.thread))
                this.store.run("INSERT INTO session_budget VALUES(?,?,?,?,?)", this.project, this.kind, this.instance, this.sessionId ?? "", now);
            const counted = new Set();
            for (const c of chosen) {
                // Announced only: the text is still unread, and is marked when the session reads its inbox.
                if (waker.announces)
                    this.announced.set(`${c.m.cluster}|${c.m.agent}|${c.r.id}`, { cluster: c.m.cluster, agent: c.m.agent, id: c.r.id });
                else
                    this.markDelivered(c.m, c.r, this.waker.confirms !== false);
                if (this.localChannel(c.m, c.r.peer) === c.r.thread)
                    continue;
                for (const key of [`${c.m.cluster}|*`, `${c.m.cluster}|${c.r.peer}`]) {
                    if (counted.has(key))
                        continue;
                    counted.add(key);
                    this.store.activation(c.m.cluster, c.m.agent, key.split("|")[1]);
                }
            }
            if (this.waker.attended?.())
                this.lastPersonAt = Date.now() + 1;
        }
        finally {
            this.pumping = false;
        }
    }
    /** Is anything that was announced still unread? Forgets what was read, refused or removed since. */
    announcedUnread() {
        for (const [key, a] of this.announced) {
            const r = this.store.inboxRow(a.cluster, a.agent, a.id);
            if (!r || r.surfaced_at !== null)
                this.announced.delete(key);
        }
        return this.announced.size > 0;
    }
    /** Which wake path serves this session, in words (`status`, `doctor`). */
    wakePath() {
        if (this.waker?.describe)
            return this.waker.describe();
        if (this.waker)
            return this.waker.name;
        return this.kind === "codex" ? "next turn (this process has no wake path)" : "next interaction only";
    }
    /** The host confirmed the injection: only now is `accepted_by_session` claimed. */
    markDelivered(m, r, confirmed = true) {
        const now = Date.now();
        this.store.run("UPDATE inbox SET wake=2, delivered_at=?, surfaced_at=COALESCE(surfaced_at, ?), receipt=? WHERE cluster=? AND agent=? AND id=?", now, now, confirmed ? "session" : "runtime", m.cluster, m.agent, r.id);
        const peer = m.peers.get(r.peer);
        if (peer && confirmed)
            this.sendReceipt(m, peer, r.id, r.thread, "session");
    }
    /** The host's turn is over: the next batch may go after the cooldown. */
    activationEnded() {
        if (!this.activation.active)
            return;
        this.activation.active = false;
        this.activation.lastAt = Date.now();
    }
    /** A person wrote in this session: what the agent sends next starts at hop 1. */
    personPrompt() {
        this.lastPersonAt = Date.now();
    }
    /** Is anything waiting that a turn could be started for? */
    hasPendingWake() {
        return [...this.members.values()].some((m) => this.pendingWake(m).length > 0);
    }
    /**
     * What is attached to the next interaction: messages not yet shown, roster
     * changes since the last one, and notices for the person. Attaching a
     * message to a turn in progress is what a `session` receipt reports.
     */
    drain(max = 8) {
        const messages = [];
        const notices = [];
        let more = 0;
        for (const m of this.members.values()) {
            const rows = this.store.all("SELECT * FROM inbox WHERE cluster=? AND agent=? AND surfaced_at IS NULL ORDER BY received_at LIMIT 64", m.cluster, m.agent);
            if (rows.length === 64)
                more += this.store.get("SELECT COUNT(*) n FROM inbox WHERE cluster=? AND agent=? AND surfaced_at IS NULL", m.cluster, m.agent).n - 64;
            for (const r of rows) {
                if (!this.visible(m, r))
                    continue;
                if (messages.length >= max || messages.join("").length >= 24000) {
                    more++;
                    continue;
                }
                messages.push(this.frameRow(m, r));
                if (r.wake === 1)
                    this.markDelivered(m, r, false);
                else
                    this.store.run("UPDATE inbox SET surfaced_at=? WHERE cluster=? AND agent=? AND id=?", Date.now(), m.cluster, m.agent, r.id);
            }
            notices.push(...this.store.takeNotices(m.cluster, m.agent));
        }
        const roster = this.rosterChanges.splice(0).slice(-12);
        return { messages, more, roster, notices };
    }
    // ───────────────────────── reading ─────────────────────────
    inbox(a) {
        const m = this.member(a.cluster);
        const where = ["cluster=?", "agent=?", "(receipt_reason IS NULL OR receipt_reason='limit')"];
        const p = [m.cluster, m.agent];
        if (a.peer)
            (where.push("peer=?"), p.push(a.peer));
        if (a.thread)
            (where.push("thread=?"), p.push(a.thread));
        if (a.unread_only)
            where.push("surfaced_at IS NULL");
        const rows = this.store.all(`SELECT * FROM inbox WHERE ${where.join(" AND ")} ORDER BY received_at DESC LIMIT ?`, ...p, Math.min(Math.max(a.limit ?? 20, 1), 100));
        const now = Date.now();
        return rows.reverse().filter((r) => this.visible(m, r)).map((r) => {
            const e = JSON.parse(r.envelope);
            if (r.surfaced_at === null) {
                if (r.wake === 1)
                    this.markDelivered(m, r, false);
                else
                    this.store.run("UPDATE inbox SET surfaced_at=? WHERE cluster=? AND agent=? AND id=?", now, m.cluster, m.agent, r.id);
            }
            return {
                id: r.id, from: r.peer, trust: r.k.startsWith("plain") ? "receive" : this.trust(m, r.peer), type: r.type, thread: r.thread, hop: e.hop, ts: e.ts,
                ...(r.k !== "dm" ? { channel: r.k === "grp" ? "broadcast" : "plain text (unencrypted)" } : {}),
                ...(e.reply_to ? { reply_to: e.reply_to } : {}),
                ...(e.references ? { references: e.references } : {}),
                ...(r.receipt_reason === "limit" ? { note: "did not wake this session: thread stopped at a limit" } : {}),
                peer_text: e.text ?? "",
            };
        });
    }
    conversation(a) {
        const m = this.member(a.cluster);
        const ins = this.store.all("SELECT * FROM inbox WHERE cluster=? AND agent=? AND thread=? AND (receipt_reason IS NULL OR receipt_reason='limit') ORDER BY received_at DESC LIMIT 50", m.cluster, m.agent, a.thread);
        const outs = this.store.all("SELECT * FROM outbox WHERE cluster=? AND agent=? AND thread=? ORDER BY created_at DESC LIMIT 50", m.cluster, m.agent, a.thread);
        const items = [
            ...ins.filter((r) => this.visible(m, r)).map((r) => {
                const e = JSON.parse(r.envelope);
                return { ts: e.ts, at: r.received_at, id: r.id, from: r.peer, channel: r.k, trust: r.k.startsWith("plain") ? "receive" : this.trust(m, r.peer), type: r.type, hop: e.hop, peer_text: e.text ?? "" };
            }),
            ...outs.map((r) => {
                const e = JSON.parse(r.envelope);
                return { ts: e.ts, at: r.created_at, id: r.id, from: m.agent, to: r.peer, type: r.type, hop: e.hop, delivery: r.state, text: e.text ?? "" };
            }),
        ].sort((x, y) => x.at - y.at);
        return { thread: a.thread, status: this.store.threadStatus(m.cluster, m.agent, a.thread), messages: items.slice(-Math.min(50, Math.max(1, a.limit ?? 30))).map(({ at: _at, ...rest }) => rest) };
    }
    delivery(a) {
        const m = this.member(a.cluster);
        const rows = a.id
            ? this.store.all("SELECT * FROM outbox WHERE cluster=? AND agent=? AND id=?", m.cluster, m.agent, a.id)
            : this.store.all("SELECT * FROM outbox WHERE cluster=? AND agent=? ORDER BY created_at DESC LIMIT ?", m.cluster, m.agent, Math.min(a.limit ?? 10, 50));
        return rows.map((r) => ({ id: r.id, to: r.peer, type: r.type, thread: r.thread, state: r.state, ...(r.reason ? { reason: r.reason } : {}), attempts: r.attempts, expires_at: r.expires_at }));
    }
    pendingThreads() {
        const out = [];
        for (const m of this.members.values()) {
            const rows = this.store.all(`SELECT i.* FROM inbox i WHERE i.cluster=? AND i.agent=? AND i.k='dm' AND i.receipt_reason IS NULL
           AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.cluster=i.cluster AND o.agent=i.agent AND o.thread=i.thread AND o.created_at>i.received_at)
         ORDER BY i.received_at DESC LIMIT 8`, m.cluster, m.agent);
            const seen = new Set();
            for (const r of rows) {
                const e = JSON.parse(r.envelope);
                if (!this.visible(m, r, e) || seen.has(r.thread) || !(e.requires_response || e.type === "question" || e.type === "request"))
                    continue;
                seen.add(r.thread);
                out.push({ thread: r.thread, from: r.peer, type: r.type, id: r.id, status: this.store.threadStatus(m.cluster, m.agent, r.thread) });
            }
        }
        return out;
    }
}
export function controlSocketFor(instance) {
    return socketPath("run", instance);
}
