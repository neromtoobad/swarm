// Sign in with X: the wallet signature check and the OAuth round trip, against
// a local stand-in for X's API. Run: npm run test:keeper
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { linkMessage, Social, unlinkMessage } from "../src/social.js";

const sign = (kp: Keypair, message: string) => Buffer.from(ed25519.sign(Buffer.from(message), kp.secretKey.slice(0, 32))).toString("base64");
const now = () => Math.floor(Date.now() / 1000);

// a stand-in for X: checks the PKCE verifier against the challenge it was given
let challenge = "";
let account = { id: "111", username: "alice", name: "Alice" };
const revoked: string[] = [];
const x = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const form = new URLSearchParams(body);
    if (req.url === "/2/oauth2/token") {
      const ok = form.get("code") === "good" && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === challenge;
      res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
      return res.end(JSON.stringify(ok ? { access_token: "tok" } : { error: "invalid_request" }));
    }
    if (req.url?.startsWith("/2/users/me")) {
      const ok = req.headers.authorization === "Bearer tok";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: { ...account, profile_image_url: `https://pbs.twimg.com/profile_images/1/${account.username}_normal.jpg` } }));
    }
    if (req.url === "/2/oauth2/revoke") revoked.push(form.get("token") ?? "");
    res.writeHead(200);
    res.end("{}");
  });
});
let api = "";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-social-"));
before(async () => {
  await new Promise<void>((r) => x.listen(0, r));
  api = `http://127.0.0.1:${(x.address() as { port: number }).port}`;
});
after(() => {
  x.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const social = () => new Social(dir, () => undefined, { clientId: "client", clientSecret: "secret", api, authorize: "https://x.example/authorize" });

/** Starts a link for `kp` and returns the state X would send back. */
function startFor(s: Social, kp: Keypair) {
  const ts = now();
  const url = new URL(s.start(kp.publicKey.toBase58(), ts, sign(kp, linkMessage(kp.publicKey.toBase58(), ts)), "https://playswarm.xyz/api/x/callback"));
  assert.equal(url.searchParams.get("scope"), "users.read tweet.read");
  assert.match(url.search, /scope=users.read%20tweet.read/);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  challenge = url.searchParams.get("code_challenge")!;
  return url.searchParams.get("state")!;
}

test("off without a client id", () => {
  assert.equal(new Social(dir, () => undefined, { clientId: "" }).enabled, false);
});

test("a signature from another wallet, or an old one, is refused", () => {
  const s = social();
  const me = Keypair.generate();
  const other = Keypair.generate();
  const ts = now();
  const user = me.publicKey.toBase58();
  assert.throws(() => s.start(user, ts, sign(other, linkMessage(user, ts)), "https://a/cb"), /doesn't match/);
  assert.throws(() => s.start(user, ts, sign(me, unlinkMessage(user, ts)), "https://a/cb"), /doesn't match/);
  assert.throws(() => s.start(user, ts - 3600, sign(me, linkMessage(user, ts - 3600)), "https://a/cb"), /too old/);
});

test("a full sign-in links the X profile to the wallet and is kept on disk", async () => {
  const s = social();
  const kp = Keypair.generate();
  const p = await s.finish(startFor(s, kp), "good");
  assert.equal(p.user, kp.publicKey.toBase58());
  assert.equal(p.username, "alice");
  assert.match(p.avatar, /_200x200\.jpg$/);
  assert.deepEqual(revoked, ["tok"]);
  assert.equal(social().profile(kp.publicKey.toBase58())?.username, "alice");
});

test("a state is used once, and a bad code links nothing", async () => {
  const s = social();
  const kp = Keypair.generate();
  const state = startFor(s, kp);
  await assert.rejects(s.finish(state, "bad"), /didn't accept/);
  await assert.rejects(s.finish(state, "good"), /expired/);
  assert.equal(s.profile(kp.publicKey.toBase58()), undefined);
});

test("one X account shows on one wallet; unlink needs the wallet's signature", async () => {
  const s = social();
  account = { id: "222", username: "bob", name: "Bob" };
  const first = Keypair.generate();
  const second = Keypair.generate();
  await s.finish(startFor(s, first), "good");
  await s.finish(startFor(s, second), "good");
  assert.equal(s.profile(first.publicKey.toBase58()), undefined);
  assert.equal(s.profile(second.publicKey.toBase58())?.username, "bob");
  const user = second.publicKey.toBase58();
  const ts = now();
  assert.throws(() => s.unlink(user, ts, sign(first, unlinkMessage(user, ts))), /doesn't match/);
  s.unlink(user, ts, sign(second, unlinkMessage(user, ts)));
  assert.equal(s.profile(user), undefined);
});
