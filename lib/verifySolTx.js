const loadWeb3 = () => require("@solana/web3.js");

// Verifies a SOL payment on the cluster chosen by server configuration.
// `connection` may be injected; otherwise one is created for `cluster`.
async function verifySolPayment({
  signature,
  expectedRecipient,
  expectedLamports,
  expectedSender,
  cluster,
  connection: injectedConnection = null,
  notBefore = null
}) {

  try {

    if (!Number.isSafeInteger(expectedLamports) || expectedLamports <= 0) {
      return { ok:false,error:"Order has no payable amount" };
    }
    if (!expectedRecipient || !expectedSender) {
      return { ok:false,error:"Order has no recipient or sender" };
    }

    const connection = injectedConnection || (cluster === "devnet"
      ? new (loadWeb3().Connection)('https://solana-devnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe','confirmed')
      : new (loadWeb3().Connection)('https://solana-mainnet.g.alchemy.com/v2/2gYC0H1CyjRsQnrlyNERe','confirmed'));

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
    return { ok:false, error:e.message || "Verification failed" };
  }
}

module.exports = {
  verifySolPayment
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