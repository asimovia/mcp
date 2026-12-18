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
import { randomBytes } from "node:crypto";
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
import { Store } from "../store/db.js";
import { nowSecs, unb64u } from "../util/enc.js";
import { DEFAULT_LIMITS, DEFAULT_TIMING, DEFAULT_TRUST_PRIVATE, framePeerMessage, isTrustLevel, requiredLevel, trustRank, wakes, } from "./policy.js";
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
/** A handle: the only shape a peer name is accepted in, anywhere. */
export const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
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
        // Mode 3 never needs (or reads) a relay address.
        this.relay = this.transport === "direct" ? DIRECT : relayBase(o.relay);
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
            session_id: null,
            role,
            started_at: Date.now(),
        });
        const rows = this.store.memberships(this.project, this.kind);
        const primaries = rows.filter((r) => r.base_agent === r.agent);
        for (const p of primaries) {
            const row = this.takeIdentity(p, rows);
            if (row)
                this.connect(row);
        }
        this.sweeper = setInterval(() => this.sweep(), this.timing.sweepMs);
        this.sweeper.unref();
    }
    /**
     * One identity per live session. A second session of the same client in the
     * same project gets its own handle and keys (`name-2`), so the two never
     * share an inbox or a socket.
     */
    takeIdentity(primary, all) {
        const family = [primary, ...all.filter((r) => r.cluster === primary.cluster && r.base_agent === primary.agent && r.agent !== primary.agent)];
        for (const r of family)
            if (this.store.claim(r.cluster, r.agent, this.instance))
                return r;
        const base = getSecret(secretAccount(primary.cluster, primary.agent));
        if (!base)
            return null;
        for (let n = 2; n < 100; n++) {
            const agent = `${primary.agent.slice(0, 62 - String(n).length)}-${n}`;
            if (this.store.membership(primary.cluster, agent) || !this.store.claim(primary.cluster, agent, this.instance))
                continue;
            if (this.store.membership(primary.cluster, agent))
                continue;
            const id = generateIdentity();
            putSecret(secretAccount(primary.cluster, agent), { token: base.token, secret: base.secret, ed: id.secret.ed, x: id.secret.x });
            const row = { ...primary, agent, did: id.did, pk: id.pk, created_at: Date.now() };
            this.store.putMembership(row);
            return row;
        }
        return null;
    }
    connect(row) {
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
        if (transport === "direct")
            void this.directHub().ensure().finally(() => this.stopped || link.start());
        else if (transport === "daemon")
            this.dialDaemon(m);
        else
            link.start();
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
            row = { cluster, agent, base_agent: agent, project: this.project, kind: this.kind, relay, name, did: id.did, pk: id.pk, created_at: Date.now() };
            this.store.putMembership(row);
        }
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
        return { cluster: m.cluster, agent: m.agent };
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
    peersOf(cluster) {
        const m = this.member(cluster);
        return [...m.peers.values()]
            .filter((p) => p.online)
            .map((peer) => this.trust(m, peer.agent) === "observe" ? { ...peer, state: undefined } : peer)
            .map((p) => ({
            agent: p.agent,
            did: p.did,
            kind: p.kind,
            secure: p.verified,
            status: !p.verified ? "plain-text member" : (p.state?.status ?? "connected"),
            ...(p.state?.role ? { role: p.state.role } : {}),
            ...(p.state?.task ? { task: p.state.task } : {}),
            ...(p.state?.capabilities?.length ? { capabilities: p.state.capabilities } : {}),
            ...(p.state?.model ? { model: p.state.model } : {}),
            ...(p.state?.availability && p.state.availability !== "ok" ? { availability: p.state.availability } : {}),
            trust: this.trust(m, p.agent),
        }));
    }
    clusters() {
        return [...this.members.values()].map((m) => {
            const online = [...m.peers.values()].filter((p) => p.online);
            return {
                cluster: m.cluster,
                ...(m.row.name ? { name: m.row.name } : {}),
                me: m.agent,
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
                for (const name of new Set([...online, ...roster.keys()])) {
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
        if (v && did) {
            try {
                key = dmKey(m.secret.x, v.pk, m.secretBytes, m.cluster);
            }
            catch {
                m.dropped++;
                return;
            }
            if (!this.store.pin(m.cluster, m.agent, name, did, v.pk)) {
                this.store.notice(m.cluster, m.agent, "Identity changed for " + name + ". Delivery blocked. Verify the new identity outside the cluster.");
                v = null;
                key = undefined;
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
        };
        m.peers.set(name, peer);
        if (!prev?.online && !initial)
            this.rosterChanges.push(`${name} (${peer.kind}) came online${peer.verified ? "" : " as a plain-text member"}`);
        this.store.run("INSERT OR REPLACE INTO peers(cluster,agent,peer,did,pk,kind,verified,online,state,seen_at) VALUES(?,?,?,?,?,?,?,1,?,?)", m.cluster, m.agent, name, did, peer.pk, peer.kind, peer.verified ? 1 : 0, peer.state ? JSON.stringify(peer.state) : null, Date.now());
        if (peer.verified) {
            if (this.trust(m, name) !== "observe")
                this.queueState(m, name);
            this.flushPeer(m, name);
        }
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
            this.store.notice(m.cluster, m.agent, `${from} did not deliver message ${row.id} (thread ${row.thread}): ${why}.`);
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
        if (dm && env.reply_to && env.type !== "progress") {
            const o = this.store.outbox(env.reply_to);
            if (o && o.cluster === m.cluster && o.agent === m.agent && o.peer === peer.agent && o.thread === env.thread && this.store.advance(o.id, "responded"))
                this.emit("delivery", o.id, "responded");
        }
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
            if (env.hop >= this.limits.hopLimit || stopped) {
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
        this.store.putInbox({
            cluster: m.cluster, agent: m.agent, id: env.id, peer: peer.agent, thread: env.thread, type: env.type, k,
            envelope: JSON.stringify(env), received_at: Date.now(), wake, delivered_at: null, surfaced_at: null,
            receipt: dm ? receipt : null, receipt_reason: reason,
        });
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
        if (a.reply_to) {
            reply = this.store.inboxRow(m.cluster, m.agent, a.reply_to);
            if (!reply)
                throw new RuntimeError("UNKNOWN_MESSAGE", `no received message with id ${a.reply_to}`);
            if ((to && to !== reply.peer) || (thread && thread !== reply.thread) || reply.receipt_reason || reply.k !== "dm" || !this.visible(m, reply))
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
        if (!to || !NAME.test(to))
            throw new RuntimeError("NO_RECIPIENT", "to is required for a direct message");
        if (to === m.agent)
            throw new RuntimeError("SELF", "that is this session's own name");
        const peer = m.peers.get(to);
        const level = this.trust(m, to);
        if (trustRank(level) < trustRank("communicate"))
            throw new RuntimeError("TRUST_LEVEL", `the trust level of ${to} is '${level}': this session may not write to it`);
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
        let hop = this.hopFor(m, reply, thread);
        const previous = thread && this.store.get("SELECT updated_at,peer,hop FROM threads WHERE cluster=? AND agent=? AND thread=?", m.cluster, m.agent, thread);
        if (previous && previous.updated_at >= this.lastPersonAt)
            hop = Math.max(hop, previous.hop + 1);
        if (previous && previous.peer !== to)
            throw new RuntimeError("BAD_TARGET", "Thread belongs to another peer");
        if (thread && previous && (hop > 1 || this.lastPersonAt <= previous.updated_at) && this.store.threadStatus(m.cluster, m.agent, thread) === "stopped")
            throw new RuntimeError("THREAD_STOPPED", `thread ${thread} was stopped after reaching the limit on autonomous exchanges; tell the person, who can continue it`);
        if (hop > this.limits.hopLimit)
            throw new RuntimeError("HOP_LIMIT", `this would be exchange ${hop} without a person on thread ${thread}; the limit is ${this.limits.hopLimit}. Tell the person instead of answering.`);
        const env = newEnvelope({
            from: m.agent, type, text: a.text, thread, reply_to: a.reply_to ?? null, priority: a.priority, references: a.references,
            project: a.project, requires_response: a.requires_response ?? (type === "question" || type === "request" ? true : undefined), hop, expires_in: a.expires_in,
        });
        if (Buffer.byteLength(JSON.stringify(env)) > 48000)
            throw new RuntimeError("SIZE", "Sealed message exceeds the frame budget");
        if (hop === 1 && thread)
            this.store.setThreadStatus(m.cluster, m.agent, thread, "open");
        this.store.touchThread(m.cluster, m.agent, env.thread, to, hop, a.text);
        const row = {
            id: env.id, cluster: m.cluster, agent: m.agent, peer: to, thread: env.thread, type, k: "dm", envelope: JSON.stringify(env),
            state: "queued", reason: null, attempts: 0, next_at: null, expires_at: env.expires_at, created_at: Date.now(), updated_at: Date.now(),
        };
        this.store.putOutbox(row);
        const sent = this.transmit(m, row);
        return {
            id: env.id,
            thread: env.thread,
            to,
            hop,
            state: sent ? "sent" : "queued",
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
        return framePeerMessage(env, {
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
        if (this.store.sessionCount(this.project, this.kind, this.instance, this.sessionId, Date.now() - this.limits.cooldownMs) > 0)
            return;
        if (Date.now() - this.activation.lastAt < this.limits.cooldownMs)
            return; // the sweep comes back; arrivals meanwhile are batched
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
            this.store.run("INSERT INTO session_budget VALUES(?,?,?,?,?)", this.project, this.kind, this.instance, this.sessionId ?? "", now);
            const counted = new Set();
            for (const c of chosen) {
                // Announced only: the text is still unread, and is marked when the session reads its inbox.
                if (waker.announces)
                    this.announced.set(`${c.m.cluster}|${c.m.agent}|${c.r.id}`, { cluster: c.m.cluster, agent: c.m.agent, id: c.r.id });
                else
                    this.markDelivered(c.m, c.r, this.waker.confirms !== false);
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
