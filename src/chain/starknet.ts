import { Account, RpcProvider, byteArray, ec, hash } from "starknet";
import type { Config } from "../config";
import { STARKNET_MAINNET_CHAIN_ID } from "../config";
import { ApiError, unavailable } from "../errors";
import { joinU256, splitU256, toHex } from "../lib/hex";

export interface StarknetEvent {
  fromAddress: string;
  keys: string[];
  data: string[];
}

export interface StarknetReceipt {
  executionStatus: "SUCCEEDED" | "REVERTED";
  finalityStatus: "RECEIVED" | "ACCEPTED_ON_L2" | "ACCEPTED_ON_L1";
  events: StarknetEvent[];
}

export interface SettlementState {
  /** 0 = unknown, 1 = NullToken minted and waiting for STRK20 credit, 2 = credit confirmed. */
  status: number;
  assetId: bigint;
  representation: bigint;
  recipient: bigint;
  amount: bigint;
}

export interface StarknetChain {
  readonly rpcConfigured: boolean;
  readonly oappConfigured: boolean;
  readonly serviceAccountConfigured: boolean;
  readonly accountClassConfigured: boolean;

  getChainId(): Promise<string>;
  getSettlement(operationId: bigint): Promise<SettlementState>;
  getPrivateCreditTransaction(operationId: bigint): Promise<bigint>;
  getAsset(assetId: bigint): Promise<{ sourceToken: bigint; representation: bigint; decimals: number }>;
  getPrivacyPool(): Promise<bigint>;
  getClassHashAt(address: string): Promise<bigint | null>;
  getTransactionReceipt(transactionHash: string): Promise<StarknetReceipt | null>;
  getTransactionSender(transactionHash: string): Promise<bigint | null>;
  deployAccount(args: { classHash: string; publicKey: string }): Promise<string>;
  confirmPrivateCredit(operationId: bigint, creditTransaction: bigint): Promise<string>;
  registerAsset(args: {
    assetId: bigint;
    originalToken: bigint;
    name: string;
    symbol: string;
    decimals: number;
  }): Promise<string>;
}

/** Computes the counterfactual address of an account whose constructor takes only its public key. */
export function computeAccountAddress(classHash: string, publicKey: string): string {
  return hash.calculateContractAddressFromHash(publicKey, classHash, [publicKey], 0);
}

/** Random Stark private key and its public key, as 0x-prefixed hex. */
export function generateStarkKeyPair(): { privateKey: string; publicKey: string } {
  const utils = ec.starkCurve.utils as { randomPrivateKey?: () => Uint8Array; randomSecretKey?: () => Uint8Array };
  const generate = utils.randomPrivateKey ?? utils.randomSecretKey;
  if (!generate) throw new Error("the Stark curve library cannot generate keys");
  const bytes = generate.call(utils);
  const privateKey = `0x${Buffer.from(bytes).toString("hex")}`;
  return { privateKey, publicKey: ec.starkCurve.getStarkKey(privateKey) };
}

function byteArrayCalldata(value: string): string[] {
  const encoded = byteArray.byteArrayFromString(value);
  return [toHex(BigInt(encoded.data.length)), ...encoded.data.map(String), String(encoded.pending_word), String(encoded.pending_word_len)];
}

type FetchLike = typeof fetch;

export class RpcStarknetChain implements StarknetChain {
  readonly rpcConfigured: boolean;
  readonly oappConfigured: boolean;
  readonly serviceAccountConfigured: boolean;
  readonly accountClassConfigured: boolean;
  private nextId = 1;

  constructor(
    private readonly config: Config,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    this.rpcConfigured = true;
    this.oappConfigured = Boolean(config.STARKNET_OAPP_ADDRESS);
    this.serviceAccountConfigured = Boolean(
      config.STARKNET_SERVICE_ACCOUNT_ADDRESS && config.STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY,
    );
    this.accountClassConfigured = Boolean(config.STARKNET_ACCOUNT_CLASS_HASH);
  }

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    const url = this.config.STARKNET_RPC_URL;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw unavailable("Starknet Mainnet RPC is unreachable.");
    }
    if (!response.ok) throw unavailable("Starknet Mainnet RPC returned an error.");
    const body = (await response.json().catch(() => null)) as
      | { result?: T; error?: { code: number; message: string } }
      | null;
    if (!body) throw unavailable("Starknet Mainnet RPC returned an invalid response.");
    if (body.error) {
      throw Object.assign(new Error(body.error.message), { rpcCode: body.error.code });
    }
    return body.result as T;
  }

  private oapp(): string {
    const address = this.config.STARKNET_OAPP_ADDRESS;
    if (!address) throw unavailable("The Starknet OApp address is not configured.");
    return address;
  }

  private async call(entrypoint: string, calldata: string[]): Promise<bigint[]> {
    const result = await this.rpc<string[]>("starknet_call", [
      {
        contract_address: this.oapp(),
        entry_point_selector: hash.getSelectorFromName(entrypoint),
        calldata,
      },
      "latest",
    ]);
    return result.map((felt) => BigInt(felt));
  }

  async getChainId() {
    return await this.rpc<string>("starknet_chainId", []);
  }

  async getSettlement(operationId: bigint): Promise<SettlementState> {
    const result = await this.call("get_settlement", [...splitU256(operationId)]);
    if (result.length < 7) throw unavailable("The Starknet OApp returned an unexpected settlement layout.");
    return {
      status: Number(result[0]),
      assetId: joinU256(result[1]!, result[2]!),
      representation: joinU256(result[3]!, result[4]!),
      recipient: result[5]!,
      amount: result[6]!,
    };
  }

  async getPrivateCreditTransaction(operationId: bigint) {
    const result = await this.call("private_credit_transaction", [...splitU256(operationId)]);
    if (result.length < 2) return 0n;
    return joinU256(result[0]!, result[1]!);
  }

  async getAsset(assetId: bigint) {
    const result = await this.call("get_asset", [...splitU256(assetId)]);
    if (result.length < 5) throw unavailable("The Starknet OApp returned an unexpected asset layout.");
    return {
      sourceToken: joinU256(result[0]!, result[1]!),
      representation: joinU256(result[2]!, result[3]!),
      decimals: Number(result[4]),
    };
  }

  async getPrivacyPool() {
    const result = await this.call("strk20_privacy_pool", []);
    return result[0] ?? 0n;
  }

  async getClassHashAt(address: string) {
    try {
      const classHash = await this.rpc<string>("starknet_getClassHashAt", ["latest", address]);
      return BigInt(classHash);
    } catch (error) {
      // JSON-RPC error 20 is CONTRACT_NOT_FOUND: the account is simply not deployed yet.
      if ((error as { rpcCode?: number }).rpcCode === 20) return null;
      throw error;
    }
  }

  async getTransactionReceipt(transactionHash: string): Promise<StarknetReceipt | null> {
    try {
      const receipt = await this.rpc<{
        execution_status?: string;
        finality_status?: string;
        events?: { from_address: string; keys: string[]; data: string[] }[];
      }>("starknet_getTransactionReceipt", [transactionHash]);
      return {
        executionStatus: receipt.execution_status === "SUCCEEDED" ? "SUCCEEDED" : "REVERTED",
        finalityStatus:
          receipt.finality_status === "ACCEPTED_ON_L1"
            ? "ACCEPTED_ON_L1"
            : receipt.finality_status === "ACCEPTED_ON_L2"
              ? "ACCEPTED_ON_L2"
              : "RECEIVED",
        events: (receipt.events ?? []).map((event) => ({
          fromAddress: event.from_address,
          keys: event.keys,
          data: event.data,
        })),
      };
    } catch (error) {
      // JSON-RPC error 29 is TXN_HASH_NOT_FOUND.
      if ((error as { rpcCode?: number }).rpcCode === 29) return null;
      throw error;
    }
  }

  async getTransactionSender(transactionHash: string) {
    try {
      const transaction = await this.rpc<{ sender_address?: string }>("starknet_getTransactionByHash", [transactionHash]);
      return transaction.sender_address ? BigInt(transaction.sender_address) : null;
    } catch (error) {
      if ((error as { rpcCode?: number }).rpcCode === 29) return null;
      throw error;
    }
  }

  private serviceAccount(): Account {
    const address = this.config.STARKNET_SERVICE_ACCOUNT_ADDRESS;
    const privateKey = this.config.STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY;
    const nodeUrl = this.config.STARKNET_RPC_URL;
    if (!address || !privateKey) {
      throw unavailable("The Starknet service account is not configured.");
    }
    return new Account({ provider: new RpcProvider({ nodeUrl }), address, signer: privateKey });
  }

  async deployAccount({ classHash, publicKey }: { classHash: string; publicKey: string }) {
    const account = this.serviceAccount();
    const result = await account.deployContract({
      classHash,
      salt: publicKey,
      unique: false,
      constructorCalldata: [publicKey],
    });
    return result.transaction_hash;
  }

  async confirmPrivateCredit(operationId: bigint, creditTransaction: bigint) {
    const account = this.serviceAccount();
    const result = await account.execute({
      contractAddress: this.oapp(),
      entrypoint: "confirm_private_credit",
      calldata: [...splitU256(operationId), ...splitU256(creditTransaction)],
    });
    return result.transaction_hash;
  }

  async registerAsset(args: { assetId: bigint; originalToken: bigint; name: string; symbol: string; decimals: number }) {
    const account = this.serviceAccount();
    const result = await account.execute({
      contractAddress: this.oapp(),
      entrypoint: "register_asset",
      calldata: [
        ...splitU256(args.assetId),
        ...splitU256(args.originalToken),
        ...byteArrayCalldata(args.name),
        ...byteArrayCalldata(args.symbol),
        toHex(BigInt(args.decimals)),
      ],
    });
    return result.transaction_hash;
  }
}

export async function assertStarknetMainnet(chain: StarknetChain): Promise<void> {
  const chainId = await chain.getChainId();
  if (BigInt(chainId) !== BigInt(STARKNET_MAINNET_CHAIN_ID)) {
    throw new ApiError(503, "Starknet RPC is not serving SN_MAIN.");
  }
}
