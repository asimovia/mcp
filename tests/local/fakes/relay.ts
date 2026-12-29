/**
 * An in-process fake of the cluster relay: the frames of the real one
 * (`ready`, `presence`, `message`, `ack`, `error`, all keyed by `kind`), the
 * `meta` passthrough, the `to` rules of collaboration.md §3.1.1, `delivered`
 * counted in sockets. It can also behave like a relay without `meta`.
 */

import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { accept, refuse, type WS } from "../../../src/local/net/ws.js";

interface Sock {
  replaced?: boolean;
  ws: WS;
  agent: string;
  did: string | null;
  meta: string | null;
}

export interface FakeRelayOptions {
  meta?: boolean;
  /** Require the join proof (collab.v1 AC-7) from members that present a DID. Default true. */
  proof?: boolean;
  /** Accepted clock skew of a proof, seconds. */
  proofWindowSecs?: number;
  /** How a replaced socket is told: the `closed` frame then close 4001 (the real relay), or the frame only (a close that never arrives). */
  replaceNotice?: "frame+close" | "frame-only";
  /** The relay's clock (tests move it to put a client out of the window). */
  now?: () => number;
}

/** A test's say on one join: refuse it (status + JSON body), or accept and close right after `ready`. */
export type JoinRule = { status: number; body: Record<string, unknown> } | "drop-after-ready" | undefined;

export { checkJoinProof } from "../../../src/local/net/hub.js";
import { checkJoinProof } from "../../../src/local/net/hub.js";

export class FakeRelay {
  server: Server;
  clusters = new Map<string, { token: string; socks: Set<Sock> }>();
  /** Every frame a member wrote, with its sender. */
  log: { from: string; frame: unknown; at?: number }[] = [];
  created = 0;
  /** Join attempts and their outcome, for assertions. */
  joins: { agent: string; result: string }[] = [];
  /** Every proof query value seen (to replay one in a test). */
  proofs: string[] = [];
  private meta: boolean;
  private proof: boolean;
  private window: number;
  now: () => number;
  replaceNotice: "frame+close" | "frame-only";
  private nonces = new Map<string, number>();
  /** Set by a test to refuse or cut joins (rate limits, flapping). */
  onJoin: ((agent: string) => JoinRule) | null = null;
  /** Upgrade attempts per agent, with their time (ms). */
  attempts: { agent: string; at: number }[] = [];

  constructor(o: FakeRelayOptions = {}) {
    this.meta = o.meta !== false;
    this.proof = o.proof !== false;
    this.window = o.proofWindowSecs ?? 120;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.replaceNotice = o.replaceNotice ?? "frame+close";
    this.server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/clusters") {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          const id = "c_" + randomBytes(10).toString("hex");
          const token = "ck_" + randomBytes(32).toString("hex");
          this.clusters.set(id, { token, socks: new Set() });
          this.created++;
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ cluster_id: id, token, admin_token: "ak_" + randomBytes(32).toString("hex"), name: JSON.parse(body || "{}").name }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    this.server.on("upgrade", (req, socket, head) => {
      const u = new URL(req.url ?? "/", "http://x");
      const m = /^\/v1\/clusters\/([^/]+)\/ws$/.exec(u.pathname);
      const c = m ? this.clusters.get(m[1] as string) : undefined;
      if (!c) return refuse(socket, 404, { error: "cluster_not_found" });
      if (u.searchParams.get("token") !== c.token) return refuse(socket, 401, { error: "invalid_cluster_token" });
      const agent = u.searchParams.get("agent") || "";
      if (!agent) return refuse(socket, 400, { error: "agent handle required" });
      this.attempts.push({ agent, at: Date.now() });
      const rule = this.onJoin?.(agent);
      if (rule && rule !== "drop-after-ready") return refuse(socket, rule.status, rule.body);
      const didRaw = u.searchParams.get("did") || "";
      const did = didRaw.startsWith("did:key:") ? didRaw : null;
      const metaRaw = this.meta ? u.searchParams.get("meta") : null;
      if (metaRaw) {
        try {
          const raw = Buffer.from(metaRaw, "base64url");
          if (raw.length > 512 || typeof JSON.parse(raw.toString("utf8")) !== "object") throw new Error();
        } catch {
          return refuse(socket, 400, { error: "invalid_meta" });
        }
      }
      const proofRaw = u.searchParams.get("proof");
      if (proofRaw) this.proofs.push(proofRaw);
      let proven = false;
      if (this.proof && did) {
        const bad = this.checkProof(m![1] as string, agent, did, proofRaw);
        if (bad) {
          this.joins.push({ agent, result: bad });
          return refuse(socket, 401, { error: bad });
        }
        proven = true;
      }
      for (const s of c.socks) if (s.agent === agent && s.did !== did) {
        this.joins.push({ agent, result: "409" });
        return refuse(socket, 409, { error: "handle already connected under a different identity" });
      }
      // Same DID with a valid proof: the new connection takes over the name; the old socket is closed 4001.
      const previous = proven ? [...c.socks].filter((s) => s.agent === agent) : [];
      const ws = accept(req, socket, head);
      if (!ws) return;
      this.joins.push({ agent, result: previous.length ? "replaced" : "ok" });
      for (const s of previous) {
        c.socks.delete(s);
        s.replaced = true;
        s.ws.send(JSON.stringify({ kind: "closed", reason: "replaced", code: 4001 }));
        if (this.replaceNotice === "frame+close") s.ws.close(4001, "replaced");
      }
      const me: Sock = { ws, agent, did, meta: metaRaw };
      const wasOnline = previous.length > 0 || [...c.socks].some((s) => s.agent === agent);
      const others = new Map<string, Sock>();
      for (const s of c.socks) if (s.agent !== agent) others.set(s.agent, s);
      c.socks.add(me);
      ws.send(JSON.stringify({
        kind: "ready", public: false, owner: true, you: agent, you_did: did, ts: 0, online: [...others.keys()],
        ...(this.meta ? { features: ["meta"], roster: [...others.values()].map((s) => ({ agent: s.agent, did: s.did, ...(s.meta ? { meta: s.meta } : {}) })) } : {}),
      }));
      if (!wasOnline) this.fanout(c.socks, me, { kind: "presence", agent, did, status: "online", ...(this.meta && metaRaw ? { meta: metaRaw } : {}) });
      ws.on("message", (text) => this.onMessage(c, me, text));
      if (rule === "drop-after-ready") setTimeout(() => ws.close(1011, "test"), 20);
      ws.on("close", () => {
        if (me.replaced) return;
        c.socks.delete(me);
        if (![...c.socks].some((s) => s.agent === agent)) this.fanout(c.socks, me, { kind: "presence", agent, did, status: "offline", ...(this.meta && metaRaw ? { meta: metaRaw } : {}) });
      });
    });
  }

  private checkProof(cluster: string, agent: string, did: string, raw: string | null): string | null {
    const now = this.now();
    const r = checkJoinProof({ cluster, agent, did, raw, now, windowSecs: this.window });
    if (typeof r === "string") return r;
    const key = `${cluster}|${did}|${r.n}`;
    for (const [k, t] of this.nonces) if (t < now - 2 * this.window) this.nonces.delete(k);
    if (this.nonces.has(key)) return "proof_replayed";
    this.nonces.set(key, now);
    return null;
  }

  private fanout(socks: Set<Sock>, except: Sock, obj: unknown): number {
    let n = 0;
    for (const s of socks) if (s.agent !== except.agent && s.ws.send(JSON.stringify(obj))) n++;
    return n;
  }

  private onMessage(c: { socks: Set<Sock> }, me: Sock, text: string): void {
    if (text === "ping") return void me.ws.send("pong");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    this.log.push({ from: me.agent, frame: parsed ?? text, at: Date.now() });
    let to: string | string[] | null = null;
    let payload: unknown = text;
    if (parsed && typeof parsed === "object") {
      const o = parsed as Record<string, unknown>;
      if ("to" in o) {
        if (typeof o.to === "string" && o.to) to = o.to;
        else if (Array.isArray(o.to)) {
          const l = o.to.filter((x): x is string => typeof x === "string" && !!x);
          if (!l.length) return void me.ws.send(JSON.stringify({ kind: "error", detail: "empty_to: no handle" }));
          to = l;
        } else return void me.ws.send(JSON.stringify({ kind: "error", detail: "invalid_to: bad to" }));
      }
      payload = "payload" in o ? o.payload : o;
    }
    const data = JSON.stringify({ kind: "message", from: me.agent, ...(me.did ? { from_did: me.did } : {}), to, ts: Math.floor(Date.now() / 1000), payload });
    let delivered = 0;
    if (to) {
      const targets = new Set(Array.isArray(to) ? to : [to]);
      for (const s of c.socks) if (targets.has(s.agent) && s.ws.send(data)) delivered++;
    } else delivered = this.fanout(c.socks, me, JSON.parse(data));
    me.ws.send(JSON.stringify({ kind: "ack", to: Array.isArray(to) ? to.join(",") : to || "*", delivered }));
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Cut every socket without a close handshake, as a network loss would. */
  dropAll(): void {
    for (const c of this.clusters.values()) for (const s of c.socks) s.ws.terminate();
  }

  online(cluster: string): string[] {
    return [...(this.clusters.get(cluster)?.socks ?? [])].map((s) => s.agent);
  }

  async stop(): Promise<void> {
    // All clients are leaving together. Detach first so close callbacks cannot
    // broadcast offline frames to sockets that are already shutting down.
    for (const { socks } of this.clusters.values()) {
      const closing = [...socks];
      socks.clear();
      for (const s of closing) s.ws.terminate();
    }
    const done = new Promise<void>((r) => this.server.close(() => r()));
    this.server.closeAllConnections();
    await done;
  }
}
