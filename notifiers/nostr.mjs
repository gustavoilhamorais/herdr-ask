// Checks that a Buzz (Nostr) event was signed by the key it names: BIP-340 Schnorr over secp256k1.
// Node has the curve but not this signature scheme. Only public data is verified, so timing doesn't matter.
import { createHash } from "node:crypto";

const P = 2n ** 256n - 2n ** 32n - 977n;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];

const mod = (a) => ((a % P) + P) % P;

function inverse(a) {
  let [r, next, t, nextT] = [P, mod(a), 0n, 1n];
  while (next) {
    const q = r / next;
    [r, next, t, nextT] = [next, r - q * next, nextT, t - q * nextT];
  }
  return mod(t);
}

function power(base, exponent) {
  let result = 1n;
  for (; exponent; exponent >>= 1n, base = mod(base * base)) if (exponent & 1n) result = mod(result * base);
  return result;
}

// Points are [x, y]; null is the point at infinity.
function add(a, b) {
  if (!a || !b) return a ?? b;
  if (a[0] === b[0] && a[1] !== b[1]) return null;
  const slope = mod(a[0] === b[0] ? 3n * a[0] * a[0] * inverse(2n * a[1]) : (b[1] - a[1]) * inverse(b[0] - a[0]));
  const x = mod(slope * slope - a[0] - b[0]);
  return [x, mod(slope * (a[0] - x) - a[1])];
}

export function times(k, point) {
  let result = null;
  for (; k; k >>= 1n, point = add(point, point)) if (k & 1n) result = add(result, point);
  return result;
}

// The point with this x and an even y, or null if there is none.
function lift(x) {
  if (x >= P) return null;
  const square = mod(x * x * x + 7n), y = power(square, (P + 1n) / 4n);
  return mod(y * y) === square ? [x, y & 1n ? P - y : y] : null;
}

export const sha256 = (data) => createHash("sha256").update(data).digest();
export const number = (bytes) => BigInt(`0x${bytes.toString("hex")}`);
export const bytes = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

export function challenge(r, key, message) {
  const tag = sha256("BIP0340/challenge");
  return number(sha256(Buffer.concat([tag, tag, bytes(r), bytes(key), message]))) % N;
}

export function verify(key, message, signature) {
  const point = lift(number(key));
  const r = number(signature.subarray(0, 32)), s = number(signature.subarray(32));
  if (!point || r >= P || s >= N) return false;
  const nonce = add(times(s, G), times((N - challenge(r, point[0], message)) % N, point));
  return Boolean(nonce) && !(nonce[1] & 1n) && nonce[0] === r;
}

export const eventId = ({ pubkey, created_at, kind, tags, content }) => sha256(JSON.stringify([0, pubkey, created_at, kind, tags, content]));

const hex = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]*$/.test(value);

// Every check reads the same replies again, and a signature takes tens of milliseconds.
const verified = new Set();

/** Whether `event` is whole and was signed by `event.pubkey`. */
export function signed(event) {
  if (!hex(event?.pubkey, 64) || !hex(event.sig, 128)) return false;
  const id = eventId(event);
  // The id is made from the content, so it's checked every time.
  if (id.toString("hex") !== event.id) return false;
  if (verified.has(event.id + event.sig)) return true;
  const ok = verify(Buffer.from(event.pubkey, "hex"), id, Buffer.from(event.sig, "hex"));
  if (ok) verified.add(event.id + event.sig);
  return ok;
}
