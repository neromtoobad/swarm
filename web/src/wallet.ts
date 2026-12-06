// Who is playing: a browser wallet found through the Wallet Standard (Phantom,
// Solflare, Backpack and others), or on devnet a guest wallet kept in this
// browser. Plus the session key that lets a wallet player place gates without
// a popup for each one.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { keypairFrom } from "./net.js";

export type Player = {
  kind: "guest" | "wallet";
  name: string;
  icon?: string;
  pubkey: PublicKey;
  /** Signs with the player's own key (the wallet asks the player). */
  sign(tx: Transaction): Promise<Transaction>;
  /** Signs a plain-text message (used to prove the wallet when linking X). */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  disconnect(): void;
};

const GUEST_KEY = "swarm.guest";
const LAST_WALLET = "swarm.wallet";

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode: the key lives for this tab only */
    }
  },
  del: (k: string) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* nothing to remove */
    }
  },
};

/** A devnet-only wallet kept in this browser, so anyone can try SWARM without installing anything. */
export function guest(): Player {
  let kp = keypairFrom(store.get(GUEST_KEY));
  if (!kp) {
    kp = Keypair.generate();
    store.set(GUEST_KEY, JSON.stringify(Array.from(kp.secretKey)));
  }
  const key = kp;
  return {
    kind: "guest",
    name: "Guest wallet",
    pubkey: key.publicKey,
    sign: async (tx) => {
      tx.partialSign(key);
      return tx;
    },
    signMessage: async (m) => ed25519.sign(m, key.secretKey.slice(0, 32)),
    disconnect: () => store.del(LAST_WALLET),
  };
}

const SIGN = "solana:signTransaction";
const SIGN_MESSAGE = "solana:signMessage";
const CONNECT = "standard:connect";
const DISCONNECT = "standard:disconnect";

/** Browser wallets that can sign Solana transactions. */
export function walletsAvailable(): Wallet[] {
  return getWallets()
    .get()
    .filter((w) => SIGN in w.features && CONNECT in w.features && w.chains.some((c) => c.startsWith("solana:")));
}

export function onWalletsChange(fn: () => void): () => void {
  const api = getWallets();
  const a = api.on("register", fn);
  const b = api.on("unregister", fn);
  return () => {
    a();
    b();
  };
}

type ConnectFeature = { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> };
type SignFeature = {
  signTransaction(...inputs: { account: WalletAccount; transaction: Uint8Array; chain?: string }[]): Promise<{ signedTransaction: Uint8Array }[]>;
};
type SignMessageFeature = { signMessage(...inputs: { account: WalletAccount; message: Uint8Array }[]): Promise<{ signature: Uint8Array }[]> };
type DisconnectFeature = { disconnect(): Promise<void> };

export async function connectWallet(w: Wallet, network: "devnet" | "mainnet", silent = false): Promise<Player> {
  const { accounts } = await (w.features[CONNECT] as ConnectFeature).connect(silent ? { silent: true } : undefined);
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
  if (!account) throw new Error(`${w.name} didn't share an account`);
  store.set(LAST_WALLET, w.name);
  const chain = network === "devnet" ? "solana:devnet" : "solana:mainnet";
  return {
    kind: "wallet",
    name: w.name,
    icon: w.icon,
    pubkey: new PublicKey(account.address),
    sign: async (tx) => {
      const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const [out] = await (w.features[SIGN] as SignFeature).signTransaction({ account, transaction: bytes, chain });
      return Transaction.from(out.signedTransaction);
    },
    signMessage: async (message) => {
      const f = w.features[SIGN_MESSAGE] as SignMessageFeature | undefined;
      if (!f) throw new Error(`${w.name} can't sign messages, so it can't link X. Try another wallet or the guest wallet`);
      const [out] = await f.signMessage({ account, message });
      return out.signature;
    },
    disconnect: () => {
      store.del(LAST_WALLET);
      const d = w.features[DISCONNECT] as DisconnectFeature | undefined;
      void d?.disconnect().catch(() => undefined);
    },
  };
}

export const lastWallet = () => store.get(LAST_WALLET);
export const rememberGuest = () => store.set(LAST_WALLET, "guest");
/** The address playing in this browser, so the leaderboard page can mark "you". */
export const rememberMe = (user: PublicKey | null) => (user ? store.set("swarm.me", user.toBase58()) : store.del("swarm.me"));

// ---- session keys ---------------------------------------------------------------

export type Session = { signer: Keypair; validUntil: number };

const sessionKey = (user: PublicKey) => `swarm.session.${user.toBase58()}`;

export function loadSession(user: PublicKey): Session | null {
  const raw = store.get(sessionKey(user));
  if (!raw) return null;
  try {
    const { sk, validUntil } = JSON.parse(raw);
    if (validUntil < Date.now() / 1000 + 60) return null;
    return { signer: Keypair.fromSecretKey(Uint8Array.from(sk)), validUntil };
  } catch {
    return null;
  }
}

export function saveSession(user: PublicKey, s: Session) {
  store.set(sessionKey(user), JSON.stringify({ sk: Array.from(s.signer.secretKey), validUntil: s.validUntil }));
}

export const dropSession = (user: PublicKey) => store.del(sessionKey(user));
