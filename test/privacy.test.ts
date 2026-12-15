import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { harness, post, ORIGIN, type Harness } from "./helpers";

const wallet = privateKeyToAccount(`0x${"42".repeat(32)}`);

async function login(h: Harness) {
  const challengeRes = await post(h, "/api/privacy-accounts/challenges", { evmAddress: wallet.address });
  assert.equal(challengeRes.status, 201);
  const challenge = (await challengeRes.json()) as { challengeId: string; typedData: string };
  const typed = JSON.parse(challenge.typedData);
  const signature = await wallet.signTypedData({
    domain: typed.domain,
    types: { PrivacyAccountAuthorization: typed.types.PrivacyAccountAuthorization },
    primaryType: typed.primaryType,
    message: { ...typed.message, expiresAt: BigInt(typed.message.expiresAt) },
  });
  const res = await post(h, "/api/privacy-accounts/authorize", { challengeId: challenge.challengeId, evmAddress: wallet.address, signature });
  return { res, challenge, signature };
}

function cookieOf(res: Response): string {
  const header = res.headers.get("set-cookie") ?? "";
  return header.split(";")[0] ?? "";
}

test("authorize issues an HttpOnly session, never returns keys, and challenges are one-time", async () => {
  const h = harness();
  const { res, challenge, signature } = await login(h);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.accountStatus, "initializing");
  assert.equal(body.deploymentStatus, "pending");
  assert.equal(body.viewingKeyStatus, "unregistered");
  assert.deepEqual(Object.keys(body).sort(), ["accountStatus", "deploymentStatus", "starknetAddress", "viewingKeyStatus"]);
  assert.equal(h.starknet.deploys.length, 1);

  const replay = await post(h, "/api/privacy-accounts/authorize", { challengeId: challenge.challengeId, evmAddress: wallet.address, signature });
  assert.equal(replay.status, 401);

  const stored = await h.store.getIdentity(wallet.address.toLowerCase());
  assert.ok(stored);
  assert.doesNotMatch(stored.encryptedKey, /^0x/);
});

test("a signature from another wallet is rejected", async () => {
  const h = harness();
  const challengeRes = await post(h, "/api/privacy-accounts/challenges", { evmAddress: wallet.address });
  const challenge = (await challengeRes.json()) as { challengeId: string; typedData: string };
  const typed = JSON.parse(challenge.typedData);
  const other = privateKeyToAccount(`0x${"43".repeat(32)}`);
  const signature = await other.signTypedData({
    domain: typed.domain,
    types: { PrivacyAccountAuthorization: typed.types.PrivacyAccountAuthorization },
    primaryType: typed.primaryType,
    message: { ...typed.message, expiresAt: BigInt(typed.message.expiresAt) },
  });
  const res = await post(h, "/api/privacy-accounts/authorize", { challengeId: challenge.challengeId, evmAddress: wallet.address, signature });
  assert.equal(res.status, 401);
});

test("expired challenges are rejected", async () => {
  const h = harness();
  const challengeRes = await post(h, "/api/privacy-accounts/challenges", { evmAddress: wallet.address });
  const challenge = (await challengeRes.json()) as { challengeId: string; typedData: string };
  h.clock.ms += 10 * 60_000;
  const res = await post(h, "/api/privacy-accounts/authorize", { challengeId: challenge.challengeId, evmAddress: wallet.address, signature: `0x${"00".repeat(65)}` });
  assert.equal(res.status, 401);
});

test("me reflects onchain deployment; logout revokes the session", async () => {
  const h = harness();
  const { res } = await login(h);
  const cookie = cookieOf(res);
  const account = (await res.json()) as { starknetAddress: string };
  const get = (path: string) => h.app.request(path, { headers: { cookie, origin: ORIGIN } });

  assert.equal((await (await get("/api/privacy-accounts/me")).json() as { accountStatus: string }).accountStatus, "initializing");
  h.starknet.deployed.add(account.starknetAddress);
  assert.equal((await (await get("/api/privacy-accounts/me")).json() as { accountStatus: string }).accountStatus, "ready");

  assert.equal((await h.app.request("/api/privacy-accounts/me")).status, 401);
  const logout = await post(h, "/api/privacy-accounts/logout", {}, { cookie });
  assert.equal(logout.status, 204);
  assert.equal((await get("/api/privacy-accounts/me")).status, 401);
});

test("state-changing endpoints require a trusted origin", async () => {
  const h = harness();
  const res = await post(h, "/api/privacy-accounts/challenges", { evmAddress: wallet.address }, { origin: "https://evil.example" });
  assert.equal(res.status, 403);
  const noOrigin = await h.app.request("/api/privacy-accounts/challenges", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ evmAddress: wallet.address }),
  });
  assert.equal(noOrigin.status, 403);
});

test("authorize is unavailable when key encryption is not configured", async () => {
  const h = harness({ KEY_ENCRYPTION_KEY: "" });
  const { res } = await login(h);
  assert.equal(res.status, 503);
});

const OP = `0x${"00".repeat(31)}01`;
const STARK_RECIPIENT = 0x123456n;

async function sessionWithSettlement(h: Harness, status = 1) {
  h.evm.recipients.set(wallet.address.toLowerCase(), STARK_RECIPIENT);
  h.starknet.settlements.set(1n, { status, assetId: 5n, representation: 0xabcn, recipient: STARK_RECIPIENT, amount: 1000n });
  const { res } = await login(h);
  return cookieOf(res);
}

test("settlement is only readable by the mapped wallet", async () => {
  const h = harness();
  const cookie = await sessionWithSettlement(h);
  const read = await h.app.request(`/api/privacy-accounts/settlements/${OP}`, { headers: { cookie } });
  assert.equal(read.status, 200);
  const body = (await read.json()) as { status: string; amount: string; recipient: string };
  assert.equal(body.status, "pending_strk20_credit");
  assert.equal(body.amount, "1000");
  assert.equal(body.recipient, "0x123456");

  h.evm.recipients.set(wallet.address.toLowerCase(), 0x999n);
  assert.equal((await h.app.request(`/api/privacy-accounts/settlements/${OP}`, { headers: { cookie } })).status, 403);
  assert.equal((await h.app.request(`/api/privacy-accounts/settlements/0x${"00".repeat(31)}02`, { headers: { cookie } })).status, 404);
  assert.equal((await h.app.request(`/api/privacy-accounts/settlements/${OP}`)).status, 401);
});

test("credit submission is idempotent and conflicting bindings are 409", async () => {
  const h = harness();
  const cookie = await sessionWithSettlement(h);
  const path = `/api/privacy-accounts/settlements/${OP}/strk20-credit`;
  const body = { evmAddress: wallet.address, transactionHash: "0xaaa" };
  const first = await post(h, path, body, { cookie });
  assert.equal(first.status, 202);
  assert.equal(((await first.json()) as { status: string }).status, "queued");
  assert.equal((await post(h, path, body, { cookie })).status, 202);
  assert.equal((await post(h, path, { ...body, transactionHash: "0xbbb" }, { cookie })).status, 409);
  assert.equal((await post(h, path, { ...body, evmAddress: "0x" + "99".repeat(20) }, { cookie })).status, 403);
  assert.equal((await post(h, path, { ...body, transactionHash: "nope" }, { cookie })).status, 400);
});

test("credit submission is 503 while credit processing is disabled", async () => {
  const h = harness({ CREDIT_PROCESSING_ENABLED: "false" });
  const cookie = await sessionWithSettlement(h);
  const res = await post(h, `/api/privacy-accounts/settlements/${OP}/strk20-credit`, { evmAddress: wallet.address, transactionHash: "0xaaa" }, { cookie });
  assert.equal(res.status, 503);
});
