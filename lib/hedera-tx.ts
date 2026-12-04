/**
 * Reads the payer-built transaction out of a Hedera `exact` payload, for the
 * guards and the log. Not a verifier: @x402/hedera does the real checks (type,
 * fee payer, exact credit, payer signature against the mirror key). This only
 * pulls out what a cheap check needs before any of that runs.
 */

import { Transaction, TransferTransaction } from "@x402/hedera";

export type DecodedPayment = {
  /** Account the transaction id names, i.e. who pays the network fee. Must be us. */
  feePayer: string;
  /** The account debited by the transfer (net sender other than the fee payer), if exactly one. */
  payer: string | undefined;
  /** Highest network fee the payer authorised us to be charged, in tinybars. */
  maxFeeTinybars: bigint;
  /** Seconds the transaction stays valid after its start. Hedera caps this at 180. */
  validDurationSeconds: number;
  transactionId: string;
};

/** Decodes a base64 `payload.transaction`. Returns undefined for anything that is not a TransferTransaction. */
export function decodePayment(transactionBase64: unknown): DecodedPayment | undefined {
  if (typeof transactionBase64 !== "string" || transactionBase64.length === 0 || transactionBase64.length > 16_384) {
    return undefined;
  }
  let tx: Transaction;
  try {
    tx = Transaction.fromBytes(Buffer.from(transactionBase64, "base64"));
  } catch {
    return undefined;
  }
  if (!(tx instanceof TransferTransaction) || !tx.transactionId?.accountId) return undefined;

  const feePayer = tx.transactionId.accountId.toString();
  const net = new Map<string, bigint>();
  const add = (account: string, amount: bigint) => net.set(account, (net.get(account) ?? 0n) + amount);
  for (const [account, hbar] of tx.hbarTransfers) add(account.toString(), BigInt(hbar.toTinybars().toString()));
  for (const [, transfers] of tx.tokenTransfers) {
    for (const [account, amount] of transfers) add(account.toString(), BigInt(amount.toString()));
  }
  const senders = [...net].filter(([account, v]) => v < 0n && account !== feePayer).map(([account]) => account);

  return {
    feePayer,
    payer: senders.length === 1 ? senders[0] : undefined,
    maxFeeTinybars: BigInt(tx.maxTransactionFee?.toTinybars().toString() ?? "0"),
    validDurationSeconds: tx.transactionValidDuration,
    transactionId: tx.transactionId.toString(),
  };
}

/** The `payload.transaction` string of an x402 Hedera payment, or undefined. */
export const transactionOf = (paymentPayload: unknown): unknown =>
  (paymentPayload as { payload?: { transaction?: unknown } } | undefined)?.payload?.transaction;
