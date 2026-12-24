const loadWeb3 = () => require("@solana/web3.js");

// SPL Memo program (v2). The page adds one memo holding the order id; the payer's
// signature covers it, so the payment can only settle the order it names.
const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const MEMO_PROGRAM_V1_ID = "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo";

const isMemoInstruction = (ix) => {
  const programId = ix.programId == null ? "" : String(ix.programId);
  return ix.program === "spl-memo" || programId === MEMO_PROGRAM_ID || programId === MEMO_PROGRAM_V1_ID;
};

const solConnection = (cluster) => (cluster === "devnet"
  ? new (loadWeb3().Connection)('https://solana-devnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe','confirmed')
  : new (loadWeb3().Connection)('https://solana-mainnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe','confirmed'));
// The shop's mainnet service answers address history with an empty list, so history is read from Solana's public service.
const solHistoryConnection = (cluster) => (cluster === "devnet"
  ? solConnection(cluster)
  : new (loadWeb3().Connection)('https://api.mainnet-beta.solana.com', 'confirmed'));
const solPublicKey = (address) => new (loadWeb3().PublicKey)(address);

// What the recipient's balance gained in a transaction, in lamports; null when it cannot be read.
async function receivedLamports(connection, signature, recipient) {
  try {
    const tx = await connection.getParsedTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
    const index = tx.transaction.message.accountKeys.findIndex((k) => String(k.pubkey || k) === recipient);
    return index < 0 ? 0 : tx.meta.postBalances[index] - tx.meta.preBalances[index];
  } catch (e) {
    return null;
  }
}

// Verifies a SOL payment on the cluster chosen by server configuration.
// `connection` may be injected; otherwise one is created for `cluster`.
async function verifySolPayment({
  signature,
  expectedRecipient,
  expectedLamports,
  expectedSender,
  expectedMemo,
  cluster,
  connection: injectedConnection = null,
  notBefore = null,
  notAfter = null
}) {

  try {

    if (!Number.isSafeInteger(expectedLamports) || expectedLamports <= 0) {
      return { ok:false,error:"Order has no payable amount" };
    }
    if (!expectedRecipient || !expectedSender) {
      return { ok:false,error:"Order has no recipient or sender" };
    }
    if (typeof expectedMemo !== "string" || !expectedMemo) {
      return { ok:false,error:"Order has no reference" };
    }

    const connection = injectedConnection || solConnection(cluster);

    const tx = await connection.getParsedTransaction(signature,{
      commitment:"finalized",
      maxSupportedTransactionVersion:0
    });

    if (!tx) {
      // Not visible at finalized commitment yet (finalization follows confirmation by
      // about 13 seconds). The caller answers "pending" and the page asks again.
      return { ok:false,pending:true,error:"Transaction is not finalized yet" };
    }

    if (tx.meta?.err) {
      return { ok:false,error:"Transaction failed on-chain" };
    }

    if (notBefore !== null && (tx.blockTime == null || tx.blockTime * 1000 < notBefore)) {
      return { ok:false,error:"Transaction predates the order" };
    }
    // The SOL amount is a quote that holds for the order's payment window only.
    if (notAfter !== null && (tx.blockTime == null || tx.blockTime * 1000 > notAfter)) {
      return { ok:false,error:"Payment was made after the order's price window closed" };
    }

    // Exactly one top-level memo, from the v2 memo program, equal to the order id.
    const memos = tx.transaction.message.instructions.filter(isMemoInstruction);
    if (memos.length !== 1) {
      return { ok:false,error:"Transaction must name the order in one memo" };
    }
    if (String(memos[0].programId) !== MEMO_PROGRAM_ID || memos[0].parsed !== expectedMemo) {
      return { ok:false,error:"Transaction memo does not name this order" };
    }

    let validTransfer = null;
    let failReason = "No valid transfer found";

    for (const ix of tx.transaction.message.instructions) {

      if (!ix.parsed || ix.parsed.type !== "transfer" || ix.program !== "system") continue;

      const { source, destination } = ix.parsed.info;
      const lamports = Number(ix.parsed.info.lamports);

      if (source === destination) { failReason = "Self-transfer"; continue; }
      if (destination !== expectedRecipient) { failReason = "Wrong recipient"; continue; }
      if (source !== expectedSender) { failReason = "Wrong sender"; continue; }
      if (!Number.isSafeInteger(lamports) || lamports < expectedLamports) { failReason = "Amount below the order price"; continue; }

      validTransfer = { source, destination, lamports };
      break;
    }

    if (!validTransfer) {
      return { ok:false,error:failReason };
    }

    // The recipient balance must have grown by at least the order amount.
    const keys = tx.transaction.message.accountKeys;
    const index = keys.findIndex(k =>
      (typeof k === "string" ? k : k.pubkey ? k.pubkey.toString() : k.toString()) === expectedRecipient);

    if (index === -1) {
      return { ok:false,error:"Recipient account missing" };
    }

    const received = tx.meta.postBalances[index] - tx.meta.preBalances[index];
    if (received < expectedLamports) {
      return { ok:false,error:"Recipient received less than the order amount" };
    }

    return { ok:true, signature, transfer:validTransfer };

  } catch (e) {
    // The transaction could not be read or checked (for example the RPC failed). That is not a
    // verdict on the payment: the caller answers "try again" and the order stays payable.
    console.warn("[verifySolTx] check failed:", e.message);
    return { ok:false, retry:true, error:"The payment could not be checked right now" };
  }
}

module.exports = {
  verifySolPayment,
  solConnection,
  solHistoryConnection,
  solPublicKey,
  receivedLamports,
  MEMO_PROGRAM_ID
};


// const solanaWeb3 = require("@solana/web3.js");

// async function verifySolPayment({
//   signature,
//   expectedRecipient,
//   expectedAmountSOL,
//   testMode
// }) {

//   const connection = testMode
//         ? new (loadWeb3().Connection)('https://solana-devnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe', 'confirmed')
//         : new (loadWeb3().Connection)('https://solana-mainnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe', 'confirmed');

//   console.log("Connection:", connection);

//   const tx = await connection.getParsedTransaction(
//     signature,
//     {
//       maxSupportedTransactionVersion: 0
//     }
//   );

//   console.log("TX:", tx);

//   if (!tx) {
//     return {
//       ok: false,
//       error: "Transaction not found"
//     };
//   }

//   if (tx.meta?.err) {
//     return { ok: false, error: "Transaction failed on-chain" };
//   }

//   const instructions =
//     tx.transaction.message.instructions;

//   let found = false;

//   for (const ix of instructions) {

//     if (
//       ix.parsed &&
//       ix.parsed.type === "transfer"
//     ) {

//       const info = ix.parsed.info;

//       const amountSOL =
//         Number(info.lamports) / 1e9;

//       console.log("TRANSFER:", info);

//       if (
//         info.destination === expectedRecipient &&
//         Math.abs(amountSOL - expectedAmountSOL) < 0.01
//       ) {
//         found = true;
//         break;
//       }
//     }
//   }

//   const tx2 = await connection.getTransaction(signature, {
//     maxSupportedTransactionVersion: 0,
//   });

//   if (!tx2 || tx2.meta.err) {
//     return { ok: false, error: "Transaction failed on-chain: " + (tx2.meta.err || "Unknown error") };
//   }

//   const pre = tx2.meta.preBalances;
//   const post = tx2.meta.postBalances;

//   // ensure SOL actually moved OUT of sender
//   const diff = pre[0] - post[0];

//   if (diff <= 0) {
//      return { ok: false, error: "Transaction failed on-chain, no sol moved!" };
//   }

//   return { ok: true };

//     return { ok: found };
//   }

// module.exports = {
//   verifySolPayment
// };