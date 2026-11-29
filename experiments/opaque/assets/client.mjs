import init, { Login, Registration } from "./pkg/opaque_lab.js";

export { init };

export class ClientVerificationError extends Error {}

const encode = new TextEncoder();
const subtle = globalThis.crypto.subtle;
const version = "utomind-opaque-lab/v1";
const aes = { name: "AES-GCM", length: 256 };

function nonce() {
  return crypto.getRandomValues(new Uint8Array(12));
}

function authenticated(purpose, iv) {
  return { name: aes.name, iv, additionalData: encode.encode(`${version}/${purpose}`) };
}

async function wrappingKey(proof) {
  const bytes = proof.export_key();
  let material;
  try {
    material = await subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
  } finally {
    bytes.fill(0);
  }
  return subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(32),
    info: encode.encode(`${version}/wrap-key`),
  }, material, aes, false, ["wrapKey", "unwrapKey"]);
}

async function seal(proof, note) {
  const bytes = encode.encode(note);
  try {
    if (bytes.length < 1 || bytes.length > 512) throw new Error("invalid fixture length");
    const key = await subtle.generateKey(aes, true, ["encrypt"]);
    const wrap = nonce();
    const content = nonce();
    const wrapped = await subtle.wrapKey("raw", key, await wrappingKey(proof), authenticated("key", wrap));
    const encrypted = await subtle.encrypt(authenticated("content", content), key, bytes);
    return {
      wrap_iv: wrap.toHex(),
      wrapped_key: new Uint8Array(wrapped).toHex(),
      content_iv: content.toHex(),
      ciphertext: new Uint8Array(encrypted).toHex(),
    };
  } finally {
    bytes.fill(0);
  }
}

async function open(proof, sealed) {
  const key = await subtle.unwrapKey(
    "raw", Uint8Array.fromHex(sealed.wrapped_key), await wrappingKey(proof),
    authenticated("key", Uint8Array.fromHex(sealed.wrap_iv)), aes, false, ["decrypt"],
  );
  const content = new Uint8Array(await subtle.decrypt(
    authenticated("content", Uint8Array.fromHex(sealed.content_iv)),
    key, Uint8Array.fromHex(sealed.ciphertext),
  ));
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } finally {
    content.fill(0);
  }
}

async function post(step, body, reportRequest) {
  const path = `/api/${step}`;
  const sample = crypto.randomUUID();
  let response;
  try {
    response = await fetch(`${path}?sample=${sample}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
    });
  } finally {
    reportRequest(path, sample, response);
  }
  return response;
}

async function begin(Handshake, path, passphrase, reportRequest) {
  try {
    if (passphrase.length === 0) throw new Error("empty passphrase");
    const flow = Handshake.start(passphrase);
    let reply;
    let message;
    try {
      const response = await post(path, { message: flow.request().toHex() }, reportRequest);
      if (!response.ok) throw new Error("fixture request rejected");
      reply = await response.json();
      message = Uint8Array.fromHex(reply.message);
    } catch (error) {
      flow.free();
      throw error;
    }
    try {
      return { proof: flow.finish(passphrase, message), challenge: reply.challenge };
    } catch (error) {
      if (Handshake === Login) throw new ClientVerificationError();
      throw error;
    }
  } finally {
    passphrase.fill(0);
  }
}

export async function registerFixture(passphrase, note, reportRequest) {
  const { proof } = await begin(Registration, "registration/start", passphrase, reportRequest);
  try {
    const sealed = await seal(proof, note);
    const response = await post("registration/finish", { message: proof.message().toHex(), sealed }, reportRequest);
    if (!response.ok) throw new Error("fixture registration rejected");
  } finally {
    proof.free();
  }
}

export async function unlockFixture(passphrase, { reportRequest, beforeFinish, rejectProof }) {
  const { challenge, proof } = await begin(Login, "login/start", passphrase, reportRequest);
  try {
    const message = proof.message();
    if (rejectProof) message[0] ^= 1; // A well-formed KE3 with the wrong MAC, for measurement.
    await beforeFinish();
    const response = await post("login/finish", { challenge, message: message.toHex() }, reportRequest);
    if (rejectProof && response.status === 401 && response.headers.has("X-Opaque-Lab-Isolate")) {
      if (await response.text() === "authentication failed") return null;
    }
    if (rejectProof || !response.ok) throw new Error("unexpected login response");
    return await open(proof, await response.json());
  } finally {
    proof.free();
  }
}
