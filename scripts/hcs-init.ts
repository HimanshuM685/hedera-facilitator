/**
 * Creates this facilitator's HCS-2 registry topic on one network, stores its id
 * in that network's cache table, and registers the facilitator itself as its
 * first entry.
 *
 *   pnpm hcs:init
 *   pnpm hcs:init -- --network=mainnet
 *
 * The topic memo is `hcs-2:0:86400`: HCS-2, indexed (readers replay every
 * message, which is what makes `delete` valid), 24h cache TTL. The topic gets
 * a submit key — our operator key — so only this facilitator can write to it,
 * while anyone can read it from a mirror node.
 *
 * Idempotent in the sense that matters: if a topic is already stored, it only
 * (re-)registers the facilitator entry on it.
 */

import { TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, facilitatorOperator } from "../lib/chain";
import { publicOrigin, registryTopic, setRegistryTopic, submit } from "../lib/hcs";
import { isNetworkKey, NETWORKS, type NetworkKey } from "../lib/networks";

const network = process.argv.find((a) => a.startsWith("--network="))?.split("=")[1] ?? "testnet";
if (!isNetworkKey(network)) throw new Error(`--network must be one of: ${Object.keys(NETWORKS).join(", ")}`);
const net: NetworkKey = network;
// The topic id is stored in the database; without one it would be lost.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required: the topic id is stored there");
const op = facilitatorOperator(net);
const origin = publicOrigin(); // fail before paying for a topic, not after
let topic = await registryTopic(net);

if (!topic) {
  const client = clientFor(net);
  try {
    const response = await new TopicCreateTransaction()
      .setTopicMemo("hcs-2:0:86400")
      .setSubmitKey(op.key.publicKey)
      .setAdminKey(op.key.publicKey)
      .execute(client);
    const receipt = await response.getReceipt(client);
    topic = receipt.topicId?.toString();
  } finally {
    client.close();
  }
  if (!topic) throw new Error("topic creation returned no topic id");
  await setRegistryTopic(net, topic);
  console.log(`created HCS-2 registry topic ${topic} on ${NETWORKS[net].name} and stored it`);
} else {
  console.log(`using stored registry topic ${topic} on ${NETWORKS[net].name}`);
}

const seq = await submit(net, topic, {
  p: "hcs-2",
  op: "register",
  t_id: topic,
  metadata: `${origin}/supported`,
  m: `x402 facilitator ${origin} — exact scheme, ${NETWORKS[net].caip2}, fee payer ${op.accountId}`,
});
console.log(`registered the facilitator itself (sequence ${seq})`);
console.log(`\nexplorer  ${NETWORKS[net].explorer}/topic/${topic}`);
console.log(`messages  ${NETWORKS[net].mirror}/api/v1/topics/${topic}/messages`);
console.log("\nNothing to add to your environment: the topic id is in the database.");
