const crypto = require("crypto");
const { getRedis } = require("../lib/redisClient");
const { adminRefusal, sendRefusal } = require("../lib/adminAuth");
const { OASISClient } = require("@oasisomniverse/web4-api");
const { mintPaidOrder, isClearRefusal, MINT_WAIT_SECONDS } = require("../lib/mint");
const { TIERS } = require("../lib/tiers");
const { escapeHtml } = require("../lib/escapeHtml");
const { sendOrderConfirmation } = require("../lib/confirmationEmail");

const TEST_MODE = process.env.TEST_MODE === 'true';
const P = TEST_MODE ? 'test:' : '';

async function resendWithRetry(payload, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) return res;
    const body = await res.text();
    lastErr = `Resend error (${res.status}): ${body}`;
    console.warn(`[oasis] Resend attempt ${attempt} failed: ${lastErr}`);
    if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 2000 * attempt));
  }
  throw new Error(lastErr);
}

// Redis (orders, mint counts, locks, waitlists) comes from lib/redisClient.js, which replaces a dropped connection.

// ── OASIS Web4 SDK (module-level singleton, reused across warm invocations) ──
let _oasisClient = null;
function getOasisClient() {
  if (!_oasisClient) {
    const baseUrl = TEST_MODE ? process.env.OASIS_API_URL_TEST : process.env.OASIS_API_URL_LIVE;
    console.log('[oasis] OASIS_API_URL:', baseUrl, '| TEST_MODE:', TEST_MODE);
    _oasisClient = new OASISClient({ baseUrl });
  }
  return _oasisClient;
}

async function ensurePlatformAuth(oasis) {
  const username = TEST_MODE ? process.env.OASIS_AVATAR_USERNAME_TEST : process.env.OASIS_AVATAR_USERNAME_LIVE;
  const password = TEST_MODE ? process.env.OASIS_AVATAR_PASSWORD_TEST : process.env.OASIS_AVATAR_PASSWORD_LIVE;
  console.log('[oasis] authenticating platform user:', username);
  const res = await oasis.auth.login({ username, password });
  if (res.isError || !res.session?.jwtToken) {
    throw new Error(`OASIS auth failed: ${res.message || 'no JWT token returned'}`);
  }
  console.log('[oasis] platform auth ok, avatarId:', res.session.avatarId);
}

const ACTIVATION_PORTAL_URL = TEST_MODE
  ? "https://dev.oportal.oasisomniverse.one/activate.html"
  : "https://oportal.oasisomniverse.one/activate.html";
const ACTIVATION_TTL_SECONDS = 60 * 60 * 24 * 30;

function randomString(length = 24) {
  return crypto.randomBytes(length).toString("hex").slice(0, length);
}

function randomPassword(length = 20) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function usernameFromEmail(email) {
  const local = String(email || "")
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/[._-]+/g, "")
    .slice(0, 16) || "oasis";
  return `${local}-${randomString(6)}`;
}

async function lookupAvatarByEmail(oasis, email) {
  const res = await oasis.avatar.getByEmail({ email });
  if (res.statusCode === 404) return null;
  if (res.isError) {
    const msg = res.message || '';
    if (/not found|unauthorized|does not exist|failed to load/i.test(msg)) return null;
    throw new Error(`Avatar lookup failed: ${msg}`);
  }
  const avatar = res.result;
  if (avatar?.avatarId || avatar?.id) return avatar;
  return null;
}

async function registerBuyerAvatar(oasis, { email, username, password }) {
  // Use raw oasis.avatar.register() — NOT oasis.auth.register() — so the
  // platform session token in tokenStore is not replaced with the buyer's token.
  const res = await oasis.avatar.register({
    Title: 'Mx',
    FirstName: 'Founder',
    LastName: 'User',
    Email: email,
    Username: username,
    Password: password,
    ConfirmPassword: password,
    AvatarType: 'User',
    AcceptTerms: true,
    SuppressVerificationEmail: true,
  });

  if (res.isError) {
    const err = new Error(`Avatar registration failed: ${res.message}`);
    err.alreadyExists = /already in use|already exists|duplicate/i.test(res.message || '');
    throw err;
  }

  const avatar = res.result;
  if (!avatar?.avatarId && !avatar?.id) {
    throw new Error("Avatar registration succeeded but no avatar ID was returned");
  }

  // verificationToken may sit at different depths depending on OASIS version
  const verificationToken =
    res.raw?.result?.verificationToken ||
    res.raw?.result?.result?.verificationToken ||
    avatar?.verificationToken ||
    null;

  return { avatar, verificationToken, password };
}

async function verifyAvatarEmail(oasis, token) {
  // Correct per API spec: GET /api/avatar/verify-email?token={token}
  const res = await oasis.avatar.verifyEmail({ token });
  if (res.isError) throw new Error(`Email verification failed: ${res.message}`);
  return res;
}

async function storeActivationRecord({ redis, email, username, activationKey, avatarId, verificationToken, tempPassword, testMode }) {
  const record = { email, username, activationKey, avatarId, verificationToken, tempPassword, testMode, createdAt: Date.now() };
  await redis.set(`${P}avatar-activation:${activationKey}`, JSON.stringify(record), { EX: ACTIVATION_TTL_SECONDS });
  return record;
}

function buildActivationUrl({ email, activationKey }) {
  const url = new URL(ACTIVATION_PORTAL_URL);
  url.searchParams.set("email", email);
  url.searchParams.set("key", activationKey);
  return url.toString();
}

function ownerNotice({ order, tier, isEarlyBird, testMode }) {
  const label = escapeHtml((TIERS[tier] || {}).label || tier || 'Unknown');
  return `
    <div style="background:#01040f;color:#e0e0e0;font-family:sans-serif;padding:32px;max-width:520px;margin:0 auto;border-radius:16px;border:1px solid #00e5ff22">
      <h2 style="color:#00e5ff;margin:0 0 16px">New Founder Minted!</h2>
      <p style="margin:0 0 8px">Tier: <strong style="color:#00e5ff">${label}</strong></p>
      <p style="margin:0 0 8px">Email: <strong>${escapeHtml(order.email || 'not provided')}</strong></p>
      <p style="margin:0 0 8px">Early Bird: <strong>${isEarlyBird ? 'Yes' : 'No'}</strong></p>
      <p style="margin:0 0 8px">Wallet: <code style="color:#f0a500">${escapeHtml(order.wallet || 'unknown')}</code></p>
      <p style="margin:0 0 8px">Mint Tx: <code style="color:#888;font-size:12px">${escapeHtml(order.mintTx || 'pending')}</code></p>
      <p style="margin:0 0 8px">Test Mode: ${testMode ? 'YES' : 'no'}</p>
    </div>`;
}

// The client sends only { orderId }. Tier, metadata, quantity, chain and recipient come from the paid order.
// The admin retry sends { action: 'retry-mint', password, orderId } for an order whose mint outcome is unknown.
async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const body = req.body || {};
    let retryUnknown = false;
    if (body.action !== undefined) {
      if (body.action !== 'retry-mint') return res.status(400).json({ error: 'Unknown action' });
    }
    const redis = await getRedis();
    if (body.action !== undefined) {
      const refusal = await adminRefusal(body.password, { redis, req });
      if (refusal) return sendRefusal(res, refusal);
      retryUnknown = true;
    }
    const orderId = body.orderId;
    const testMode = process.env.TEST_MODE === 'true';
    const platformAvatarId = testMode ? process.env.OASIS_AVATAR_ID_TEST : process.env.OASIS_AVATAR_ID_LIVE;
    const oasis = getOasisClient();

    const state = { avatarProvision: { createdNewAvatar: false, avatarId: null, activationUrl: null, activationKey: null, warning: null }, isEarlyBird: false, buyer: {} };

    const out = await mintPaidOrder({
      redis, prefix: P, orderId, retryUnknown,
      deps: {
        prepare: async (order, payload) => {
          await ensurePlatformAuth(oasis);
          payload.CollectionPublicKey = testMode
            ? (process.env.COLLECTION_PUBLIC_KEY_TEST || "DAvRirJX9N2bBCKMpxmVTkMHXs7Uc7TwPZwJqZMn5S8P")
            : (process.env.COLLECTION_PUBLIC_KEY_LIVE || "EmWwo8qWdGemfGPeAa3MKKEJAn5C2WSevUHwJynU9gps");

          const recipientEmail = String(order.email || '').trim();
          state.recipientEmail = recipientEmail;
          let buyerAvatar = null;
          let createdNewAvatar = false;
          let tempPassword = null;
          let verificationToken = null;

          if (recipientEmail) {
            try {
              buyerAvatar = await lookupAvatarByEmail(oasis, recipientEmail);
              if (!buyerAvatar) {
                createdNewAvatar = true;
                const baseUsername = usernameFromEmail(recipientEmail);
                for (let attempt = 0; attempt < 3; attempt++) {
                  const password = randomPassword(20);
                  const username = attempt === 0 ? baseUsername : `${baseUsername}-${attempt + 1}`;
                  try {
                    const reg = await registerBuyerAvatar(oasis, { email: recipientEmail, username, password });
                    buyerAvatar = reg.avatar;
                    tempPassword = reg.password;
                    verificationToken = reg.verificationToken;
                    if (verificationToken) {
                      try { await verifyAvatarEmail(oasis, verificationToken); } catch (verifyErr) {
                        console.log('[oasis] email verify failed (non-fatal):', verifyErr.message);
                      }
                    }
                    break;
                  } catch (regErr) {
                    if (regErr.alreadyExists) break;
                    if (!/duplicate|exists|already/i.test(String(regErr?.message || regErr))) throw regErr;
                  }
                }
              }
            } catch (avatarErr) {
              console.log('[oasis] avatar resolution failed (non-fatal):', avatarErr?.message || avatarErr);
              state.avatarProvision.warning = `Avatar resolution failed: ${avatarErr?.message || avatarErr}`;
            }
          }

          const buyerAvatarId = buyerAvatar?.avatarId || buyerAvatar?.id || null;
          state.buyer = { buyerAvatar, buyerAvatarId, createdNewAvatar, tempPassword, verificationToken };
          payload.MintedByAvatarId = buyerAvatarId || platformAvatarId;
          payload.SendToAvatarAfterMintingId = buyerAvatarId || platformAvatarId;
          payload.Price = order.priceSOL || 0;
          payload.WaitForNFTToMintInSeconds = MINT_WAIT_SECONDS;
          payload.FreezeMetadata = true;

          state.isEarlyBird = recipientEmail
            ? !!(await redis.sIsMember(`${P}waitlist:emails`, recipientEmail.toLowerCase().trim()))
            : false;
          payload.MetaData = { ...payload.MetaData, earlyBird: String(state.isEarlyBird) };
        },

        mint: async (payload) => {
          const mintRes = await oasis.nft.mintNftAsync(payload);
          const nft = mintRes.result?.web3NFTs?.[0];
          const ok = nft?.mintTransactionHash && !nft.mintTransactionHash.toLowerCase().includes('error');
          if (mintRes.isError && !ok) {
            const failure = new Error(mintRes.message || 'OASIS returned an error');
            failure.refused = isClearRefusal(mintRes.statusCode);
            throw failure;
          }
          return { txHash: nft?.mintTransactionHash || null, sendTx: nft?.sendNFTTransactionHash || null, raw: mintRes.raw };
        },

        orderFields: () => {
          const { buyerAvatarId, createdNewAvatar } = state.buyer;
          return {
            avatarId: buyerAvatarId || null,
            avatarCreated: buyerAvatarId ? createdNewAvatar : false,
            avatarProvisionWarning: buyerAvatarId ? (state.avatarProvision.warning || null)
              : (state.avatarProvision.warning || 'No buyer avatar resolved — NFT minted under platform account')
          };
        },

        afterMint: async (order) => {
          const { buyerAvatar, buyerAvatarId, createdNewAvatar, tempPassword, verificationToken } = state.buyer;
          const ap = state.avatarProvision;
          if (buyerAvatarId) {
            ap.avatarId = buyerAvatarId;
            ap.createdNewAvatar = createdNewAvatar;
            if (createdNewAvatar && buyerAvatar) {
              const activationKey = crypto.randomUUID();
              const activationUrl = buildActivationUrl({ email: state.recipientEmail, activationKey });
              await storeActivationRecord({
                redis, email: state.recipientEmail, username: buyerAvatar.username || null, activationKey,
                avatarId: buyerAvatarId, verificationToken, tempPassword, testMode
              });
              ap.activationKey = activationKey;
              ap.activationUrl = activationUrl;
              order.avatarActivationKey = activationKey;
              order.avatarActivationUrl = activationUrl;
              await redis.set(`${P}order:${order.orderId}`, JSON.stringify(order));
            }
          }

          const notifyTo = (process.env.OWNER_NOTIFICATION_EMAIL || '').split(',').map(e => e.trim()).filter(Boolean);
          if (notifyTo.length) {
            try {
              await resendWithRetry({
                from: process.env.EMAIL_FROM,
                to: notifyTo,
                subject: `🌌 New Founder Mint — ${(TIERS[order.tier] || {}).label || order.tier} (${order.email || 'no email'})`,
                html: ownerNotice({ order, tier: order.tier, isEarlyBird: state.isEarlyBird, testMode })
              });
            } catch (e) { console.warn('[oasis] owner notification error (non-fatal):', e.message); }
          }

          // Confirmation goes only to the email stored on the order, from the fixed template (also used by mark-minted).
          try {
            await sendOrderConfirmation({
              redis, prefix: P, order, testMode, earlyBird: state.isEarlyBird,
              send: (mail) => resendWithRetry({ from: process.env.EMAIL_FROM, ...mail })
            });
          } catch (e) { console.warn('[oasis] confirmation email error (non-fatal):', e.message); }

          return {
            earlyBird: state.isEarlyBird,
            avatarCreated: ap.createdNewAvatar,
            avatarId: ap.avatarId,
            activationUrl: ap.activationUrl,
            activationKey: ap.activationKey,
            avatarProvisionWarning: ap.warning
          };
        }
      }
    });

    return res.status(out.status).json(out.body);
  } catch (e) {
    console.error('OASIS handler error:', e);
    return res.status(500).json({ error: e.message || 'Unknown error' });
  }
}

module.exports = handler;
