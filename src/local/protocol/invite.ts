/** The invite: `mk1.<cluster_id>.<join_token>.<cluster_secret>` — collaboration.md §2. */

import { randomBytes } from "node:crypto";
import { b64u, unb64u } from "../util/enc.js";

export interface Invite {
  cluster: string;
  token: string;
  /** base64url of 32 bytes. Never sent to the meeting point, never logged. */
  secret: string;
}

export class InviteError extends Error {}

const PART = /^[A-Za-z0-9_-]+$/;

export function parseInvite(text: string): Invite {
  const parts = text.trim().split(".");
  if (parts.length !== 4 || parts[0] !== "mk1") throw new InviteError("not an invite (expected mk1.<cluster>.<token>.<secret>)");
  const [, cluster, token, secret] = parts as [string, string, string, string];
  if (text.length > 512 || !cluster.startsWith("c_") || !token.startsWith("ck_")) throw new InviteError("invalid cluster or token");
  if (!PART.test(cluster) || !PART.test(token) || !PART.test(secret)) throw new InviteError("invite has an invalid part");
  if (unb64u(secret).length !== 32) throw new InviteError("invite secret must be 32 bytes");
  return { cluster, token, secret };
}

export function formatInvite(i: Invite): string {
  if (![i.cluster, i.token, i.secret].every((p) => PART.test(p))) throw new InviteError("invite part has an invalid character");
  return `mk1.${i.cluster}.${i.token}.${i.secret}`;
}

export const newClusterSecret = (): string => b64u(randomBytes(32));
