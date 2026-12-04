/**
 * The Bazaar, mirrored onto Hedera as an HCS-2 topic registry.
 *
 * HCS-2 (Hashgraph Online, https://hol.org/docs/standards/hcs-2/) is a registry
 * kept as messages on a consensus topic: `register` adds an entry, `delete`
 * removes one by the sequence number of its `register` message. Anyone can read
 * it from any mirror node without trusting this facilitator's database, and the
 * consensus timestamps show when each listing appeared and disappeared.
 *
 * One topic per network (created by `pnpm hcs:init -- --network=…`, memo
 * `hcs-2:0:86400`: indexed, so deletes are valid; its id is kept in that
 * network's cache table).
 *
 * Optional throughout. With no topic configured nothing is submitted, and a
 * failed submission is logged and retried at the next status change. Each
 * message costs the fee account about $0.0001.
 */

import { TopicMessageSubmitTransaction, TopicId } from "@hiero-ledger/sdk";
import { clientFor } from "./chain";
import { db, TABLES } from "./db";
import { hit } from "./guards";
import { peek, put } from "./cache";
import { NETWORKS, servedNetworks, type NetworkKey } from "./networks";

/** HCS-2 operation enum, used in the transaction memo `hcs-2:op:<op>:<registryType>`. */
const OP = { register: 0, update: 1, delete: 2 } as const;

export type Hcs2Message =
  | { p: "hcs-2"; op: "register"; t_id: string; metadata?: string; m?: string }
  | { p: "hcs-2"; op: "delete"; uid: string; m?: string };

/**
 * The registry topic for a network, or undefined when none was created. Stored
 * in that network's cache table by `pnpm hcs:init`, so it needs no env var.
 */
export async function registryTopic(net: NetworkKey): Promise<string | undefined> {
  if (!servedNetworks().includes(net)) return undefined;
  const value = await peek<string>(net, "hcs_topic");
  return typeof value === "string" && /^0\.0\.\d+$/.test(value) ? value : undefined;
}

/** Records the registry topic for a network (permanent). */
export const setRegistryTopic = (net: NetworkKey, topic: string) => put(net, "hcs_topic", topic, null);

/**
 * Public origin of this facilitator, for the pointer in each entry's metadata.
 * Throws when unset: HCS messages are permanent, and a localhost fallback would
 * publish a dead pointer nobody can ever correct.
 */
export function publicOrigin(): string {
  const value = process.env.NEXT_PUBLIC_FACILITATOR_URL?.trim().replace(/\/+$/, "");
  if (!value) throw new Error("NEXT_PUBLIC_FACILITATOR_URL is not set; refusing to publish registry entries");
  return value;
}

/**
 * Most registry messages per minute, across all endpoints. Status changes can
 * be provoked by strangers (registration is unauthenticated), and each message
 * is paid by the fee account. Over budget, the sync is skipped; syncRegistry is
 * a reconciliation, so the next check of that endpoint catches it up.
 */
export const HCS_MESSAGES_PER_MINUTE = 30;

/** hcs_seq while a `register` is in flight, so a concurrent sync does not submit a second one. */
const CLAIMED = "-1";

/** Builds the `register` message for one endpoint. Pure, so it is tested directly. */
export function registerMessage(args: {
  topic: string;
  origin: string;
  payTo: string;
  method: string;
  url: string;
}): Hcs2Message {
  // `m` is capped at 500 characters by the standard.
  const memo = `x402 ${args.method} ${args.url} payTo ${args.payTo}`.slice(0, 500);
  return {
    p: "hcs-2",
    op: "register",
    t_id: args.topic,
    metadata: `${args.origin}/api/bazaar/${encodeURIComponent(args.payTo)}`,
    m: memo,
  };
}

export const deleteMessage = (uid: string, reason: string): Hcs2Message => ({
  p: "hcs-2",
  op: "delete",
  uid,
  m: reason.slice(0, 500),
});

/** Submits one HCS-2 message and returns its sequence number. */
export async function submit(net: NetworkKey, topic: string, message: Hcs2Message): Promise<string> {
  const client = clientFor(net);
  try {
    const response = await new TopicMessageSubmitTransaction()
      .setTopicId(TopicId.fromString(topic))
      .setMessage(JSON.stringify(message))
      .setTransactionMemo(`hcs-2:op:${OP[message.op]}:0`)
      .execute(client);
    const receipt = await response.getReceipt(client);
    return receipt.topicSequenceNumber?.toString() ?? "0";
  } finally {
    client.close();
  }
}

type RegistryRow = {
  id: string;
  resource_url: string;
  method: string;
  pay_to: string;
  network: string | null;
  status: string;
  status_detail: string | null;
  hcs_seq: string | null;
};

/**
 * Brings one endpoint's registry entry in line with its catalog status.
 * Never throws: the database is the catalog, the topic is a public mirror.
 */
export async function syncRegistry(net: NetworkKey, endpointId: string): Promise<void> {
  const table = TABLES[net].endpoints;
  try {
    const rows = (await db().query(
      `select id::text, resource_url, method, pay_to, network, status, status_detail, hcs_seq::text
         from ${table} where id = $1`,
      [endpointId],
    )) as RegistryRow[];
    const row = rows[0];
    if (!row) return;
    const topic = await registryTopic(net);
    if (!topic) return;

    // Each branch claims the row with a conditional update before submitting,
    // so of two concurrent syncs only one sends the (paid, permanent) message.
    // ponytail: a crash between claim and submit leaves hcs_seq = -1 (a register
    // is never sent for that row). Sweep stale -1 rows if that ever shows up.
    if (row.status === "verified" && row.hcs_seq === null) {
      const origin = publicOrigin();
      if (hit("hcs-messages", HCS_MESSAGES_PER_MINUTE) !== null) return;
      const claimed = await db().query(
        `update ${table} set hcs_seq = $2 where id = $1 and hcs_seq is null and status = 'verified' returning id`,
        [row.id, CLAIMED],
      );
      if (claimed.length === 0) return;
      try {
        const seq = await submit(
          net,
          topic,
          registerMessage({ topic, origin, payTo: row.pay_to, method: row.method, url: row.resource_url }),
        );
        await db().query(`update ${table} set hcs_seq = $2 where id = $1`, [row.id, seq]);
      } catch (error) {
        await db().query(`update ${table} set hcs_seq = null where id = $1 and hcs_seq = $2`, [row.id, CLAIMED]);
        throw error;
      }
    } else if (row.status !== "verified" && row.hcs_seq !== null && row.hcs_seq !== CLAIMED) {
      if (hit("hcs-messages", HCS_MESSAGES_PER_MINUTE) !== null) return;
      const claimed = await db().query(
        `update ${table} set hcs_seq = null where id = $1 and hcs_seq = $2 and status <> 'verified' returning id`,
        [row.id, row.hcs_seq],
      );
      if (claimed.length === 0) return;
      try {
        await submit(net, topic, deleteMessage(row.hcs_seq, `${row.status}: ${row.status_detail ?? ""}`));
      } catch (error) {
        await db().query(`update ${table} set hcs_seq = $2 where id = $1 and hcs_seq is null`, [row.id, row.hcs_seq]);
        throw error;
      }
    }
  } catch (error) {
    console.error("[hcs] registry sync failed:", (error as Error).message);
  }
}

/** Topic id and explorer links per served network, for /api/registry. */
export function registryInfo() {
  return Promise.all(servedNetworks().map(async (net) => {
    const topic = (await registryTopic(net)) ?? null;
    return {
      network: net,
      caip2: NETWORKS[net].caip2,
      standard: "hcs-2",
      topic,
      explorer: topic ? `${NETWORKS[net].explorer}/topic/${topic}` : null,
      messages: topic ? `${NETWORKS[net].mirror}/api/v1/topics/${topic}/messages` : null,
    };
  }));
}
