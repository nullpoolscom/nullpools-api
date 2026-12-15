import assert from "node:assert/strict";
import { test } from "node:test";
import { PostgresStore } from "../src/store/postgres";
import type { CreditJob, Identity } from "../src/store/types";

const url = process.env.TEST_DATABASE_URL;

test("PostgresStore contract", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async () => {
  const store = new PostgresStore(url!);
  await store.init();
  await store.init(); // migrations are idempotent
  try {
    const wallet = `0x${"ab".repeat(20)}`;
    await store.createChallenge({ id: "0x01", evmAddress: wallet, expiresAt: 100, usedAt: null });
    assert.equal(await store.consumeChallenge("0x01", wallet, 200), null, "expired");
    await store.createChallenge({ id: "0x02", evmAddress: wallet, expiresAt: 1000, usedAt: null });
    assert.ok(await store.consumeChallenge("0x02", wallet, 200));
    assert.equal(await store.consumeChallenge("0x02", wallet, 200), null, "one-time");

    const identity: Identity = {
      evmAddress: wallet, starknetAddress: "0x5", publicKey: "0x6", encryptedKey: "v1.x.y.z", deploymentStatus: "not_deployed",
      deploymentTransactionHash: null, viewingKeyStatus: "unregistered", createdAt: 1, updatedAt: 1,
    };
    const first = await store.createIdentityIfAbsent(identity);
    const second = await store.createIdentityIfAbsent({ ...identity, publicKey: "0x7" });
    assert.equal(second.publicKey, first.publicKey, "first writer wins");
    const updated = await store.updateIdentity(wallet, { deploymentStatus: "pending", deploymentTransactionHash: "0xd" });
    assert.equal(updated?.deploymentStatus, "pending");

    await store.createSession({ tokenHash: "h1", evmAddress: wallet, expiresAt: 500 });
    assert.ok(await store.getSession("h1", 100));
    assert.equal(await store.getSession("h1", 600), null);
    await store.deleteSession("h1");

    const job: CreditJob = {
      operationId: `0x${"00".repeat(31)}09`, evmAddress: wallet, walletTransactionHash: "0xaa", confirmationTransactionHash: null,
      status: "queued", attempts: 0, lastError: null, nextRunAt: 10, leaseUntil: 0, createdAt: 1, updatedAt: 1,
    };
    assert.equal((await store.createCreditJob(job)).created, true);
    assert.equal((await store.createCreditJob(job)).created, false);
    const [a, b] = await Promise.all([store.claimDueCreditJobs(20, 5, 60), store.claimDueCreditJobs(20, 5, 60)]);
    assert.equal(a.length + b.length, 1, "leases prevent double claims");
    assert.equal((await store.getCreditJobByTransaction("0xaa"))?.operationId, job.operationId);

    await store.upsertAssetRegistration({ assetId: "0x01", poolId: "0x02", status: "submitted", transactionHash: "0x3", message: "m", attempts: 1, updatedAt: 5 });
    assert.equal((await store.getAssetRegistration("0x01"))?.status, "submitted");
    await store.deleteExpired(10_000);
  } finally {
    await store.close();
  }
});
