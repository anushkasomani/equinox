/**
 * Yellow Network Client - Reusable wrapper
 * Handles authentication and channel management
 */

import "dotenv/config";
import WebSocket from "ws";
import { randomBytes } from "crypto";
import { createPublicClient, createWalletClient, http, type Hex, type Address } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import {
  NitroliteClient,
  WalletStateSigner,
  createECDSAMessageSigner,
  createAuthRequestMessage,
  createEIP712AuthMessageSigner,
  createAuthVerifyMessageFromChallenge,
  createGetChannelsMessage,
  createCreateChannelMessage,
  createResizeChannelMessage,
  createCloseChannelMessage,
  createGetLedgerBalancesMessage,
  createAppSessionMessage,
  createGetAppSessionsMessage,
  createGetConfigMessage,
  createSubmitAppStateMessage,
  createCloseAppSessionMessage,
} from "@erc7824/nitrolite";

// Note: With NodeNext + ts-node/esm, local imports must include .js extensions.

// Config
const WS_URL = process.env.CLEARNODE_WS_URL || "wss://clearnet-sandbox.yellow.com/ws";
const PRIVATE_KEY = process.env.PRIVATE_KEY as Hex;
const RPC_URL = process.env.ALCHEMY_RPC_URL || "";

// Yellow sandbox constants
const APP_NAME = "psiX-perps";
const SCOPE = "psix.perps" as const;
const CUSTODY = "0x019B65A265EB3363822f2752141b3dF16131b262";
const ADJUDICATOR = "0x7c7ccbc98469190849BCC6c926307794fDfB11F2";
const YTEST_USD_TOKEN = "0xDB9F293e3898c9E5536A3be1b0C56c89d2b32DEb";

export interface YellowClientConfig {
  privateKey?: Hex;
  rpcUrl?: string;
  wsUrl?: string;
}

export interface LedgerBalance {
  asset: string;
  amount: string;
}

export interface ChannelInfo {
  channelId: string;
  status: string;
  amount: bigint;
}

type MessageHandler = (type: string, data: any) => void;

export class YellowClient {
  private ws: WebSocket | null = null;
  private account: ReturnType<typeof privateKeyToAccount>;
  private walletClient: ReturnType<typeof createWalletClient>;
  private publicClient: ReturnType<typeof createPublicClient>;
  private nitroliteClient: NitroliteClient;
  
  private sessionPrivateKey: Hex;
  private sessionAccount: ReturnType<typeof privateKeyToAccount>;
  private sessionSigner: ReturnType<typeof createECDSAMessageSigner>;
  
  private isAuthenticated = false;
  private currentChannelId: string | null = null;
  private messageHandlers: MessageHandler[] = [];
  private pendingRequests = new Map<string, { resolve: Function; reject: Function }>();
  
  private wsUrl: string;
  private clearnodeAddress: string | null = null;
  private brokerAddress: string | null = null;

  // App session tracking
  private currentAppSessionId: string | null = null;
  private appStateVersion = 0;

  // Keepalive / reconnect
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastPongAt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private connecting: Promise<void> | null = null;

  constructor(config: YellowClientConfig = {}) {
    const privateKey = config.privateKey || PRIVATE_KEY;
    const rpcUrl = config.rpcUrl || RPC_URL;
    this.wsUrl = config.wsUrl || WS_URL;

    if (!privateKey) {
      throw new Error("Missing PRIVATE_KEY");
    }
    if (!rpcUrl) {
      throw new Error("Missing RPC_URL");
    }

    // Main wallet
    this.account = privateKeyToAccount(privateKey);

    this.publicClient = createPublicClient({
      chain: sepolia,
      transport: http(rpcUrl),
    });

    this.walletClient = createWalletClient({
      chain: sepolia,
      transport: http(rpcUrl),
      account: this.account,
    });

    // Nitrolite client - 
    this.nitroliteClient = new NitroliteClient({
      publicClient: this.publicClient as any,
      walletClient: this.walletClient as any,
      stateSigner: new WalletStateSigner(this.walletClient as any),
      addresses: {
        custody: CUSTODY,
        adjudicator: ADJUDICATOR,
      },
      chainId: sepolia.id,
      challengeDuration: 3600n, // pt
    });

    // Session key (generated fresh each time) // to do : reusable
    this.sessionPrivateKey = ("0x" + randomBytes(32).toString("hex")) as Hex;
    this.sessionAccount = privateKeyToAccount(this.sessionPrivateKey);
    this.sessionSigner = createECDSAMessageSigner(this.sessionPrivateKey);

    console.log("🟡 YellowClient initialized");
    console.log("   Main wallet:", this.account.address);
    console.log("   Session key:", this.sessionAccount.address);
  }

  /**
   * Connect to Yellow clearnode and authenticate
   */
  async connect(): Promise<void> {
    // De-dupe concurrent connect calls
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      console.log(`🔌 Connecting to ${this.wsUrl}...`);
      
      this.clearTimers();
      this.ws = new WebSocket(this.wsUrl);

      const authParams = {
        session_key: this.sessionAccount.address as Hex,
        allowances: [{ asset: "ytest.usd", amount: "1000000000" }],
        expires_at: BigInt(Math.floor(Date.now() / 1000) + 3600),
        scope: SCOPE,
      };

      this.ws.on("open", async () => {
        console.log("✅ WebSocket connected");

  // Start keepalive right away. Some servers/proxies drop idle sockets.
  this.lastPongAt = Date.now();
  this.startKeepAlive();

        try {
          const authRequestMsg = await createAuthRequestMessage({
            address: this.account.address,
            application: APP_NAME,
            ...authParams,
          });

          this.ws!.send(typeof authRequestMsg === "string" ? authRequestMsg : JSON.stringify(authRequestMsg));
        } catch (error: any) {
          console.error("❌ Auth request failed:", error.message);
          reject(error);
        }
      });

      this.ws.on("message", async (data) => {
        try {
          const msg = JSON.parse(data.toString());
          const type = msg.res ? msg.res[1] : null;
          const method = type;

          // Background messages
          if (type === "bu" || type === "assets" || type === "cu") {
            return;
          }

          // Auth challenge
          if (type === "auth_challenge") {
            const challenge = msg.res[2]?.challenge_message;
            if (!challenge) {
              reject(new Error("No challenge received"));
              return;
            }

            const signer = createEIP712AuthMessageSigner(
              this.walletClient,
              authParams,
              { name: APP_NAME }
            );

            const verifyMsg = await createAuthVerifyMessageFromChallenge(signer, challenge);
            this.ws!.send(verifyMsg);
          }

          // Auth success
          if (type === "auth_verify") {
            const success = msg.res[2]?.success;
            if (!success) {
              reject(new Error("Authentication failed"));
              return;
            }

            console.log("🎉 Authenticated with Yellow!");
            this.isAuthenticated = true;
            resolve();
          }

          // Error
          if (type === "error") {
            console.error("❌ Yellow error:", msg.res[2]);
            const pending = this.pendingRequests.get("current");
            if (pending) {
              pending.reject(new Error(JSON.stringify(msg.res[2])));
              this.pendingRequests.delete("current");
            }
          }

          // Notify handlers
          for (const handler of this.messageHandlers) {
            handler(type, msg.res[2]);
          }

          // Resolve pending requests based on type
          const pending = this.pendingRequests.get(type);
          if (pending) {
            pending.resolve(msg.res[2]);
            this.pendingRequests.delete(type);
          }

          // Also resolve by method string if present (same as type for most RPCs)
          if (method) {
            const pendingByMethod = this.pendingRequests.get(method);
            if (pendingByMethod) {
              pendingByMethod.resolve(msg.res[2]);
              this.pendingRequests.delete(method);
            }
          }

        } catch (e: any) {
          console.error("❌ Message handling error:", e.message);
        }
      });

      this.ws.on("error", (e: any) => {
        console.error("❌ WebSocket error:", e.message);
        reject(e);
      });

      this.ws.on("close", (code) => {
        console.log(`🔌 WebSocket closed: ${code}`);
        this.isAuthenticated = false;

        // Best-effort: attempt reconnect. If the user explicitly called disconnect(),
        // ws will be null and we won't schedule.
        this.clearTimers();
        if (this.ws) {
          this.scheduleReconnect();
        }
      });

      // Track pong frames.
      this.ws.on("pong", () => {
        this.lastPongAt = Date.now();
      });
    });

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }

    return;
  }

  private startKeepAlive() {
    if (!this.ws) return;
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);

    this.keepAliveTimer = setInterval(() => {
      if (!this.ws) return;
      if (this.ws.readyState !== WebSocket.OPEN) return;

      // If we haven't received a pong in a while, terminate -> triggers reconnect.
      const now = Date.now();
      if (this.lastPongAt && now - this.lastPongAt > 45_000) {
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }

      try {
        this.ws.ping();
      } catch {
        // ignore
      }
    }, 15_000);
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;

    const delay = Math.min(30_000, 1_000 * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 500);
    const waitMs = delay + jitter;

    console.warn(`⚠️ Yellow WS reconnect scheduled in ${waitMs}ms (attempt ${this.reconnectAttempt + 1})`);

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      this.reconnectAttempt++;

      // If user called disconnect() in the meantime
      if (!this.ws) return;

      try {
        await this.connect();
        this.reconnectAttempt = 0;
      } catch (e: any) {
        console.warn(`⚠️ Yellow reconnect failed: ${e?.message || String(e)}`);
        this.scheduleReconnect();
      }
    }, waitMs);
  }

  private clearTimers() {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // ================================================================
  // APP SESSION + STATE MANAGEMENT
  // ================================================================

  /**
   * Fetch clearnode config to discover the broker address.
   */
  async getConfig(): Promise<{ brokerAddress: string; networks: any[] }> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    const method = "get_config";
    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set(method, {
        resolve: (data: any) => {
          this.brokerAddress = data.broker_address || data.brokerAddress || null;
          console.log(`🔧 Clearnode config — broker: ${this.brokerAddress}`);
          resolve({
            brokerAddress: this.brokerAddress || "",
            networks: data.networks || [],
          });
        },
        reject,
      });

      try {
        const msg = await createGetConfigMessage(this.sessionSigner);
        this.ws!.send(msg);
      } catch (err: any) {
        this.pendingRequests.delete(method);
        reject(new Error(`get_config build failed: ${err.message}`));
        return;
      }

      setTimeout(() => {
        if (this.pendingRequests.has(method)) {
          this.pendingRequests.delete(method);
          reject(new Error("get_config timeout"));
        }
      }, 10000);
    });
  }

  /**
   * Create an App Session for psiX with the clearnode as the counterparty.
   *
   * The app session is a virtual sub-channel within the payment channel.
   * Our engine (participant[0]) and the clearnode broker (participant[1])
   * co-sign state updates that track positions.
   */
  async createAppSession(): Promise<string> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    // Make sure we know the broker address
    if (!this.brokerAddress) {
      await this.getConfig();
    }
    if (!this.brokerAddress) {
      throw new Error("Could not determine broker address from clearnode config");
    }

    const method = "create_app_session";
    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set(method, {
        resolve: (data: any) => {
          const sessionId = data?.app_session_id
            || (Array.isArray(data) ? data[0]?.app_session_id : null);
          if (!sessionId) {
            reject(new Error("No app_session_id in create_app_session response"));
            return;
          }
          this.currentAppSessionId = sessionId;
          this.appStateVersion = data?.version || 0;
          console.log(`🎯 App session created: ${sessionId}`);
          resolve(sessionId);
        },
        reject,
      });

      try {
        const msg = await createAppSessionMessage(this.sessionSigner, {
          definition: {
            application: APP_NAME,
            protocol: "NitroRPC/0.2" as any,
            participants: [
              this.account.address as `0x${string}`,
              this.brokerAddress as `0x${string}`,
            ],
            weights: [100, 0],
            quorum: 100,
            challenge: 0,
            nonce: Date.now(),
          },
          allocations: [
            {
              participant: this.account.address as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
            {
              participant: this.brokerAddress as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
          ],
        });
        this.ws!.send(msg);
      } catch (err: any) {
        this.pendingRequests.delete(method);
        reject(new Error(`create_app_session build failed: ${err.message}`));
        return;
      }

      setTimeout(() => {
        if (this.pendingRequests.has(method)) {
          this.pendingRequests.delete(method);
          reject(new Error("create_app_session timeout"));
        }
      }, 15000);
    });
  }

  /**
   * Ensure an app session exists (reuse open one or create new).
   */
  async ensureAppSession(): Promise<string> {
    if (this.currentAppSessionId) {
      return this.currentAppSessionId;
    }

    // Check for existing open sessions
    try {
      const sessions = await this.getAppSessions();
      const openSessions = Array.isArray(sessions?.app_sessions || sessions)
        ? (sessions?.app_sessions || sessions)
        : [];
      const open = openSessions.find(
        (s: any) =>
          (s.status === "open" || s.status === "active") &&
          s.application === APP_NAME
      );
      if (open?.app_session_id) {
        this.currentAppSessionId = open.app_session_id;
        this.appStateVersion = open.version || 0;
        console.log(`♻️ Reusing existing app session: ${open.app_session_id}`);
        return open.app_session_id;
      }
    } catch (e: any) {
      console.warn(`⚠️ Could not list app sessions: ${e.message}`);
    }

    // Create new one
    return this.createAppSession();
  }

  /**
   * Submit application state to Yellow via the Nitrolite `submit_app_state` RPC.
   *
   * This is the core method that replaces the old file-write.
   * It signs the new state with our EIP-712 session key and sends it over WS.
   *
   * @param sessionData — JSON string of PsiXAppState
   */
  async submitAppState(sessionData: string): Promise<{ appSessionId: string; version: number }> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    // Ensure we have an app session
    const appSessionId = await this.ensureAppSession();

    // Bump version
    this.appStateVersion += 1;

    const method = "submit_app_state";
    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set(method, {
        resolve: (data: any) => {
          const version = data?.version || this.appStateVersion;
          this.appStateVersion = version;
          console.log(`� App state submitted — session=${appSessionId} version=${version}`);
          resolve({ appSessionId, version });
        },
        reject,
      });

      try {
        const msg = await createSubmitAppStateMessage(this.sessionSigner, {
          app_session_id: appSessionId as `0x${string}`,
          allocations: [
            {
              participant: this.account.address as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
            {
              participant: (this.brokerAddress || this.account.address) as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
          ],
          session_data: sessionData,
        });
        this.ws!.send(msg);
      } catch (err: any) {
        this.pendingRequests.delete(method);
        reject(new Error(`submit_app_state build failed: ${err.message}`));
        return;
      }

      setTimeout(() => {
        if (this.pendingRequests.has(method)) {
          this.pendingRequests.delete(method);
          reject(new Error("submit_app_state timeout"));
        }
      }, 15000);
    });
  }

  /**
   * Close the current app session — used during settlement batch to finalize.
   */
  async closeAppSession(finalSessionData?: string): Promise<void> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }
    if (!this.currentAppSessionId) {
      console.warn("⚠️ No app session to close");
      return;
    }

    const method = "close_app_session";
    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set(method, {
        resolve: () => {
          console.log(`🔒 App session closed: ${this.currentAppSessionId}`);
          this.currentAppSessionId = null;
          this.appStateVersion = 0;
          resolve();
        },
        reject,
      });

      try {
        const msg = await createCloseAppSessionMessage(this.sessionSigner, {
          app_session_id: this.currentAppSessionId as `0x${string}`,
          allocations: [
            {
              participant: this.account.address as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
            {
              participant: (this.brokerAddress || this.account.address) as `0x${string}`,
              asset: "ytest.usd",
              amount: "0",
            },
          ],
          session_data: finalSessionData || "",
        });
        this.ws!.send(msg);
      } catch (err: any) {
        this.pendingRequests.delete(method);
        reject(new Error(`close_app_session build failed: ${err.message}`));
        return;
      }

      setTimeout(() => {
        if (this.pendingRequests.has(method)) {
          this.pendingRequests.delete(method);
          reject(new Error("close_app_session timeout"));
        }
      }, 15000);
    });
  }

  /**
   * Fetch current app sessions using the SDK helper.
   */
  async getAppSessions(): Promise<any> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    const method = "get_app_sessions";
    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set(method, { resolve, reject });

      try {
        const msg = await createGetAppSessionsMessage(
          this.sessionSigner,
          this.account.address,
        );
        this.ws!.send(msg);
      } catch (err: any) {
        this.pendingRequests.delete(method);
        reject(new Error(`get_app_sessions build failed: ${err.message}`));
        return;
      }

      setTimeout(() => {
        if (this.pendingRequests.has(method)) {
          this.pendingRequests.delete(method);
          reject(new Error("get_app_sessions timeout"));
        }
      }, 15000);
    });
  }

  /**
   * Check the user's ytest.usd balance in the Yellow ledger.
   * Returns the available balance as a bigint.
   */
  async getUserMarginBalance(userAddress?: string): Promise<bigint> {
    const balances = await this.getBalances();
    const usdBalance = balances.find(
      (b: any) => b.asset === "ytest.usd" || b.asset === YTEST_USD_TOKEN
    );
    return BigInt(usdBalance?.amount || "0");
  }

  /**
   * Get current app session ID (if any).
   */
  getAppSessionId(): string | null {
    return this.currentAppSessionId;
  }

  /**
   * Get current app state version.
   */
  getAppStateVersion(): number {
    return this.appStateVersion;
  }

  /**
   * Get existing channels
   */
  async getChannels(): Promise<ChannelInfo[]> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    return new Promise(async (resolve, reject) => {
      const pendingKey = "get_channels";

      this.pendingRequests.set(pendingKey, { resolve: (data: any) => {
        const channels = (data.channels || []).map((c: any) => ({
          channelId: c.channel_id,
          status: c.status,
          amount: BigInt(c.amount || 0),
        }));
        resolve(channels);
      }, reject });

      const msg = await createGetChannelsMessage(this.sessionSigner, this.account.address);
      this.ws!.send(msg);

      // Timeout
      setTimeout(() => {
        if (this.pendingRequests.has(pendingKey)) {
          this.pendingRequests.delete(pendingKey);
          reject(new Error("Get channels timeout"));
        }
      }, 10000);
    });
  }

  /**
   * Ensure there's an active channel and set currentChannelId.
   * - If currentChannelId is already set, returns it.
   * - Otherwise, tries to reuse the first "open" channel.
   * - Otherwise, creates a new channel.
   */
  async ensureChannel(): Promise<string> {
    if (this.currentChannelId) {
      return this.currentChannelId;
    }

    const channels = await this.getChannels();
    const open = channels.find((c) => (c.status || "").toLowerCase() === "open");
    if (open?.channelId) {
      this.currentChannelId = open.channelId;
      return open.channelId;
    }

    const created = await this.createChannel();
    this.currentChannelId = created;
    return created;
  }

  /**
   * Get ledger balances
   */
  async getBalances(): Promise<LedgerBalance[]> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set("get_ledger_balances", { resolve: (data: any) => {
        resolve(data.ledger_balances || []);
      }, reject });

      const msg = await createGetLedgerBalancesMessage(this.sessionSigner, this.account.address);
      this.ws!.send(msg);

      setTimeout(() => {
        if (this.pendingRequests.has("get_ledger_balances")) {
          this.pendingRequests.delete("get_ledger_balances");
          reject(new Error("Get balances timeout"));
        }
      }, 10000);
    });
  }

  /**
   * Create a new channel
   */
  async createChannel(): Promise<string> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set("create_channel", { 
        resolve: async (data: any) => {
          const { channel_id, channel, state, server_signature } = data;
          console.log(`🏗️ Channel prepared: ${channel_id}`);

          // Create on-chain
          const unsignedInitialState = {
            intent: state.intent,
            version: BigInt(state.version),
            data: state.state_data,
            allocations: state.allocations.map((a: any) => ({
              destination: a.destination,
              token: a.token,
              amount: BigInt(a.amount),
            })),
          };

          try {
            const res = await this.nitroliteClient.createChannel({
              channel,
              unsignedInitialState,
              serverSignature: server_signature,
            });

            const txHash = typeof res === "string" ? res : res.txHash;
            console.log(`✅ Channel created on-chain: ${txHash}`);
            
            this.currentChannelId = channel_id;
            resolve(channel_id);
          } catch (e: any) {
            reject(e);
          }
        }, 
        reject 
      });

      const msg = await createCreateChannelMessage(this.sessionSigner, {
        chain_id: 11155111,
        token: YTEST_USD_TOKEN,
      });
      this.ws!.send(msg);

      setTimeout(() => {
        if (this.pendingRequests.has("create_channel")) {
          this.pendingRequests.delete("create_channel");
          reject(new Error("Create channel timeout"));
        }
      }, 60000);
    });
  }

  /**
   * Resize (fund) a channel
   */
  async resizeChannel(channelId: string, amount: bigint): Promise<void> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set("resize_channel", { resolve: () => {
        console.log(`💰 Channel ${channelId} resized with ${amount}`);
        resolve();
      }, reject });

      const msg = await createResizeChannelMessage(this.sessionSigner, {
        channel_id: channelId as Hex,
        allocate_amount: amount,
        funds_destination: this.account.address,
      });
      this.ws!.send(msg);

      setTimeout(() => {
        if (this.pendingRequests.has("resize_channel")) {
          this.pendingRequests.delete("resize_channel");
          reject(new Error("Resize channel timeout"));
        }
      }, 30000);
    });
  }

  /**
   * Close a channel
   */
  async closeChannel(channelId: string): Promise<string> {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }

    return new Promise(async (resolve, reject) => {
      this.pendingRequests.set("close_channel", { 
        resolve: async (data: any) => {
          const { channel_id, state, server_signature } = data;
          
          try {
            const txHash = await this.nitroliteClient.closeChannel({
              finalState: {
                intent: state.intent,
                version: BigInt(state.version),
                data: state.state_data || state.data,
                allocations: state.allocations.map((a: any) => ({
                  destination: a.destination,
                  token: a.token,
                  amount: BigInt(a.amount),
                })),
                channelId: channel_id,
                serverSignature: server_signature,
              },
              stateData: "0x",
            });

            console.log(`✅ Channel closed on-chain: ${txHash}`);
            this.currentChannelId = null;
            resolve(txHash as string);
          } catch (e: any) {
            reject(e);
          }
        }, 
        reject 
      });

      const msg = await createCloseChannelMessage(
        this.sessionSigner,
        channelId as Hex,
        this.account.address
      );
      this.ws!.send(msg);

      setTimeout(() => {
        if (this.pendingRequests.has("close_channel")) {
          this.pendingRequests.delete("close_channel");
          reject(new Error("Close channel timeout"));
        }
      }, 60000);
    });
  }

  /**
   * Add a message handler
   */
  onMessage(handler: MessageHandler): void {
    this.messageHandlers.push(handler);
  }

  /**
   * Disconnect
   */
  disconnect(): void {
    if (this.ws) {
  // Prevent auto-reconnect.
  this.clearTimers();
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Check if connected and authenticated
   */
  isConnected(): boolean {
    return this.isAuthenticated && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Get current channel ID
   */
  getChannelId(): string | null {
    return this.currentChannelId;
  }

  /**
   * Get main wallet address
   */
  getAddress(): Address {
    return this.account.address;
  }

  /**
   * Send raw message (for custom operations)
   */
  sendRaw(message: string): void {
    if (!this.ws || !this.isAuthenticated) {
      throw new Error("Not connected");
    }
    this.ws.send(message);
  }

  /**
   * Get session signer (for signing app-specific messages)
   */
  getSessionSigner() {
    return this.sessionSigner;
  }
}

// Singleton instance
let yellowClient: YellowClient | null = null;

export function getYellowClient(): YellowClient | null {
  return yellowClient;
}

export async function initYellowClient(config?: YellowClientConfig): Promise<YellowClient> {
  if (yellowClient && yellowClient.isConnected()) {
    return yellowClient;
  }

  yellowClient = new YellowClient(config);
  await yellowClient.connect();
  return yellowClient;
}
