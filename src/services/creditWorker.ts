import { hash } from "starknet";
import type { Deps } from "../deps";
import { unixSeconds } from "../deps";
import { joinU256, toHex } from "../lib/hex";
import type { CreditJob } from "../store/types";

const LEASE_SECONDS = 120;
const BATCH = 10;

class Reject extends Error {}

function backoff(attempts: number): number {
  return Math.min(300, 15 * 2 ** Math.min(attempts, 5));
}

export class CreditWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly deps: Deps) {}

  start() {
    if (!this.deps.config.CREDIT_PROCESSING_ENABLED || this.timer) return;
    const run = () => {
      if (this.running) return;
      this.running = true;
      this.processDue()
        .catch((error) => console.error("credit worker error:", error instanceof Error ? error.message : error))
        .finally(() => {
          this.running = false;
        });
    };
    this.timer = setInterval(run, this.deps.config.CREDIT_POLL_INTERVAL_SECONDS * 1000);
    this.timer.unref();
    run();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async processDue(): Promise<number> {
    const now = unixSeconds(this.deps);
    const jobs = await this.deps.store.claimDueCreditJobs(now, BATCH, LEASE_SECONDS);
    for (const job of jobs) await this.processJob(job);
    return jobs.length;
  }

  private async processJob(job: CreditJob) {
    const { store, config } = this.deps;
    const at = () => unixSeconds(this.deps);
    try {
      const result = await this.step(job);
      await store.updateCreditJob(job.operationId, { ...result, leaseUntil: 0, updatedAt: at() });
    } catch (error) {
      const attempts = job.attempts + 1;
      if (error instanceof Reject) {
        await store.updateCreditJob(job.operationId, { status: "rejected", attempts, lastError: error.message, leaseUntil: 0, updatedAt: at() });
        return;
      }
      const message = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
      if (attempts >= config.CREDIT_MAX_ATTEMPTS) {
        await store.updateCreditJob(job.operationId, { status: "recovery_required", attempts, lastError: message, leaseUntil: 0, updatedAt: at() });
        return;
      }
      await store.updateCreditJob(job.operationId, {
        status: "retrying",
        attempts,
        lastError: message,
        nextRunAt: at() + backoff(attempts),
        leaseUntil: 0,
        updatedAt: at(),
      });
    }
  }

  private async step(job: CreditJob): Promise<Partial<CreditJob>> {
    const { starknet } = this.deps;
    const now = unixSeconds(this.deps);
    const operationId = BigInt(job.operationId);

    const settlement = await starknet.getSettlement(operationId);
    if (settlement.status === 2) return { status: "completed", lastError: null };
    if (settlement.status !== 1) throw new Reject("The settlement is not awaiting a STRK20 credit.");

    if (job.status === "confirmation_submitted" && job.confirmationTransactionHash) {
      const receipt = await starknet.getTransactionReceipt(job.confirmationTransactionHash);
      if (receipt?.executionStatus === "REVERTED") throw new Reject("The confirmation transaction reverted.");
      return { nextRunAt: now + 15 };
    }

    const receipt = await starknet.getTransactionReceipt(job.walletTransactionHash);
    if (!receipt) return { status: "awaiting_finality", nextRunAt: now + 15 };
    if (receipt.executionStatus === "REVERTED") throw new Reject("The STRK20 wallet transaction reverted.");
    if (receipt.finalityStatus !== "ACCEPTED_ON_L1") {
      return { status: "awaiting_finality", nextRunAt: now + 30 };
    }

    const sender = await starknet.getTransactionSender(job.walletTransactionHash);
    if (sender === null || sender !== settlement.recipient) {
      throw new Reject("The transaction was not sent by the settlement recipient.");
    }

    const pool = await starknet.getPrivacyPool();
    if (pool === 0n) throw new Error("The STRK20 privacy pool address is unavailable.");
    const selector = BigInt(hash.getSelectorFromName(this.deps.config.STRK20_DEPOSIT_EVENT_NAME));
    const matched = receipt.events.some((event) => {
      if (BigInt(event.fromAddress) !== pool) return false;
      if (event.keys.length === 0 || BigInt(event.keys[0]!) !== selector) return false;
      const felts = [...event.keys.slice(1), ...event.data].map((value) => BigInt(value));
      const hasToken = felts.includes(settlement.representation);
      // Amount may be a u128/felt or a u256 low/high pair.
      const hasAmount =
        felts.includes(settlement.amount) ||
        felts.some((low, index) => index + 1 < felts.length && joinU256(low, felts[index + 1]!) === settlement.amount);
      return hasToken && hasAmount;
    });
    if (!matched) throw new Reject("No matching STRK20 deposit event was found for this settlement.");

    const confirmationHash = await starknet.confirmPrivateCredit(operationId, BigInt(job.walletTransactionHash));
    return { status: "confirmation_submitted", confirmationTransactionHash: toHex(BigInt(confirmationHash)), nextRunAt: now + 15, lastError: null };
  }
}
