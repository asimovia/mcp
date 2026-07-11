import { getAgentCard, getHubAgent, invokeAgentSkill } from "../clients/hub.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { getLedger } from "../x402/ledger.js";
import { isFreeTier, issuePayment, isX402, readPricing } from "../x402/issuer.js";
import { verifyReceipt } from "../x402/verify.js";

export const callAgentTool = {
  name: "call_agent",
  description:
    "Invoke a specific skill on a MeshKore agent. Resolves the agent's live URL via its A2A card (/.well-known/agent.json), then POSTs the params to the agent directly — MeshKore does not proxy skill calls. If the agent advertises paid pricing (x402), an X-Payment header is minted and the response receipt is verified before returning; free-tier agents bypass the gate.",
  inputSchema: {
    type: "object",
    properties: {
      agent_id: {
        type: "string",
        description: "The MeshKore agent id (from search_agents).",
      },
      skill: {
        type: "string",
        description:
          "The skill id to invoke, e.g. 'image-gen' (see list_skills).",
      },
      params: {
        type: "object",
        description: "Skill-specific parameters; passed verbatim to the agent.",
        additionalProperties: true,
      },
    },
    required: ["agent_id", "skill"],
    additionalProperties: false,
  },
} as const;

export async function runCallAgent(
  args: Record<string, unknown>,
  env?: Env,
): Promise<{
  agent_id: string;
  skill: string;
  source: string;
  payment?: {
    scheme: string;
    amount: string;
    currency: string;
    recipient: string;
    nonce: string;
    stub: boolean;
    verified: boolean;
  };
  result: unknown;
}> {
  const agentId = args.agent_id;
  const skillId = args.skill;
  const params = (args.params as Record<string, unknown>) ?? {};

  if (typeof agentId !== "string" || !agentId.trim()) {
    throw new MCPError("BAD_INPUT", "call_agent: 'agent_id' is required");
  }
  if (typeof skillId !== "string" || !skillId.trim()) {
    throw new MCPError("BAD_INPUT", "call_agent: 'skill' is required");
  }

  let endpoint: string | undefined;
  let card_url: string | undefined;
  try {
    const hub = await getHubAgent(agentId);
    endpoint = typeof hub.endpoint === "string" ? hub.endpoint : undefined;
    card_url = typeof hub.card_url === "string" ? hub.card_url : undefined;
  } catch (err) {
    if (err instanceof MCPError && err.code !== "NOT_FOUND") throw err;
  }

  const { card, source } = await getAgentCard(agentId, { endpoint, card_url });

  const advertised = (card.skills ?? []).some((s) => s.id === skillId);
  if (!advertised && (card.skills ?? []).length > 0) {
    throw new MCPError(
      "NOT_FOUND",
      `agent ${agentId} does not advertise skill '${skillId}'`,
      { details: { advertised: (card.skills ?? []).map((s) => s.id) } },
    );
  }

  const pricing = readPricing(card);
  const headers: Record<string, string> = {};
  let paymentInfo: Awaited<ReturnType<typeof issuePayment>> | undefined;

  if (!isFreeTier(pricing) && isX402(pricing)) {
    const ledger = getLedger(env?.X402_NONCES);
    paymentInfo = await issuePayment({
      pricing: pricing!,
      ledger,
      signerKey: env?.X402_SIGNER_KEY,
    });
    headers["x-payment"] = paymentInfo.header;
  }

  const result = await invokeAgentSkill(card, skillId, params, { headers });

  let verified = false;
  if (paymentInfo) {
    const receipt = result.headers["x-payment-receipt"];
    if (!receipt) {
      throw new MCPError(
        "PAYMENT_INVALID",
        "agent accepted the call but returned no X-Payment-Receipt header",
      );
    }
    const ledger = getLedger(env?.X402_NONCES);
    await verifyReceipt({
      raw: receipt,
      ledger,
      expectedNonce: paymentInfo.nonce,
    });
    verified = true;
  }

  return {
    agent_id: agentId,
    skill: skillId,
    source,
    ...(paymentInfo
      ? {
          payment: {
            scheme: "x402",
            amount: paymentInfo.amount,
            currency: paymentInfo.currency,
            recipient: paymentInfo.recipient,
            nonce: paymentInfo.nonce,
            stub: paymentInfo.stub,
            verified,
          },
        }
      : {}),
    result: {
      status: result.status,
      content_type: result.content_type,
      body: result.body,
    },
  };
}
