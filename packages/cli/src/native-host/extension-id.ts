// This layer: the one place the trusted extension ID lives.
//
// A Chrome/Edge extension's id is derived from the public key in its
// manifest.json `key` field: id = base16-letters(a..p) of the first 16 bytes of
// SHA-256 over the DER-encoded public key — computed exactly like this:
//
//   key=$(node -e 'console.log(require("crypto").createPublicKey("pub.pem").export({format:"der",type:"spki"}).toString("hex"))')
//   sha256(key) → hex → first 32 chars → map '0'..'9'→'a'..'j', 'a'..'f'→'k'..'p'
//
// F6b pins a fixed `key` in the extension manifest so the id stays stable across
// developer-mode reloads; once that public key exists, replace the placeholder
// below with the derived id. No private key is ever committed anywhere.
//
// For development before F6b lands (unpacked extensions get random ids without
// `key`), an operator can widen the allowlist through the optional
// `allowedOrigins` field in ~/.hreader/browser-host.json — the override path is
// config.ts's problem, this constant stays the production answer.

/** `chrome-extension://<id>/` — Chrome passes exactly this as the host's argv. */
const EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; // TODO(F6b): replace with the id derived from the extension's pinned manifest `key`

export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}/`;
