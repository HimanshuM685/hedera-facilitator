/**
 * Creates this facilitator's HCS-2 registry topic on the served network
 * (HEDERA_NETWORK) and registers the facilitator itself as its first entry.
 * Prints the env line to add.
 *
 *   pnpm hcs:init
 *
 * The topic memo is `hcs-2:0:86400`: HCS-2, indexed (readers replay every
 * message, which is what makes `delete` valid), 24h cache TTL. The topic gets
 * a submit key — our operator key — so only this facilitator can write to it,
 * while anyone can read it from a mirror node.
 *
 * Idempotent in the sense that matters: if HCS_TOPIC_ID is already set, it only (re-)registers the facilitator entry on it.
 */

import { TopicCreateTransaction } from "@hiero-ledger/sdk";
import { clientFor, facilitatorOperator } from "../lib/chain";
import { publicOrigin, registryTopic, submit } from "../lib/hcs";
import { NETWORKS, servedNetwork } from "../lib/networks";

const net = servedNetwork();
const op = facilitatorOperator();
let topic = registryTopic(net);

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
  console.log(`created HCS-2 registry topic ${topic} on ${NETWORKS[net].name}`);
} else {
  console.log(`using configured registry topic ${topic} on ${NETWORKS[net].name}`);
}

const origin = publicOrigin();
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
console.log(`\nAdd to your environment:\n  HCS_TOPIC_ID=${topic}`);
