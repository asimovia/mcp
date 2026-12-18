/**
 * The invite: `mk1.<cluster_id>.<join_token>.<cluster_secret>[.<transport>]` — collaboration.md §2.
 * No marker: the cluster is on the relay (mode 1). `l`: on this machine's MeshKore
 * daemon (mode 2). `d`: local direct, served by this machine's MCP processes (mode 3).
 */

import { randomBytes } from "node:crypto";
import { b64u, unb64u } from "../util/enc.js";

export type Transport = "relay" | "daemon" | "direct";
const MARK: Record<string, Transport> = { l: "daemon", d: "direct" };
const MARK_OF: Record<Transport, string> = { relay: "", daemon: "l", direct: "d" };

export interface Invite {
  transport: Transport;
  cluster: string;
  token: string;
  /** base64url of 32 bytes. Never sent to the meeting point, never logged. */
  secret: string;
}

export class InviteError extends Error {}

const PART = /^[A-Za-z0-9_-]+$/;

export function parseInvite(text: string): Invite {
  const parts = text.trim().split(".");
  if ((parts.length !== 4 && parts.length !== 5) || parts[0] !== "mk1") throw new InviteError("not an invite (expected mk1.<cluster>.<token>.<secret>)");
  const [, cluster, token, secret, mark] = parts as [string, string, string, string, string | undefined];
  // Own keys only: "constructor" or "toString" must not pass as a marker.
  const transport: Transport | undefined = mark === undefined ? "relay" : Object.hasOwn(MARK, mark) ? MARK[mark] : undefined;
  if (!transport) throw new InviteError("unknown transport marker in the invite");
  if (text.length > 512 || !cluster.startsWith("c_") || !token.startsWith("ck_")) throw new InviteError("invalid cluster or token");
  if (!PART.test(cluster) || !PART.test(token) || !PART.test(secret)) throw new InviteError("invite has an invalid part");
  if (unb64u(secret).length !== 32) throw new InviteError("invite secret must be 32 bytes");
  return { transport, cluster, token, secret };
}

export function formatInvite(i: Omit<Invite, "transport"> & { transport?: Transport }): string {
  if (![i.cluster, i.token, i.secret].every((p) => PART.test(p))) throw new InviteError("invite part has an invalid character");
  const mark = MARK_OF[i.transport ?? "relay"];
  return `mk1.${i.cluster}.${i.token}.${i.secret}${mark ? "." + mark : ""}`;
}

export const newClusterSecret = (): string => b64u(randomBytes(32));
