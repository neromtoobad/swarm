// Sign in with X: a player links their X account to the wallet they play with,
// so the public leaderboard can show a name and a face instead of an address.
//
// Two proofs make a link: the wallet signs a short message (so nobody can put
// their X name on someone else's record), then X's OAuth 2.0 sign-in (PKCE,
// read-only scopes) tells us which X account approved it. We keep only the
// public profile (id, handle, display name, picture) and revoke X's token
// straight away: SWARM never posts or reads anything else.
//
// Links live in a JSON file in SWARM_DATA_DIR. Nothing about play depends on
// them: stakes, scores and payouts stay on chain.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { PublicKey } from "@solana/web3.js";

export type Profile = {
  user: string; // the wallet's base58 address
  xId: string;
  username: string;
  name: string;
  avatar: string;
  linkedAt: number; // unix seconds
};

/** What the wallet signs. The time keeps an old signature from being replayed. */
export const linkMessage = (user: string, ts: number) => `SWARM: show my X account on the leaderboard for ${user} at ${ts}`;
export const unlinkMessage = (user: string, ts: number) => `SWARM: remove my X account from ${user} at ${ts}`;

const SIGNED_FOR_SECS = 300;
const PENDING_FOR_MS = 10 * 60_000;
const SCOPES = "users.read tweet.read";

export class SocialError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type Pending = { user: string; verifier: string; redirect: string; at: number };

export class Social {
  readonly enabled: boolean;
  private byUser = new Map<string, Profile>();
  private pending = new Map<string, Pending>();
  private readonly file: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly api: string;
  private readonly authorize: string;

  constructor(
    dataDir: string,
    private readonly log: (...a: unknown[]) => void = () => undefined,
    /** Defaults come from the environment; tests point `api` at a local stand-in for X. */
    opts: { clientId?: string; clientSecret?: string; api?: string; authorize?: string } = {},
  ) {
    this.clientId = opts.clientId ?? process.env.X_CLIENT_ID ?? "";
    this.clientSecret = opts.clientSecret ?? process.env.X_CLIENT_SECRET ?? "";
    this.api = opts.api ?? "https://api.x.com";
    this.authorize = opts.authorize ?? "https://x.com/i/oauth2/authorize";
    this.enabled = !!this.clientId;
    this.file = path.join(dataDir, "profiles.json");
    try {
      const list: Profile[] = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const p of list) this.byUser.set(p.user, p);
    } catch {
      /* no links yet */
    }
  }

  profile(user: string): Profile | undefined {
    return this.byUser.get(user);
  }

  all(): Profile[] {
    return [...this.byUser.values()];
  }

  /**
   * Step 1: the wallet has signed `linkMessage`. Returns X's sign-in page,
   * with a one-time state and PKCE challenge tied to that wallet.
   */
  start(user: string, ts: number, sig: string, redirect: string): string {
    if (!this.enabled) throw new SocialError(404, "Sign in with X isn't set up on this server");
    checkSigned(user, ts, sig, linkMessage(user, ts));
    const now = Date.now();
    for (const [k, p] of this.pending) if (now - p.at > PENDING_FOR_MS) this.pending.delete(k);
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    this.pending.set(state, { user, verifier, redirect, at: now });
    const q = new URLSearchParams({
      response_type: "code",
      client_id: this.clientId,
      redirect_uri: redirect,
      scope: SCOPES,
      state,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    });
    // X documents the scope list space-separated as %20, not the form-style +
    return `${this.authorize}?${q.toString().replace(/\+/g, "%20")}`;
  }

  /** Step 2: X sends the player back with a code. Swap it for their public profile and save the link. */
  async finish(state: string, code: string): Promise<Profile> {
    const p = this.pending.get(state);
    if (!p || Date.now() - p.at > PENDING_FOR_MS) throw new SocialError(410, "That sign-in expired. Try again from the game");
    this.pending.delete(state);
    const basic = Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString("base64");
    const tokenRes = await fetch(`${this.api}/2/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(this.clientSecret ? { authorization: `Basic ${basic}` } : {}) },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirect, code_verifier: p.verifier, client_id: this.clientId }),
    });
    if (!tokenRes.ok) {
      this.log("x token", tokenRes.status, (await tokenRes.text()).slice(0, 200));
      throw new SocialError(502, "X didn't accept the sign-in. Try again");
    }
    const token = String(((await tokenRes.json()) as { access_token?: string }).access_token ?? "");
    const meRes = await fetch(`${this.api}/2/users/me?user.fields=profile_image_url`, { headers: { authorization: `Bearer ${token}` } });
    if (!meRes.ok) {
      this.log("x me", meRes.status, (await meRes.text()).slice(0, 200));
      throw new SocialError(502, "Couldn't read your X profile. Try again");
    }
    const me = ((await meRes.json()) as { data?: { id: string; username: string; name: string; profile_image_url?: string } }).data;
    if (!me?.id) throw new SocialError(502, "Couldn't read your X profile. Try again");
    // done with X: revoke the token so nothing can be done with it later
    await fetch(`${this.api}/2/oauth2/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(this.clientSecret ? { authorization: `Basic ${basic}` } : {}) },
      body: new URLSearchParams({ token, token_type_hint: "access_token", client_id: this.clientId }),
    }).catch(() => undefined);

    const profile: Profile = {
      user: p.user,
      xId: me.id,
      username: me.username,
      name: me.name,
      // X serves _normal (48 px) by default; the leaderboard wants a sharper one
      avatar: (me.profile_image_url ?? "").replace(/_normal(\.\w+)$/, "_200x200$1"),
      linkedAt: Math.floor(Date.now() / 1000),
    };
    // one X account shows on one wallet: linking again moves it
    for (const [u, old] of this.byUser) if (old.xId === profile.xId) this.byUser.delete(u);
    this.byUser.set(profile.user, profile);
    this.save();
    this.log("x linked", profile.user, `@${profile.username}`);
    return profile;
  }

  unlink(user: string, ts: number, sig: string): void {
    checkSigned(user, ts, sig, unlinkMessage(user, ts));
    if (this.byUser.delete(user)) this.save();
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.all(), null, 1));
    fs.renameSync(tmp, this.file);
  }
}

/** Checks an ed25519 signature by the wallet over `message`, made in the last few minutes. */
export function checkSigned(user: string, ts: number, sig: string, message: string) {
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > SIGNED_FOR_SECS) throw new SocialError(400, "That signature is too old. Try again");
  let key: Buffer;
  try {
    key = Buffer.from(new PublicKey(user).toBytes());
  } catch {
    throw new SocialError(400, "Not a wallet address");
  }
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b64url(key) }, format: "jwk" });
  const signature = Buffer.from(sig, "base64");
  if (signature.length !== 64 || !verify(null, Buffer.from(message), pub, signature)) throw new SocialError(401, "The wallet signature doesn't match");
}

const b64url = (b: Buffer) => b.toString("base64url");
