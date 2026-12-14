import crypto from "node:crypto";

import { blake2b } from "@noble/hashes/blake2.js";
import { verify as sr25519Verify } from "@scure/sr25519";

const CHAT_REQUEST_CONTEXT = new TextEncoder().encode("chat-request");
const CHAT_SESSION_CONTEXT = new TextEncoder().encode("session");
const CHAT_REQUEST_CHANNEL_CONTEXT = new TextEncoder().encode("request");
const CHAT_RESPONSE_CHANNEL_CONTEXT = new TextEncoder().encode("response");
const CHAT_REQUEST_DAY_UNIX_OFFSET_SECS = 1_763_164_800;
const CHAT_REQUEST_IDENTITY_PROOF_CONTEXT = "mds-chat-request";
// chat-spec RFC-0007: the cancel proof context.
const CHAT_REQUEST_CANCEL_PROOF_CONTEXT = "mds-chat-request-cancel";

// Every vector below originates from a peer-controlled encrypted payload. Keep
// the limits close to the decoder so a valid compact length cannot turn into an
// unbounded loop or array before ingress has a chance to apply backpressure.
const MAX_MESSAGES_PER_REQUEST = 256;
const MAX_ATTACHMENTS_PER_MESSAGE = 32;
const MAX_MULTI_DEVICE_ENTRIES = 64;
const MAX_COIN_KEYS_PER_MESSAGE = 256;
const MAX_GENERIC_SCALE_VECTOR_ITEMS = 1_024;
const MAX_TOTAL_SCALE_VECTOR_ITEMS = 1_024;
const MAX_SCALE_BYTES = 512 * 1024;
const MAX_OPAQUE_MESSAGE_BYTES = 128 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_ID_BYTES = 256;
const MAX_URL_BYTES = 2 * 1024;
const MAX_MIME_BYTES = 256;
const MAX_PUSH_TOKEN_BYTES = 8 * 1024;
const MAX_THUMBNAIL_BYTES = 256 * 1024;
const MAX_ENCRYPTED_KEY_BYTES = 4 * 1024;
const MAX_SDP_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function concatBytes(...parts) {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const combined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

function newScaleVectorBudget() {
  return { remaining: MAX_TOTAL_SCALE_VECTOR_ITEMS };
}

function bytesToHex(bytes) {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function hexToBytes(hex) {
  const clean = hex.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error(`Invalid hex value: ${hex}`);
  }
  return Uint8Array.from(clean.match(/../g)?.map((part) => Number.parseInt(part, 16)) ?? []);
}

function normalizeHex(hex) {
  return hex.trim().toLowerCase().replace(/^0x/, "");
}

function blake2b32(data, key) {
  return blake2b(data, { dkLen: 32, key });
}

function scaleCompactEncodeLength(length) {
  if (length < 0) {
    throw new Error(`Invalid compact length: ${length}`);
  }
  if (length < 64) {
    return Uint8Array.of(length << 2);
  }
  if (length < 16_384) {
    const encoded = (length << 2) | 0x01;
    return Uint8Array.of(encoded & 0xff, encoded >> 8);
  }
  if (length < 1_073_741_824) {
    const encoded = (length << 2) | 0x02;
    return Uint8Array.of(
      encoded & 0xff,
      (encoded >> 8) & 0xff,
      (encoded >> 16) & 0xff,
      (encoded >> 24) & 0xff,
    );
  }
  throw new Error(`Compact length too large: ${length}`);
}

function scaleCompactDecode(bytes, offset = 0) {
  const first = bytes[offset];
  if (first == null) {
    throw new Error(`Missing compact byte at ${offset}`);
  }

  const mode = first & 0x03;
  if (mode === 0) {
    return { value: first >> 2, offset: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > bytes.length) {
      throw new Error(`Truncated SCALE compact value at ${offset}`);
    }
    return { value: ((first | (bytes[offset + 1] << 8)) >> 2), offset: offset + 2 };
  }
  if (mode === 2) {
    if (offset + 4 > bytes.length) {
      throw new Error(`Truncated SCALE compact value at ${offset}`);
    }
    const raw =
      first |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24);
    return { value: raw >>> 2, offset: offset + 4 };
  }

  const byteLength = (first >> 2) + 4;
  if (offset + 1 + byteLength > bytes.length) {
    throw new Error(`Truncated SCALE compact value at ${offset}`);
  }
  let value = 0n;
  for (let index = 0; index < byteLength; index += 1) {
    value |= BigInt(bytes[offset + 1 + index]) << BigInt(8 * index);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`SCALE compact value exceeds safe integer at ${offset}`);
  }
  return { value: Number(value), offset: offset + 1 + byteLength };
}

function scaleEncodeCompactBigInt(value) {
  const normalized = BigInt(value);
  if (normalized < 0n) {
    throw new Error(`Invalid compact integer: ${value}`);
  }
  if (normalized < 1n << 6n) {
    return Uint8Array.of(Number(normalized << 2n));
  }
  if (normalized < 1n << 14n) {
    const encoded = Number((normalized << 2n) | 0x01n);
    return Uint8Array.of(encoded & 0xff, (encoded >> 8) & 0xff);
  }
  if (normalized < 1n << 30n) {
    const encoded = Number((normalized << 2n) | 0x02n);
    return Uint8Array.of(
      encoded & 0xff,
      (encoded >> 8) & 0xff,
      (encoded >> 16) & 0xff,
      (encoded >> 24) & 0xff,
    );
  }

  const valueBytes = [];
  let remaining = normalized;
  while (remaining > 0n) {
    valueBytes.push(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  while (valueBytes.length < 4) {
    valueBytes.push(0);
  }
  if (valueBytes.length > 67) {
    throw new Error(`Compact integer too large: ${value}`);
  }

  return Uint8Array.of(((valueBytes.length - 4) << 2) | 0x03, ...valueBytes);
}

function scaleDecodeCompactBigIntAt(bytes, offset = 0) {
  const first = bytes[offset];
  if (first == null) {
    throw new Error(`Missing compact byte at ${offset}`);
  }

  const mode = first & 0x03;
  if (mode === 0) {
    return { value: BigInt(first >> 2), offset: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > bytes.length) {
      throw new Error(`Truncated SCALE compact integer at ${offset}`);
    }
    return {
      value: BigInt((first | (bytes[offset + 1] << 8)) >> 2),
      offset: offset + 2,
    };
  }
  if (mode === 2) {
    if (offset + 4 > bytes.length) {
      throw new Error(`Truncated SCALE compact integer at ${offset}`);
    }
    const raw =
      first |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24);
    return { value: BigInt(raw >>> 2), offset: offset + 4 };
  }

  const byteLength = (first >> 2) + 4;
  if (offset + 1 + byteLength > bytes.length) {
    throw new Error(`Truncated SCALE compact integer at ${offset}`);
  }
  let value = 0n;
  for (let index = 0; index < byteLength; index += 1) {
    value |= BigInt(bytes[offset + 1 + index]) << BigInt(8 * index);
  }
  return { value, offset: offset + 1 + byteLength };
}

export function scaleEncodeBytes(bytes) {
  return concatBytes(scaleCompactEncodeLength(bytes.length), bytes);
}

function scaleDecodeBytesAt(bytes, offset = 0, maxBytes = MAX_SCALE_BYTES, label = "SCALE bytes") {
  const length = scaleCompactDecode(bytes, offset);
  if (length.value > maxBytes) {
    throw new Error(`${label} exceeds maximum of ${maxBytes} bytes`);
  }
  const end = length.offset + length.value;
  if (end > bytes.length) {
    throw new Error(`SCALE bytes exceed buffer at ${offset}`);
  }
  return { value: bytes.slice(length.offset, end), offset: end };
}

function scaleEncodeString(value) {
  return scaleEncodeBytes(textEncoder.encode(value));
}

export function encodeChatRequestProofPayload(messageBytes, acceptorAccountId) {
  return concatBytes(messageBytes, scaleEncodeBytes(acceptorAccountId));
}

function scaleDecodeStringAt(bytes, offset = 0, maxBytes = MAX_TEXT_BYTES, label = "SCALE string") {
  const decoded = scaleDecodeBytesAt(bytes, offset, maxBytes, label);
  return { value: textDecoder.decode(decoded.value), offset: decoded.offset };
}

const decodeIdAt = (bytes, offset = 0, label = "message id") =>
  scaleDecodeStringAt(bytes, offset, MAX_ID_BYTES, label);
const fixedBytesAt = (bytes, offset, length, label) => {
  if (offset + length > bytes.length) throw new Error(`${label} exceeds buffer at ${offset}`);
  return { value: bytes.slice(offset, offset + length), offset: offset + length };
};

function scaleEncodeOption(encodedValue) {
  return encodedValue == null ? Uint8Array.of(0) : concatBytes(Uint8Array.of(1), encodedValue);
}

function scaleDecodeOptionAt(bytes, offset, decodeInner) {
  const tag = bytes[offset];
  if (tag === 0) {
    return { value: null, offset: offset + 1 };
  }
  if (tag !== 1) {
    throw new Error(`Invalid SCALE option tag ${tag} at ${offset}`);
  }
  return decodeInner(bytes, offset + 1);
}

function scaleEncodeArray(encodedItems) {
  return concatBytes(scaleCompactEncodeLength(encodedItems.length), ...encodedItems);
}

function scaleDecodeArrayAt(
  bytes,
  offset,
  decodeInner,
  maxItems = MAX_GENERIC_SCALE_VECTOR_ITEMS,
  label = "SCALE vector",
  budget = null,
) {
  const length = scaleCompactDecode(bytes, offset);
  if (length.value > maxItems) {
    throw new Error(`${label} exceeds maximum of ${maxItems} items`);
  }
  if (budget != null) {
    if (length.value > budget.remaining) {
      throw new Error(`${label} exceeds aggregate maximum of ${MAX_TOTAL_SCALE_VECTOR_ITEMS} items`);
    }
    budget.remaining -= length.value;
  }
  const items = new Array(length.value);
  let itemOffset = length.offset;
  for (let index = 0; index < length.value; index += 1) {
    const decoded = decodeInner(bytes, itemOffset);
    items[index] = decoded.value;
    itemOffset = decoded.offset;
  }
  return { value: items, offset: itemOffset };
}

function scaleEncodeUInt64(value) {
  const encoded = new Uint8Array(8);
  let remaining = BigInt(value);
  for (let index = 0; index < 8; index += 1) {
    encoded[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return encoded;
}

function scaleEncodeUInt32(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`Invalid SCALE u32: ${value}`);
  }
  return Uint8Array.of(
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  );
}

function scaleDecodeUInt32At(bytes, offset = 0) {
  if (offset + 4 > bytes.length) {
    throw new Error(`SCALE u32 exceeds buffer at ${offset}`);
  }
  let value = 0;
  for (let index = 0; index < 4; index += 1) {
    value += bytes[offset + index] * 2 ** (8 * index);
  }
  return { value, offset: offset + 4 };
}

function scaleDecodeUInt64At(bytes, offset = 0) {
  if (offset + 8 > bytes.length) {
    throw new Error(`SCALE u64 exceeds buffer at ${offset}`);
  }
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[offset + index]) << BigInt(8 * index);
  }
  return { value, offset: offset + 8 };
}

function chatTimestampNow() {
  return BigInt(Date.now());
}

export function makeAppUuid() {
  return crypto.randomUUID().toUpperCase();
}

// Desktop generates chat message IDs with nanoid at two lengths: nanoid(12)
// on the P2P chat-transport path and nanoid(32) on the product/local chat
// path (confirmed in polkadot-desktop; default URL-safe alphabet, no custom
// alphabet). Match both. Mobile uses a 36-char hyphenated UUID
// (crypto.randomUUID()), so neither length can collide with a real mobile ID.
const DESKTOP_NANOID_MESSAGE_ID_PATTERN = /^(?:[A-Za-z0-9_-]{12}|[A-Za-z0-9_-]{32})$/;

export function isDesktopNanoidMessageId(messageId) {
  return typeof messageId === "string" && DESKTOP_NANOID_MESSAGE_ID_PATTERN.test(messageId);
}

export function isDesktopLikeChatRequest(decodedRequest) {
  return isDesktopNanoidMessageId(decodedRequest?.messageId);
}

const X25519_PRIVATE_KEY_DER_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_PUBLIC_KEY_DER_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function requireX25519Key(key, label) {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error(`${label} must be 32 bytes`);
  }
  return key;
}

function x25519PrivateKeyObject(privateKey) {
  requireX25519Key(privateKey, "X25519 private key");
  return crypto.createPrivateKey({
    key: Buffer.concat([X25519_PRIVATE_KEY_DER_PREFIX, Buffer.from(privateKey)]),
    format: "der",
    type: "pkcs8",
  });
}

function x25519PublicKeyObject(publicKey) {
  requireX25519Key(publicKey, "X25519 public key");
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_PUBLIC_KEY_DER_PREFIX, Buffer.from(publicKey)]),
    format: "der",
    type: "spki",
  });
}

export function deriveX25519PrivateKey(rootSeed) {
  requireX25519Key(rootSeed, "bot root seed");
  const ecdhRoot = blake2b32(rootSeed, textEncoder.encode("ecdh"));
  const chatChainCode = new Uint8Array(32);
  chatChainCode.set(scaleEncodeBytes(textEncoder.encode("chat")));
  // The app roots this tree in BIP39 entropy. Bots retain only BOT_SEED_HEX at
  // runtime, so registration and transport deliberately root it in that
  // 32-byte mini-secret instead. Interop requires their published key to match
  // each other; it does not require matching a mobile wallet's mnemonic tree.
  return blake2b32(ecdhRoot, chatChainCode);
}

export function x25519PublicKeyFromPrivateKey(privateKey) {
  const der = crypto.createPublicKey(x25519PrivateKeyObject(privateKey)).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(der.length - 32));
}

export function generateX25519Keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("x25519");
  const privateDer = privateKey.export({ format: "der", type: "pkcs8" });
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey: new Uint8Array(privateDer.subarray(privateDer.length - 32)),
    publicKey: new Uint8Array(publicDer.subarray(publicDer.length - 32)),
  };
}

export function x25519SharedSecret(privateKey, peerPublicKey) {
  let sharedSecret;
  try {
    sharedSecret = new Uint8Array(crypto.diffieHellman({
      privateKey: x25519PrivateKeyObject(privateKey),
      publicKey: x25519PublicKeyObject(peerPublicKey),
    }));
  } catch (error) {
    throw new Error("X25519 agreement rejected the peer public key", { cause: error });
  }
  if (sharedSecret.every((byte) => byte === 0)) {
    throw new Error("X25519 agreement rejected an all-zero shared secret");
  }
  return sharedSecret;
}

export function encodeAccountEcdhKey(value) {
  if (value?.kind === "unsupported") {
    if (!(value.raw instanceof Uint8Array) || value.raw.length !== 65) {
      throw new Error("Unsupported on-chain encryption key must retain 65 raw bytes");
    }
    return value.raw.slice();
  }
  const publicKey = value?.kind === "x25519" ? value.publicKey : value;
  requireX25519Key(publicKey, "X25519 public key");
  const container = new Uint8Array(65);
  container.set(publicKey, 1);
  return container;
}

export function decodeAccountEcdhKey(container) {
  if (!(container instanceof Uint8Array) || container.length !== 65) {
    throw new Error("On-chain encryption key must be 65 bytes");
  }
  if (container[0] !== 0) {
    return { kind: "unsupported", raw: container.slice() };
  }
  // RFC004 reserves the trailing 32 bytes for future use; readers ignore it.
  return { kind: "x25519", publicKey: container.slice(1, 33) };
}

export function aeadKeyFromSharedSecret(sharedSecret) {
  requireX25519Key(sharedSecret, "X25519 shared secret");
  return new Uint8Array(crypto.hkdfSync(
    "sha256",
    Buffer.from(sharedSecret),
    Buffer.alloc(0),
    Buffer.alloc(0),
    32,
  ));
}

export function chacha20Poly1305EncryptRawKey(rawKey, data, nonce = crypto.randomBytes(12)) {
  requireX25519Key(rawKey, "ChaCha20-Poly1305 key");
  if (!(nonce instanceof Uint8Array) || nonce.length !== 12) {
    throw new Error("ChaCha20-Poly1305 nonce must be 12 bytes");
  }
  const cipher = crypto.createCipheriv("chacha20-poly1305", Buffer.from(rawKey), Buffer.from(nonce), { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(data)), cipher.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from(nonce), ciphertext, cipher.getAuthTag()]));
}

function chacha20Poly1305Encrypt(sharedSecret, data) {
  return chacha20Poly1305EncryptRawKey(aeadKeyFromSharedSecret(sharedSecret), data);
}

export function chacha20Poly1305DecryptRawKey(rawKey, encryptedData) {
  requireX25519Key(rawKey, "ChaCha20-Poly1305 key");
  const encrypted = Buffer.from(encryptedData);
  if (encrypted.length < 28) {
    throw new Error("ChaCha20-Poly1305 payload is too short");
  }

  const nonce = encrypted.subarray(0, 12);
  const tag = encrypted.subarray(encrypted.length - 16);
  const ciphertext = encrypted.subarray(12, encrypted.length - 16);
  const decipher = crypto.createDecipheriv("chacha20-poly1305", Buffer.from(rawKey), nonce, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

export function chacha20Poly1305Decrypt(sharedSecret, encryptedData) {
  return chacha20Poly1305DecryptRawKey(aeadKeyFromSharedSecret(sharedSecret), encryptedData);
}

export function makePeerSession({
  ownAccountId,
  peerAccountId,
  peerIdentifierKey,
  ownX25519PrivateKey,
  ownDeviceX25519PrivateKey = ownX25519PrivateKey,
  peerDevices = [],
  ownPin = null,
  peerPin = null,
}) {
  const sharedSecret = x25519SharedSecret(ownDeviceX25519PrivateKey, peerIdentifierKey);
  const identitySharedSecret = x25519SharedSecret(ownX25519PrivateKey, peerIdentifierKey);
  const deviceInfos = peerDevices.map((device) => {
    const statementAccountId = typeof device.statementAccountId === "string"
      ? hexToBytes(device.statementAccountId)
      : device.statementAccountId;
    const encryptionPublicKey = typeof device.encryptionPublicKey === "string"
      ? hexToBytes(device.encryptionPublicKey)
      : device.encryptionPublicKey;
    const deviceSharedSecret = x25519SharedSecret(ownDeviceX25519PrivateKey, encryptionPublicKey);
    const incomingSharedSecret = x25519SharedSecret(ownX25519PrivateKey, encryptionPublicKey);
    const incoming = makeSessionParts(
      ownAccountId,
      statementAccountId,
      incomingSharedSecret,
      ownPin,
      peerPin,
    );

    return {
      statementAccountId,
      statementAccountIdHex: normalizeHex(bytesToHex(statementAccountId)),
      encryptionPublicKey,
      encryptionPublicKeyHex: normalizeHex(bytesToHex(encryptionPublicKey)),
      sharedSecret: deviceSharedSecret,
      incomingSharedSecret,
      incomingSession: {
        ...incoming,
        sharedSecret: incomingSharedSecret,
        multiDeviceKeySharedSecret: deviceSharedSecret,
        multiDevicePeerPublicKey: encryptionPublicKey,
        peerStatementAccountId: statementAccountId,
      },
    };
  });

  const session = makeSessionParts(ownAccountId, peerAccountId, sharedSecret, ownPin, peerPin);
  const identitySession = makeSessionParts(ownAccountId, peerAccountId, identitySharedSecret, ownPin, peerPin);
  return {
    ...session,
    sharedSecret,
    identitySharedSecret,
    identitySession: { ...identitySession, sharedSecret: identitySharedSecret },
    multiDeviceKeySharedSecret: deviceInfos[0]?.sharedSecret ?? sharedSecret,
    ownDeviceX25519PrivateKey,
    ownAccountId,
    peerAccountId,
    peerIdentifierKey,
    peerDevices: deviceInfos,
    incomingDeviceSessions: deviceInfos.map((device) => device.incomingSession),
  };
}

function makeSessionParts(ownAccountId, peerAccountId, sharedSecret, ownPin, peerPin) {
  const ownParameter = makeRawSessionParameter(ownAccountId, peerAccountId, ownPin, peerPin);
  const peerParameter = makeRawSessionParameter(peerAccountId, ownAccountId, peerPin, ownPin);
  const ownSessionId = blake2b32(concatBytes(CHAT_SESSION_CONTEXT, ownParameter), sharedSecret);
  const peerSessionId = blake2b32(concatBytes(CHAT_SESSION_CONTEXT, peerParameter), sharedSecret);
  const requestChannel = blake2b32(CHAT_REQUEST_CHANNEL_CONTEXT, ownSessionId);
  const responseChannel = blake2b32(CHAT_RESPONSE_CHANNEL_CONTEXT, ownSessionId);
  const peerRequestChannel = blake2b32(CHAT_REQUEST_CHANNEL_CONTEXT, peerSessionId);
  const incomingRequestChannel = chatRequestChannel(peerParameter, sharedSecret);
  const outgoingRequestChannel = chatRequestChannel(ownParameter, sharedSecret);

  return {
    ownAccountId,
    peerAccountId,
    sharedSecret,
    ownParameter,
    peerParameter,
    ownSessionId,
    peerSessionId,
    requestChannel,
    responseChannel,
    peerRequestChannel,
    incomingRequestChannel,
    outgoingRequestChannel,
  };
}

function makeRawSessionParameter(firstAccountId, secondAccountId, firstPin, secondPin) {
  return concatBytes(
    firstAccountId,
    secondAccountId,
    makePinPart(firstPin),
    makePinPart(secondPin),
  );
}

function makePinPart(pin) {
  return pin == null ? textEncoder.encode("/") : textEncoder.encode(`/${pin}`);
}

function chatRequestChannel(sessionParameter, sharedSecret) {
  return blake2b32(concatBytes(CHAT_REQUEST_CONTEXT, sessionParameter), sharedSecret);
}

export function chatRequestDayFromUnixSeconds(unixSeconds) {
  const timestampDiff = unixSeconds - CHAT_REQUEST_DAY_UNIX_OFFSET_SECS;
  if (timestampDiff < 0) {
    return null;
  }
  return Math.floor(timestampDiff / 86_400);
}

export function chatRequestAllPeerStatementsTopic(accountId) {
  return blake2b32(concatBytes(scaleEncodeBytes(CHAT_REQUEST_CONTEXT), scaleEncodeBytes(accountId)));
}

export function chatRequestPaginationTopic(accountId, day) {
  return blake2b32(
    concatBytes(
      scaleEncodeBytes(CHAT_REQUEST_CONTEXT),
      scaleEncodeBytes(accountId),
      scaleEncodeUInt64(BigInt(day)),
    ),
  );
}

// chat-spec RFC-0007: the sender's cancel of request `messageId` (the request
// id), signed and enveloped like a request. timestamp must exceed the request's.
export function encodeNativeChatRequestCancel({
  walletPair,
  botAccountId,
  botIdentifierKey,
  ownX25519PrivateKey,
  messageId,
  timestamp = chatTimestampNow(),
}) {
  if (typeof messageId !== "string" || messageId.length === 0) throw new Error("a cancel needs the request id");
  const proof = chatRequestCancelProof(walletPair.publicKey, messageId, x25519SharedSecret(ownX25519PrivateKey, botIdentifierKey));
  const messageBytes = concatBytes(
    scaleEncodeString(messageId),
    scaleEncodeUInt64(BigInt(timestamp)),
    Uint8Array.of(2),
    walletPair.publicKey,
    proof,
  );
  const signature = walletPair.sign(encodeChatRequestProofPayload(messageBytes, botAccountId));
  const remoteModel = concatBytes(messageBytes, Uint8Array.of(0), signature, walletPair.publicKey);
  const envelopeKey = generateX25519Keypair();
  const encrypted = chacha20Poly1305Encrypt(x25519SharedSecret(envelopeKey.privateKey, botIdentifierKey), remoteModel);
  const statementData = concatBytes(scaleEncodeBytes(envelopeKey.publicKey), scaleEncodeBytes(encrypted));
  const payload = scaleEncodeBytes(statementData);
  return { messageId, payload, scaleEncodedPayload: payload, statementData };
}

export function encodeNativeChatRequestV2({
  walletPair,
  botAccountId,
  botIdentifierKey,
  ownX25519PrivateKey,
  ownDeviceX25519PublicKey,
  text,
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
}) {
  requireX25519Key(ownDeviceX25519PublicKey, "device X25519 public key");
  const identitySharedSecret = x25519SharedSecret(ownX25519PrivateKey, botIdentifierKey);
  const identityProof = blake2b32(
    concatBytes(
      walletPair.publicKey,
      walletPair.publicKey,
      scaleEncodeString(CHAT_REQUEST_IDENTITY_PROOF_CONTEXT),
    ),
    identitySharedSecret,
  );
  const messageBytes = concatBytes(
    scaleEncodeString(messageId),
    scaleEncodeUInt64(BigInt(timestamp)),
    Uint8Array.of(1),
    walletPair.publicKey,
    identityProof,
    ownDeviceX25519PublicKey,
    Uint8Array.of(0),
    Uint8Array.of(1),
    Uint8Array.of(1),
    scaleEncodeString(text),
    Uint8Array.of(0),
  );
  const proofPayload = encodeChatRequestProofPayload(messageBytes, botAccountId);
  const signature = walletPair.sign(proofPayload);
  const remoteModel = concatBytes(
    messageBytes,
    Uint8Array.of(0),
    signature,
    walletPair.publicKey,
  );
  const envelopeKey = generateX25519Keypair();
  const encrypted = chacha20Poly1305Encrypt(x25519SharedSecret(envelopeKey.privateKey, botIdentifierKey), remoteModel);
  const statementData = concatBytes(scaleEncodeBytes(envelopeKey.publicKey), scaleEncodeBytes(encrypted));
  const payload = scaleEncodeBytes(statementData);
  return {
    messageId,
    payload,
    scaleEncodedPayload: payload,
    statementData,
    envelopeIdentifierKeyHex: normalizeHex(bytesToHex(envelopeKey.publicKey)),
  };
}

export function decodeEncryptedChatRequestPayload(payload, ownX25519PrivateKey, ownAccountId) {
  let remotePayloadBytes = payload;
  try {
    const wrapped = scaleDecodeBytesAt(payload, 0, MAX_SCALE_BYTES, "encrypted chat request");
    if (wrapped.offset === payload.length) {
      remotePayloadBytes = wrapped.value;
    }
  } catch {
    remotePayloadBytes = payload;
  }

  let offset = 0;
  const encryptionPubKey = scaleDecodeBytesAt(remotePayloadBytes, offset, 32, "chat request encryption key");
  if (encryptionPubKey.value.length !== 32) throw new Error("invalid chat request encryption key length");
  offset = encryptionPubKey.offset;
  const encryptedData = scaleDecodeBytesAt(remotePayloadBytes, offset, MAX_SCALE_BYTES, "chat request ciphertext");
  if (encryptedData.offset !== remotePayloadBytes.length) {
    throw new Error("Encrypted chat request model has trailing bytes");
  }

  const requestSharedSecret = x25519SharedSecret(ownX25519PrivateKey, encryptionPubKey.value);
  const decrypted = chacha20Poly1305Decrypt(requestSharedSecret, encryptedData.value);
  const remoteModel = decodeChatRequestRemoteModel(decrypted, newScaleVectorBudget());
  const proofPayload = encodeChatRequestProofPayload(remoteModel.messageBytes, ownAccountId);
  const isValid = sr25519Verify(proofPayload, remoteModel.proof.signature, remoteModel.proof.signer);

  if (!isValid) {
    throw new Error("Invalid chat request proof");
  }

  return {
    ...remoteModel.message,
    peerAccountId: remoteModel.message.identityProof?.identityAccountId ?? remoteModel.proof.signer,
    peerAccountIdHex: normalizeHex(bytesToHex(remoteModel.message.identityProof?.identityAccountId ?? remoteModel.proof.signer)),
    peerStatementAccountId: remoteModel.proof.signer,
    peerStatementAccountIdHex: normalizeHex(bytesToHex(remoteModel.proof.signer)),
    encryptionPubKeyHex: normalizeHex(bytesToHex(encryptionPubKey.value)),
    proofSigner: remoteModel.proof.signer,
    requestProofFormat: "app-scale",
  };
}

export function verifyChatRequestIdentityProof(decodedRequest, ownX25519PrivateKey, peerIdentityPublicKey) {
  if (decodedRequest.identityProof == null) {
    return true;
  }

  const sharedSecret = x25519SharedSecret(ownX25519PrivateKey, peerIdentityPublicKey);
  const payload = concatBytes(
    decodedRequest.identityProof.identityAccountId,
    decodedRequest.peerStatementAccountId,
    scaleEncodeString(CHAT_REQUEST_IDENTITY_PROOF_CONTEXT),
  );
  const expected = blake2b32(payload, sharedSecret);
  return Buffer.from(expected).equals(Buffer.from(decodedRequest.identityProof.proof));
}

// chat-spec RFC-0007: proof = khash(K(A, B), CancelProofPayload {
//   identityAccountId: [u8; 32], requestId: String, context: String }).
export function chatRequestCancelProof(identityAccountId, requestId, sharedSecret) {
  return blake2b32(concatBytes(
    identityAccountId,
    scaleEncodeString(requestId),
    scaleEncodeString(CHAT_REQUEST_CANCEL_PROOF_CONTEXT),
  ), sharedSecret);
}
export function verifyChatRequestCancelProof(decodedCancel, ownX25519PrivateKey, peerIdentityPublicKey) {
  if (decodedCancel?.requestContentVersion !== "cancel" || decodedCancel.identityProof == null) return false;
  const sharedSecret = x25519SharedSecret(ownX25519PrivateKey, peerIdentityPublicKey);
  const expected = chatRequestCancelProof(decodedCancel.identityProof.identityAccountId, decodedCancel.messageId, sharedSecret);
  return Buffer.from(expected).equals(Buffer.from(decodedCancel.identityProof.proof));
}

function decodeChatRequestRemoteModel(bytes, budget) {
  const message = decodeChatRequestMessageAt(bytes, 0, budget);
  const proof = decodeStatementProofAt(bytes, message.offset);
  return {
    message: message.value,
    messageBytes: bytes.slice(0, message.offset),
    proof: proof.value,
    offset: proof.offset,
  };
}

function decodeChatRequestMessageAt(bytes, offset = 0, budget = newScaleVectorBudget()) {
  const start = offset;
  const messageId = decodeIdAt(bytes, offset, "chat request id");
  offset = messageId.offset;
  const timestamp = scaleDecodeUInt64At(bytes, offset);
  offset = timestamp.offset;
  const version = bytes[offset];
  if (version !== 0 && version !== 1 && version !== 2) {
    throw new Error(`Unsupported chat request content version: ${version}`);
  }
  offset += 1;

  // chat-spec RFC-0007: cancel(RequestContentCancel { identityProof }) -> 2.
  // messageId names the cancelled request; no welcome, no push token.
  if (version === 2) {
    const identityAccountId = fixedBytesAt(bytes, offset, 32, "cancel identity account id");
    const proof = fixedBytesAt(bytes, identityAccountId.offset, 32, "cancel identity proof");
    offset = proof.offset;
    return {
      value: {
        messageId: messageId.value,
        timestamp: Number(timestamp.value),
        text: "",
        welcomeMessage: null,
        pushToken: null,
        requestContentVersion: "cancel",
        identityProof: { identityAccountId: identityAccountId.value, proof: proof.value },
        deviceEncPubKey: null,
        deviceEncPubKeyHex: null,
      },
      messageBytes: bytes.slice(start, offset),
      offset,
    };
  }

  let identityProof = null;
  let deviceEncPubKey = null;
  if (version === 1) {
    const identityAccountId = fixedBytesAt(bytes, offset, 32, "identity account id");
    offset = identityAccountId.offset;
    const proof = fixedBytesAt(bytes, offset, 32, "identity proof");
    offset = proof.offset;
    const deviceKey = fixedBytesAt(bytes, offset, 32, "device encryption key");
    offset = deviceKey.offset;
    deviceEncPubKey = deviceKey.value;
    identityProof = { identityAccountId: identityAccountId.value, proof: proof.value };
  }

  const pushToken = scaleDecodeOptionAt(bytes, offset, decodeRemoteTokenContentAt);
  offset = pushToken.offset;
  const welcomeMessage = scaleDecodeOptionAt(bytes, offset, (data, itemOffset) => decodeRichTextAt(data, itemOffset, budget));
  offset = welcomeMessage.offset;

  return {
    value: {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      text: welcomeMessage.value?.text ?? "",
      welcomeMessage: welcomeMessage.value,
      pushToken: pushToken.value,
      requestContentVersion: version === 0 ? "v1" : "v2",
      identityProof,
      deviceEncPubKey,
      deviceEncPubKeyHex: deviceEncPubKey == null ? null : normalizeHex(bytesToHex(deviceEncPubKey)),
    },
    messageBytes: bytes.slice(start, offset),
    offset,
  };
}

function decodeRemoteTokenContentAt(bytes, offset) {
  const token = scaleDecodeBytesAt(bytes, offset, MAX_PUSH_TOKEN_BYTES, "push token");
  const pushType = bytes[token.offset];
  return {
    value: { token: token.value, pushType },
    offset: token.offset + 1,
  };
}

function decodeRichTextAt(bytes, offset, budget = newScaleVectorBudget()) {
  const text = scaleDecodeOptionAt(bytes, offset, scaleDecodeStringAt);
  offset = text.offset;
  const attachments = scaleDecodeOptionAt(bytes, offset, (data, itemOffset) => decodeAttachmentsAt(data, itemOffset, budget));
  return {
    value: { text: text.value, attachments: attachments.value },
    offset: attachments.offset,
  };
}

function decodeAttachmentsAt(bytes, offset, budget) {
  return scaleDecodeArrayAt(
    bytes,
    offset,
    (data, itemOffset) => decodeFileVariantAt(data, itemOffset, budget),
    MAX_ATTACHMENTS_PER_MESSAGE,
    "attachments",
    budget,
  );
}

// Attachment layout mirrors the mobile app's FileVariant (ChatRichRemoteContent
// .swift), plus spec 0014's `bulletin` (index 1). Unknown enum tags throw on
// purpose: the per-message try/catch in decodeOpaqueMessageAt turns the
// message undecodable without hurting the batch.
function decodeFileVariantAt(bytes, offset, budget) {
  const variantTag = bytes[offset];
  if (variantTag === FILE_VARIANTS.bulletin) return decodeBulletinFileAt(bytes, offset + 1, budget);
  if (variantTag !== FILE_VARIANTS.p2pMixnet) {
    throw new Error(`Unsupported FileVariant tag ${variantTag} at ${offset}`);
  }
  const identifier = scaleDecodeBytesAt(bytes, offset + 1, 32, "attachment identifier");
  if (identifier.value.length !== 32) throw new Error("attachment identifier must be 32 bytes");
  const claimTicket = scaleDecodeBytesAt(bytes, identifier.offset, 32, "attachment claim ticket");
  if (claimTicket.value.length !== 32) throw new Error("attachment claim ticket must be 32 bytes");
  const node = decodeNodeEndpointAt(bytes, claimTicket.offset);
  const meta = decodeFileMetaAt(bytes, node.offset);
  return {
    value: {
      kind: "p2pMixnetFile",
      identifier: identifier.value,
      identifierHex: normalizeHex(bytesToHex(identifier.value)),
      claimTicket: claimTicket.value,
      wssUrl: node.value,
      ...meta.value,
    },
    offset: meta.offset,
  };
}

// compactedMessages (19), chat-spec RFC 0002 (open PR #4) as both phone apps
// ship it (Android ChatMessageStatementContent.CompactionCommit, iOS
// CompactedMessagesContent): when a request would exceed the statement size
// limit (50 KiB since 2026-11-30), the sender uploads the messages to a HOP
// node and sends this reference instead. The HOP entry is the versioned
// inline root (00 00 ++ Vec<u8>) holding a SCALE Vec<Vec<u8>> of whole
// message encodings, in send order (decodeCompactionBatch).
export const COMPACTED_MESSAGES_CONTENT_KIND = 19;
// One HOP entry: a 2 MB chunk minus the 64-byte envelope margin.
export const COMPACTION_BATCH_MAX_BYTES = 2_000_000 - 64;
const MAX_MESSAGES_PER_COMPACTION_BATCH = 4_096;

function decodeCompactionCommitAt(bytes, offset) {
  const identifier = scaleDecodeBytesAt(bytes, offset, 32, "compaction claim identifier");
  if (identifier.value.length !== 32) throw new Error("compaction claim identifier must be 32 bytes");
  const claimTicket = scaleDecodeBytesAt(bytes, identifier.offset, 32, "compaction claim ticket");
  if (claimTicket.value.length !== 32) throw new Error("compaction claim ticket must be 32 bytes");
  const node = decodeNodeEndpointAt(bytes, claimTicket.offset);
  return {
    value: {
      identifier: identifier.value,
      identifierHex: normalizeHex(bytesToHex(identifier.value)),
      claimTicket: claimTicket.value,
      wssUrl: node.value,
    },
    offset: node.offset,
  };
}

// A whole compactedMessages message, as a phone sends it. The bot never
// compacts its own sends; this exists for tests and the sandbox phone.
export function encodeOpaqueCompactedMessagesMessage({ messageId = makeAppUuid(), timestamp = chatTimestampNow(), identifier, claimTicket, wssUrl }) {
  if (identifier?.length !== 32) throw new Error("compaction claim identifier must be 32 bytes");
  if (claimTicket?.length !== 32) throw new Error("compaction claim ticket must be 32 bytes");
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(COMPACTED_MESSAGES_CONTENT_KIND),
      scaleEncodeBytes(identifier),
      scaleEncodeBytes(claimTicket),
      Uint8Array.of(0),
      scaleEncodeString(wssUrl),
    ),
  });
}

// A compaction entry's plaintext from opaque (length-prefixed) messages, as a
// phone builds it. For tests and the sandbox phone.
export function encodeCompactionBatch(opaques) {
  return concatBytes(scaleCompactEncodeLength(opaques.length), ...opaques);
}

// The plaintext of a compaction entry: SCALE Vec<Vec<u8>>, each item one whole
// message encoding. Decoded per message like a request batch (one undecodable
// message does not hurt the rest), but with the entry's own limits: a
// compacted message can be larger than any message a statement could carry,
// which is why it was compacted. Each message gets a fresh vector budget.
// A nested compactedMessages item is returned as is; the caller expands it.
export function decodeCompactionBatch(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error("compaction batch must be bytes");
  if (bytes.length > COMPACTION_BATCH_MAX_BYTES) throw new Error("compaction batch exceeds one HOP entry");
  const decoded = scaleDecodeArrayAt(
    bytes,
    0,
    (data, itemOffset) => {
      const opaque = scaleDecodeBytesAt(data, itemOffset, COMPACTION_BATCH_MAX_BYTES, "compacted message");
      let message;
      try {
        message = decodeRemoteMessage(opaque.value, newScaleVectorBudget());
      } catch (error) {
        message = { kind: "undecodable", error: error instanceof Error ? error.message : String(error) };
      }
      return { value: message, offset: opaque.offset };
    },
    MAX_MESSAGES_PER_COMPACTION_BATCH,
    "compaction batch",
  );
  if (decoded.offset !== bytes.length) throw new Error("compaction batch has trailing bytes");
  return decoded.value;
}

function decodeNodeEndpointAt(bytes, offset) {
  const tag = bytes[offset];
  if (tag !== 0) {
    throw new Error(`Unsupported NodeEndpoint tag ${tag} at ${offset}`);
  }
  return scaleDecodeStringAt(bytes, offset + 1, MAX_URL_BYTES, "attachment node URL");
}

function decodeFileMetaAt(bytes, offset) {
  const tag = bytes[offset];
  if (tag !== 0 && tag !== 1 && tag !== 2) {
    throw new Error(`Unsupported FileMeta tag ${tag} at ${offset}`);
  }
  const mimeType = scaleDecodeStringAt(bytes, offset + 1, MAX_MIME_BYTES, "attachment MIME type");
  const fileSize = scaleDecodeUInt32At(bytes, mimeType.offset);
  const general = { mimeType: mimeType.value, fileSize: fileSize.value };
  if (tag === 0) {
    return { value: { fileKind: "general", ...general }, offset: fileSize.offset };
  }
  if (tag === 1) {
    const width = scaleDecodeUInt32At(bytes, fileSize.offset);
    const height = scaleDecodeUInt32At(bytes, width.offset);
    const thumbnail = scaleDecodeOptionAt(bytes, height.offset, (data, itemOffset) =>
      scaleDecodeBytesAt(data, itemOffset, MAX_THUMBNAIL_BYTES, "attachment thumbnail"));
    return {
      value: { fileKind: "image", ...general, width: width.value, height: height.value, thumbnail: thumbnail.value },
      offset: thumbnail.offset,
    };
  }
  const duration = scaleDecodeUInt32At(bytes, fileSize.offset);
  const thumbnail = scaleDecodeOptionAt(bytes, duration.offset, (data, itemOffset) =>
    scaleDecodeBytesAt(data, itemOffset, MAX_THUMBNAIL_BYTES, "attachment thumbnail"));
  return {
    value: { fileKind: "video", ...general, duration: duration.value, thumbnail: thumbnail.value },
    offset: thumbnail.offset,
  };
}

function decodeStatementProofAt(bytes, offset = 0) {
  const proofKind = bytes[offset];
  if (proofKind !== 0) {
    throw new Error(`Unsupported statement proof kind: ${proofKind}`);
  }
  const signatureStart = offset + 1;
  const signature = fixedBytesAt(bytes, signatureStart, 64, "statement proof signature");
  const signer = fixedBytesAt(bytes, signature.offset, 32, "statement proof signer");
  return {
    value: {
      kind: "sr25519",
      signature: signature.value,
      signer: signer.value,
    },
    offset: signer.offset,
  };
}

export function encodeOpaqueTextMessage({ messageId = makeAppUuid(), timestamp = chatTimestampNow(), text }) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(0), scaleEncodeString(text)),
  });
}

// RichText on the wire: Option<String> text, Option<Vec<FileVariant>> attachments.
// Only the p2pMixnetFile variant currently exists in the mobile clients. Keep
// this encoder strict: a malformed outgoing attachment would be encrypted and
// accepted by the statement store but become unreadable to the recipient.
function encodeFileVariant(attachment) {
  if (attachment?.kind === "bulletinFile") return concatBytes(Uint8Array.of(FILE_VARIANTS.bulletin), encodeBulletinFile(attachment));
  const identifier = attachment?.identifier;
  const claimTicket = attachment?.claimTicket;
  if (!(identifier instanceof Uint8Array) || identifier.length !== 32) {
    throw new Error("outgoing attachment identifier must be 32 bytes");
  }
  if (!(claimTicket instanceof Uint8Array) || claimTicket.length !== 32) {
    throw new Error("outgoing attachment claim ticket must be 32 bytes");
  }
  const wssUrl = String(attachment?.wssUrl ?? "");
  if (!wssUrl || textEncoder.encode(wssUrl).length > MAX_URL_BYTES) {
    throw new Error("outgoing attachment node URL is invalid");
  }
  const mimeType = String(attachment?.mimeType ?? attachment?.mime ?? "");
  if (!mimeType || textEncoder.encode(mimeType).length > MAX_MIME_BYTES) {
    throw new Error("outgoing attachment MIME type is invalid");
  }
  const fileSize = Number(attachment?.fileSize ?? attachment?.size);
  if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > 0xffff_ffff) {
    throw new Error("outgoing attachment size is invalid");
  }
  const base = [
    Uint8Array.of(0), // FileVariant::P2PMixnetFile
    scaleEncodeBytes(identifier),
    scaleEncodeBytes(claimTicket),
    Uint8Array.of(0), // NodeEndpoint::Url
    scaleEncodeString(wssUrl),
  ];
  const fileKind = attachment?.fileKind ?? "general";
  if (fileKind === "general") {
    return concatBytes(...base, Uint8Array.of(0), scaleEncodeString(mimeType), scaleEncodeUInt32(fileSize));
  }
  const thumbnail = attachment?.thumbnail;
  const encodedThumbnail = thumbnail == null
    ? Uint8Array.of(0)
    : thumbnail instanceof Uint8Array && thumbnail.length <= MAX_THUMBNAIL_BYTES
      ? scaleEncodeOption(scaleEncodeBytes(thumbnail))
      : (() => { throw new Error("outgoing attachment thumbnail is invalid"); })();
  if (fileKind === "image") {
    const width = Number(attachment?.width);
    const height = Number(attachment?.height);
    return concatBytes(
      ...base,
      Uint8Array.of(1), scaleEncodeString(mimeType), scaleEncodeUInt32(fileSize),
      scaleEncodeUInt32(width), scaleEncodeUInt32(height), encodedThumbnail,
    );
  }
  if (fileKind === "video") {
    const duration = Number(attachment?.duration);
    return concatBytes(
      ...base,
      Uint8Array.of(2), scaleEncodeString(mimeType), scaleEncodeUInt32(fileSize),
      scaleEncodeUInt32(duration), encodedThumbnail,
    );
  }
  throw new Error(`unsupported outgoing attachment kind: ${fileKind}`);
}

function encodeRichText(text, attachments = null) {
  if (text != null && typeof text !== "string") throw new Error("rich text must be a string or null");
  if (text != null && textEncoder.encode(text).length > MAX_TEXT_BYTES) throw new Error("rich text exceeds maximum length");
  if (attachments != null && (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS_PER_MESSAGE)) {
    throw new Error("outgoing attachments exceed maximum");
  }
  // Spec 0014: the whole message must decode on every receiving device, so
  // one RichText never mixes the HOP and Bulletin rails.
  const bulletinItems = (attachments ?? []).filter((a) => a?.kind === "bulletinFile").length;
  if (bulletinItems > 0 && bulletinItems !== attachments.length) throw new Error("a rich text never mixes p2pMixnet and bulletin files");
  if (bulletinItems > ATTACHMENT_LIMITS.items) throw new Error(`a rich text carries at most ${ATTACHMENT_LIMITS.items} bulletin files`);
  if (bulletinItems > 0 && text != null && textEncoder.encode(text).length > ATTACHMENT_LIMITS.captionBytes) {
    throw new Error(`a bulletin file caption is at most ${ATTACHMENT_LIMITS.captionBytes} bytes`);
  }
  const encoded = concatBytes(
    scaleEncodeOption(text == null ? null : scaleEncodeString(text)),
    scaleEncodeOption(attachments == null ? null : scaleEncodeArray(attachments.map(encodeFileVariant))),
  );
  if (bulletinItems > 0 && encoded.length > ATTACHMENT_LIMITS.contentBytes) {
    throw new Error(`rich text content is ${encoded.length} bytes; the limit is ${ATTACHMENT_LIMITS.contentBytes}`);
  }
  return encoded;
}

export function encodeOpaqueRichTextMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  text = null,
  attachments = [],
}) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    throw new Error("outgoing rich text requires at least one attachment");
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(15), encodeRichText(text, attachments)),
  });
}

export function encodeOpaqueReactionMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  targetMessageId,
  emoji,
  removed = false,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(removed ? 5 : 4),
      scaleEncodeString(targetMessageId),
      scaleEncodeString(emoji),
    ),
  });
}

export function encodeOpaqueReplyMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  replyToMessageId,
  text,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(7), scaleEncodeString(replyToMessageId), encodeRichText(text)),
  });
}

export function encodeOpaqueEditedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  targetMessageId,
  text,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(12), scaleEncodeString(targetMessageId), encodeRichText(text)),
  });
}

// RFC-0003 message deletion: DeletedContent { messageId: UUID } — the
// sender's own message being retracted. The RFC text claims index 20, but 20
// is DeviceChatAccepted (mds.md; @novasamatech/host-chat) and 19 is reserved
// for RFC-0002. The RFC's own rule (Unresolved Question 6: "whatever is next
// free at merge time") gives 21. Change it here only, if the spec settles on
// another number.
export const DELETED_CONTENT_KIND = 21;

export function encodeOpaqueDeletedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  targetMessageId,
}) {
  if (typeof targetMessageId !== "string" || targetMessageId.length === 0) {
    throw new Error("deletion needs a target message id");
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(DELETED_CONTENT_KIND), scaleEncodeString(targetMessageId)),
  });
}

// Spec 0006 buttons (polkadot-chat-desktop docs/spec/0006-buttons.md).
// Provisional kinds from the desktop spec set (kinds.md, range 240-249):
//   buttons(ButtonsContent)         -> 242
//   buttonPress(ButtonPressContent) -> 243
// ButtonsContent { text: String, rows: Vec<Vec<Button>>, oneShot: bool }
// Button { label: String, action: Action }
// Action { command(String)=0 | callback(Bytes)=1 | url(String)=2 | tx(Bytes)=3 }
// ButtonPressContent { messageId: String, row: u8, index: u8, payload: Bytes }
// An action is one of { command }, { callback: Uint8Array }, { url },
// { tx: Uint8Array | TxIntent }; on decode `tx` stays bytes (decodeTxIntent
// gives the spec 0007 shape).
export const BUTTONS_CONTENT_KIND = 242;
export const BUTTON_PRESS_CONTENT_KIND = 243;
export const BUTTONS_MAX_ROWS = 8;
export const BUTTONS_MAX_PER_ROW = 4;
export const BUTTON_LABEL_MAX_CHARS = 40;
export const BUTTON_PAYLOAD_MAX_BYTES = 256;
const BUTTON_LABEL_MAX_BYTES = BUTTON_LABEL_MAX_CHARS * 4;
const BUTTON_ACTIONS = ["command", "callback", "url", "tx"];

function encodeButtonAction(action) {
  const keys = Object.keys(action ?? {});
  const tag = BUTTON_ACTIONS.indexOf(keys[0]);
  if (keys.length !== 1 || tag < 0) throw new Error("button action must be one of command, callback, url, tx");
  const value = action[keys[0]];
  if (tag === 0 || tag === 2) {
    if (typeof value !== "string" || value.length === 0) throw new Error(`button ${keys[0]} must be a non-empty string`);
    return concatBytes(Uint8Array.of(tag), scaleEncodeString(value));
  }
  // Spec 0007: a tx action may be given as a TxIntent object; it goes out as its SCALE bytes.
  if (tag === 3 && !(value instanceof Uint8Array)) return concatBytes(Uint8Array.of(tag), scaleEncodeBytes(encodeTxIntent(value)));
  if (!(value instanceof Uint8Array)) throw new Error(`button ${keys[0]} must be bytes`);
  if (tag === 1 && value.length > BUTTON_PAYLOAD_MAX_BYTES) throw new Error(`button callback exceeds ${BUTTON_PAYLOAD_MAX_BYTES} bytes`);
  return concatBytes(Uint8Array.of(tag), scaleEncodeBytes(value));
}

export function encodeOpaqueButtonsMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  text,
  rows,
  oneShot = false,
}) {
  if (typeof text !== "string") throw new Error("buttons message needs text");
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > BUTTONS_MAX_ROWS) {
    throw new Error(`buttons message needs 1 to ${BUTTONS_MAX_ROWS} rows`);
  }
  const encodedRows = rows.map((row) => {
    if (!Array.isArray(row) || row.length === 0 || row.length > BUTTONS_MAX_PER_ROW) {
      throw new Error(`a button row needs 1 to ${BUTTONS_MAX_PER_ROW} buttons`);
    }
    return scaleEncodeArray(row.map(({ label, action }) => {
      if (typeof label !== "string" || label.length === 0 || [...label].length > BUTTON_LABEL_MAX_CHARS) {
        throw new Error(`a button label needs 1 to ${BUTTON_LABEL_MAX_CHARS} characters`);
      }
      return concatBytes(scaleEncodeString(label), encodeButtonAction(action));
    }));
  });
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(BUTTONS_CONTENT_KIND),
      scaleEncodeString(text),
      scaleEncodeArray(encodedRows),
      Uint8Array.of(oneShot ? 1 : 0),
    ),
  });
}

export function encodeOpaqueButtonPressMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  targetMessageId,
  row,
  index,
  payload = new Uint8Array(0),
}) {
  if (typeof targetMessageId !== "string" || targetMessageId.length === 0) {
    throw new Error("button press needs the buttons message id");
  }
  for (const [name, value] of [["row", row], ["index", index]]) {
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error(`button press ${name} must be a u8`);
  }
  if (!(payload instanceof Uint8Array) || payload.length > BUTTON_PAYLOAD_MAX_BYTES) {
    throw new Error(`button press payload must be at most ${BUTTON_PAYLOAD_MAX_BYTES} bytes`);
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(BUTTON_PRESS_CONTENT_KIND),
      scaleEncodeString(targetMessageId),
      Uint8Array.of(row, index),
      scaleEncodeBytes(payload),
    ),
  });
}

// Spec 0005 typing and seen (polkadot-chat-desktop docs/spec/0005-typing-and-seen.md).
// Provisional kinds from the desktop spec set (kinds.md, range 240-249):
//   typing(TypingContent) -> 240   TypingContent { until: u64, kind: u8 }
//   seen(SeenContent)     -> 241   SeenContent { upTo: String, at: u64 }
// Both are ephemeral: never stored, never answered, never shown as a bubble.
export const TYPING_CONTENT_KIND = 240;
export const SEEN_CONTENT_KIND = 241;
export const TYPING_KINDS = Object.freeze({ composing: 0, working: 1, stopped: 2 });

const assertU64 = (value, name) => {
  const big = typeof value === "bigint" ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (big == null || big < 0n || big >= 1n << 64n) throw new Error(`${name} must be a u64`);
  return big;
};

export function encodeOpaqueTypingMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  until,
  kind,
}) {
  if (!Object.values(TYPING_KINDS).includes(kind)) throw new Error("typing kind must be 0 (composing), 1 (working) or 2 (stopped)");
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(TYPING_CONTENT_KIND),
      scaleEncodeUInt64(assertU64(until, "typing until")),
      Uint8Array.of(kind),
    ),
  });
}

export function encodeOpaqueSeenMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  upTo,
  at,
}) {
  if (typeof upTo !== "string" || upTo.length === 0) throw new Error("seen needs the upTo message id");
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(SEEN_CONTENT_KIND),
      scaleEncodeString(upTo),
      scaleEncodeUInt64(assertU64(at, "seen at")),
    ),
  });
}

// chat-spec RFC-0006 seen receipt, base spec v0.18 (both phone apps):
//   seen(SeenContent) -> 22
//   SeenContent { messageId: String, timestamp: u64 }
// messageId and timestamp are those of the last seen (displayed) message.
export const SEEN_RECEIPT_CONTENT_KIND = 22;
export function encodeOpaqueSeenReceiptMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  seenMessageId,
  seenTimestamp,
}) {
  if (typeof seenMessageId !== "string" || seenMessageId.length === 0) throw new Error("seen receipt needs the seen message id");
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(SEEN_RECEIPT_CONTENT_KIND),
      scaleEncodeString(seenMessageId),
      scaleEncodeUInt64(assertU64(seenTimestamp, "seen receipt timestamp")),
    ),
  });
}

// Spec 0008 bot info (polkadot-chat-desktop docs/spec/0008-bot-info.md).
// Provisional kind from the desktop spec set (kinds.md, range 240-249):
//   botInfo(BotInfo) -> 244
// BotInfo { kind: u8, name: String, description: String, greeting: String,
//           commands: Vec<Command>, version: u16 LE,
//           balance: Option<BalanceHint> }            (v2, appended)
// Command { name: String (no slash), description: String }
// BalanceHint { chainId: String, contract: Bytes (20), selector: Bytes (4),
//               decimals: u8, unit: String, perReply: Option<u128 LE>,
//               label: String (<= 40),
//               pending: Option<u128 LE> }             (v3, appended)
// kind: 0 bot (automated), 1 agent (AI acting for a person), 2 person-operated.
// Limits are in characters, as the spec states them.
// v2 compatibility: a v1 encoder ends after `version`, so the decoder reads
// the end of the message there as balance = None. This encoder writes
// nothing after `version` when there is no hint, so a document without one
// keeps its v1 bytes (vectors-0008 still holds); with a hint it writes
// Some (0x01) + the hint. A 0x00 byte there also decodes as None.
// v3 (vectors-0008c): `pending` is the amount (in the balance's unit) the bot
// has metered but not yet charged. A hint that ends after `label` (every v2
// encoder) decodes with pending = null (0); this encoder writes nothing after
// `label` when pending is null, so a v2 hint keeps its v2 bytes. It is the
// last byte of the message, so the pca v2 decoder never read past `label`.
export const BOT_INFO_CONTENT_KIND = 244;
export const BOT_INFO_KINDS = Object.freeze({ bot: 0, agent: 1, service: 2 });
export const BOT_INFO_LIMITS = Object.freeze({ name: 40, description: 280, greeting: 280, commands: 32, commandName: 32, commandDescription: 80, balanceLabel: 40, balanceUnit: 16 });
// Decode bounds in bytes: a character is at most 4 UTF-8 bytes.
const BOT_INFO_MAX_BYTES = Object.fromEntries(Object.entries(BOT_INFO_LIMITS).map(([k, v]) => [k, v * 4]));
const BALANCE_CHAIN_ID_MAX_BYTES = 256;

const botInfoString = (value, max, name, { empty = true } = {}) => {
  if (typeof value !== "string" || (!empty && value.length === 0) || [...value].length > max) {
    throw new Error(`bot info ${name} needs ${empty ? 0 : 1} to ${max} characters`);
  }
  return scaleEncodeString(value);
};

export function encodeOpaqueBotInfoMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  kind,
  name,
  description = "",
  greeting = "",
  commands = [],
  version,
  balance = null,
}) {
  if (!Object.values(BOT_INFO_KINDS).includes(kind)) throw new Error("bot info kind must be 0 (bot), 1 (agent) or 2 (service)");
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) throw new Error("bot info version must be a u16");
  if (!Array.isArray(commands) || commands.length > BOT_INFO_LIMITS.commands) {
    throw new Error(`bot info needs at most ${BOT_INFO_LIMITS.commands} commands`);
  }
  const L = BOT_INFO_LIMITS;
  const encodedCommands = commands.map((c) => {
    if (typeof c?.name === "string" && (c.name.startsWith("/") || /\s/.test(c.name))) {
      throw new Error("bot info command name has no slash and no spaces");
    }
    return concatBytes(
      botInfoString(c?.name, L.commandName, "command name", { empty: false }),
      botInfoString(c?.description, L.commandDescription, "command description"),
    );
  });
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(BOT_INFO_CONTENT_KIND, kind),
      botInfoString(name, L.name, "name", { empty: false }),
      botInfoString(description, L.description, "description"),
      botInfoString(greeting, L.greeting, "greeting"),
      scaleEncodeArray(encodedCommands),
      Uint8Array.of(version & 0xff, version >> 8),
      balance == null ? new Uint8Array(0) : scaleEncodeOption(encodeBalanceHint(balance)),
    ),
  });
}

function encodeBalanceHint({ chainId, contract, selector, decimals, unit, perReply = null, label, pending = null }) {
  const L = BOT_INFO_LIMITS;
  const contractBytes = toBytes(contract, "bot info balance contract");
  if (contractBytes.length !== 20) throw new Error("bot info balance contract must be 20 bytes");
  const selectorBytes = toBytes(selector, "bot info balance selector");
  if (selectorBytes.length !== 4) throw new Error("bot info balance selector must be 4 bytes");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("bot info balance decimals must be a u8");
  return concatBytes(
    botInfoString(chainId, BALANCE_CHAIN_ID_MAX_BYTES, "balance chainId", { empty: false }),
    scaleEncodeBytes(contractBytes),
    scaleEncodeBytes(selectorBytes),
    Uint8Array.of(decimals),
    botInfoString(unit, L.balanceUnit, "balance unit", { empty: false }),
    scaleEncodeOption(perReply == null ? null : scaleEncodeUInt128(assertU128(perReply, "bot info balance perReply"))),
    botInfoString(label, L.balanceLabel, "balance label", { empty: false }),
    pending == null ? new Uint8Array(0) : scaleEncodeOption(scaleEncodeUInt128(assertU128(pending, "bot info balance pending"))),
  );
}

function decodeBalanceHintAt(bytes, offset) {
  const B = BOT_INFO_MAX_BYTES;
  const chainId = scaleDecodeStringAt(bytes, offset, BALANCE_CHAIN_ID_MAX_BYTES, "bot info balance chainId");
  const contract = scaleDecodeBytesAt(bytes, chainId.offset, 20, "bot info balance contract");
  if (contract.value.length !== 20) throw new Error("bot info balance contract must be 20 bytes");
  const selector = scaleDecodeBytesAt(bytes, contract.offset, 4, "bot info balance selector");
  if (selector.value.length !== 4) throw new Error("bot info balance selector must be 4 bytes");
  const decimals = fixedBytesAt(bytes, selector.offset, 1, "bot info balance decimals");
  const unit = scaleDecodeStringAt(bytes, decimals.offset, B.balanceUnit, "bot info balance unit");
  const perReply = scaleDecodeOptionAt(bytes, unit.offset, scaleDecodeUInt128At);
  const label = scaleDecodeStringAt(bytes, perReply.offset, B.balanceLabel, "bot info balance label");
  // v3: a v2 hint ends at `label` (pending = null).
  const pending = label.offset === bytes.length
    ? { value: null, offset: label.offset }
    : scaleDecodeOptionAt(bytes, label.offset, scaleDecodeUInt128At);
  return {
    value: {
      chainId: chainId.value,
      contract: contract.value,
      selector: selector.value,
      decimals: decimals.value[0],
      unit: unit.value,
      perReply: perReply.value,
      label: label.value,
      pending: pending.value,
    },
    offset: pending.offset,
  };
}

// Spec 0007 transactions (polkadot-chat-desktop docs/spec/0007-transactions.md).
// TxIntent is the SCALE payload inside Action tag 3 (`tx(Bytes)`) of spec 0006;
// the buttons codec keeps it opaque, these two functions give it its shape.
// TxIntent { version: u8 (1), chainId: String, calls: Vec<Call> (1..8),
//            display: Display, dryRunRequired: bool, expiresAt: u64 }
// Call { kind: u8 (0 raw call, 1 Revive), to: Option<Bytes>, data: Bytes (<= 16 KiB),
//        value: u128, gasRefTime: Option<u64>, gasProofSize: Option<u64>,
//        storageDepositLimit: Option<u128> }
// Display { title: String (<= 60), description: String (<= 280),
//           amount: Option<String>, asset: Option<String> }
// Provisional kind from the desktop spec set (kinds.md, range 240-249):
//   transactionReference(TransactionReference) -> 245
// TransactionReference { chainId: String, hash: Bytes, status: u8
//   (0 submitted, 1 in block, 2 finalized, 3 failed), block: Option<u32>,
//   note: String (<= 140), intentMessageId: Option<String> }
// u128 and u64 are fixed-width little-endian (not compact). Values are bigint.
export const TX_INTENT_VERSION = 1;
export const TX_CALL_KINDS = Object.freeze({ raw: 0, revive: 1 });
export const TX_INTENT_LIMITS = Object.freeze({ calls: 8, dataBytes: 16 * 1024, title: 60, description: 280 });
export const TRANSACTION_REFERENCE_CONTENT_KIND = 245;
export const TX_STATUS = Object.freeze({ submitted: 0, inBlock: 1, finalized: 2, failed: 3 });
export const TX_NOTE_MAX_CHARS = 140;
const TX_SHORT_STRING_MAX_BYTES = 256; // chainId, amount, asset: no spec limit, bounded on decode
const TX_HASH_MAX_BYTES = 64;

const txString = (value, max, name, { empty = true } = {}) => {
  if (typeof value !== "string" || (!empty && value.length === 0) || [...value].length > max) {
    throw new Error(`${name} needs ${empty ? 0 : 1} to ${max} characters`);
  }
  return scaleEncodeString(value);
};
const assertU128 = (value, name) => {
  const big = typeof value === "bigint" ? value : (typeof value === "string" && /^\d+$/.test(value)) || Number.isSafeInteger(value) ? BigInt(value) : null;
  if (big == null || big < 0n || big >= 1n << 128n) throw new Error(`${name} must be a u128`);
  return big;
};
const optionOf = (value, encode) => scaleEncodeOption(value == null ? null : encode(value));
const toBytes = (value, name) => {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string" && /^0x([0-9a-fA-F]{2})*$/.test(value)) return hexToBytes(value.slice(2));
  throw new Error(`${name} must be bytes or 0x hex`);
};
const scaleDecodeUInt128At = (bytes, offset) => {
  if (offset + 16 > bytes.length) throw new Error(`SCALE u128 exceeds buffer at ${offset}`);
  let value = 0n;
  for (let index = 15; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index]);
  return { value, offset: offset + 16 };
};
const boolAt = (bytes, offset, label) => {
  const b = bytes[offset];
  if (b !== 0 && b !== 1) throw new Error(`invalid ${label} byte ${b}`);
  return { value: b === 1, offset: offset + 1 };
};

/** A TxIntent object -> its SCALE bytes (the payload of a `tx` button action). */
export function encodeTxIntent({ version = TX_INTENT_VERSION, chainId, calls, display, dryRunRequired = true, expiresAt }) {
  if (version !== TX_INTENT_VERSION) throw new Error(`tx intent version must be ${TX_INTENT_VERSION}`);
  if (dryRunRequired !== true) throw new Error("tx intent dryRunRequired must be true in v1");
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > TX_INTENT_LIMITS.calls) {
    throw new Error(`tx intent needs 1 to ${TX_INTENT_LIMITS.calls} calls`);
  }
  const encodedCalls = calls.map((call) => {
    if (!Object.values(TX_CALL_KINDS).includes(call?.kind)) throw new Error("tx call kind must be 0 (raw) or 1 (revive)");
    const to = call.to == null ? null : toBytes(call.to, "tx call to");
    if (call.kind === TX_CALL_KINDS.revive && to?.length !== 20) throw new Error("a revive tx call needs a 20-byte to");
    const data = toBytes(call.data, "tx call data");
    if (data.length > TX_INTENT_LIMITS.dataBytes) throw new Error(`tx call data exceeds ${TX_INTENT_LIMITS.dataBytes} bytes`);
    const gasFields = [call.gasRefTime, call.gasProofSize, call.storageDepositLimit];
    if (call.kind === TX_CALL_KINDS.raw && gasFields.some((v) => v != null)) throw new Error("gas fields are for revive calls only");
    return concatBytes(
      Uint8Array.of(call.kind),
      optionOf(to, scaleEncodeBytes),
      scaleEncodeBytes(data),
      scaleEncodeUInt128(assertU128(call.value ?? 0n, "tx call value")),
      optionOf(call.gasRefTime, (v) => scaleEncodeUInt64(assertU64(typeof v === "string" ? BigInt(v) : v, "tx gasRefTime"))),
      optionOf(call.gasProofSize, (v) => scaleEncodeUInt64(assertU64(typeof v === "string" ? BigInt(v) : v, "tx gasProofSize"))),
      optionOf(call.storageDepositLimit, (v) => scaleEncodeUInt128(assertU128(v, "tx storageDepositLimit"))),
    );
  });
  const L = TX_INTENT_LIMITS;
  return concatBytes(
    Uint8Array.of(version),
    txString(chainId, TX_SHORT_STRING_MAX_BYTES, "tx chainId", { empty: false }),
    scaleEncodeArray(encodedCalls),
    txString(display?.title, L.title, "tx display title", { empty: false }),
    txString(display?.description ?? "", L.description, "tx display description"),
    optionOf(display?.amount, (v) => txString(v, TX_SHORT_STRING_MAX_BYTES, "tx display amount")),
    optionOf(display?.asset, (v) => txString(v, TX_SHORT_STRING_MAX_BYTES, "tx display asset")),
    Uint8Array.of(1),
    scaleEncodeUInt64(assertU64(expiresAt, "tx expiresAt")),
  );
}

/** SCALE bytes of a `tx` action -> the TxIntent (u64/u128 as bigint, bytes as Uint8Array). Throws on anything malformed. */
export function decodeTxIntent(bytes) {
  const version = fixedBytesAt(bytes, 0, 1, "tx intent version");
  if (version.value[0] !== TX_INTENT_VERSION) throw new Error(`unknown tx intent version ${version.value[0]}`);
  const chainId = scaleDecodeStringAt(bytes, version.offset, TX_SHORT_STRING_MAX_BYTES, "tx chainId");
  const optU64 = (b, at) => scaleDecodeOptionAt(b, at, scaleDecodeUInt64At);
  const calls = scaleDecodeArrayAt(bytes, chainId.offset, (b, at) => {
    const kind = fixedBytesAt(b, at, 1, "tx call kind");
    if (!Object.values(TX_CALL_KINDS).includes(kind.value[0])) throw new Error(`unknown tx call kind ${kind.value[0]}`);
    const to = scaleDecodeOptionAt(b, kind.offset, (bb, o) => scaleDecodeBytesAt(bb, o, 32, "tx call to"));
    const data = scaleDecodeBytesAt(b, to.offset, TX_INTENT_LIMITS.dataBytes, "tx call data");
    const value = scaleDecodeUInt128At(b, data.offset);
    const gasRefTime = optU64(b, value.offset);
    const gasProofSize = optU64(b, gasRefTime.offset);
    const storageDepositLimit = scaleDecodeOptionAt(b, gasProofSize.offset, scaleDecodeUInt128At);
    return {
      value: {
        kind: kind.value[0], to: to.value, data: data.value, value: value.value,
        gasRefTime: gasRefTime.value, gasProofSize: gasProofSize.value, storageDepositLimit: storageDepositLimit.value,
      },
      offset: storageDepositLimit.offset,
    };
  }, TX_INTENT_LIMITS.calls, "tx calls");
  if (calls.value.length === 0) throw new Error("tx intent has no calls");
  const title = scaleDecodeStringAt(bytes, calls.offset, TX_INTENT_LIMITS.title * 4, "tx display title");
  const description = scaleDecodeStringAt(bytes, title.offset, TX_INTENT_LIMITS.description * 4, "tx display description");
  const optString = (b, at) => scaleDecodeStringAt(b, at, TX_SHORT_STRING_MAX_BYTES, "tx display string");
  const amount = scaleDecodeOptionAt(bytes, description.offset, optString);
  const asset = scaleDecodeOptionAt(bytes, amount.offset, optString);
  const dryRunRequired = boolAt(bytes, asset.offset, "tx dryRunRequired");
  const expiresAt = scaleDecodeUInt64At(bytes, dryRunRequired.offset);
  if (expiresAt.offset !== bytes.length) throw new Error("trailing bytes after tx intent");
  return {
    version: version.value[0],
    chainId: chainId.value,
    calls: calls.value,
    display: { title: title.value, description: description.value, amount: amount.value, asset: asset.value },
    dryRunRequired: dryRunRequired.value,
    expiresAt: expiresAt.value,
  };
}

export function encodeOpaqueTransactionReferenceMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  chainId,
  hash,
  status,
  block = null,
  note = "",
  intentMessageId = null,
}) {
  if (!Object.values(TX_STATUS).includes(status)) throw new Error("transaction reference status must be 0 to 3");
  const hashBytes = toBytes(hash, "transaction reference hash");
  if (hashBytes.length === 0 || hashBytes.length > TX_HASH_MAX_BYTES) throw new Error(`transaction reference hash needs 1 to ${TX_HASH_MAX_BYTES} bytes`);
  if (intentMessageId != null && (typeof intentMessageId !== "string" || intentMessageId.length === 0)) {
    throw new Error("transaction reference intentMessageId must be a non-empty string");
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(TRANSACTION_REFERENCE_CONTENT_KIND),
      txString(chainId, TX_SHORT_STRING_MAX_BYTES, "transaction reference chainId", { empty: false }),
      scaleEncodeBytes(hashBytes),
      Uint8Array.of(status),
      optionOf(block, scaleEncodeUInt32),
      txString(note, TX_NOTE_MAX_CHARS, "transaction reference note"),
      optionOf(intentMessageId, scaleEncodeString),
    ),
  });
}

// Spec 0009 fan-out groups (polkadot-chat-desktop docs/spec/0009-groups.md).
// Provisional kinds from the desktop spec set (kinds.md):
//   groupInfo(GroupInfo)       -> 246
//   groupMessage(GroupMessage) -> 247
//   groupLeave(GroupLeave)     -> 248
// GroupInfo { groupId: String (UUID), name: String (<= 60), admin: [u8; 32],
//             members: Vec<Member> (<= 16), version: u32 LE, createdAt: u64 LE }
// Member { account: [u8; 32], username: String, joinedAt: u64 LE }
// GroupMessage { groupId: String, infoVersion: u32 LE, seq: u64 LE,
//                content: MessageContent }   // inline: kind byte + body, to the end
// GroupLeave { groupId: String }
// `content` is any non-group kind; a nested group kind is refused both ways.
// The encoder takes the inner message as an opaque message from any encoder
// here and keeps only its content (its envelope id and timestamp are dropped:
// the group message's envelope is the one that counts).
export const GROUP_INFO_CONTENT_KIND = 246;
export const GROUP_MESSAGE_CONTENT_KIND = 247;
export const GROUP_LEAVE_CONTENT_KIND = 248;
export const GROUP_LIMITS = Object.freeze({ name: 60, members: 16, username: 64 });
const GROUP_KINDS = [GROUP_INFO_CONTENT_KIND, GROUP_MESSAGE_CONTENT_KIND, GROUP_LEAVE_CONTENT_KIND];
const GROUP_USERNAME_MAX_BYTES = GROUP_LIMITS.username * 4;

const groupIdString = (groupId) => {
  if (typeof groupId !== "string" || groupId.length === 0 || textEncoder.encode(groupId).length > MAX_ID_BYTES) {
    throw new Error(`group id needs 1 to ${MAX_ID_BYTES} bytes`);
  }
  return scaleEncodeString(groupId);
};
const accountIdBytes = (value, name) => {
  const bytes = typeof value === "string" ? hexToBytes(normalizeHex(value)) : value;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error(`${name} must be a 32-byte account id`);
  return bytes;
};

// The content of an opaque message (compact length + remote message): the
// bytes after messageId, timestamp and the version byte.
export function opaqueMessageContent(opaque) {
  const remote = scaleDecodeBytesAt(opaque, 0, MAX_OPAQUE_MESSAGE_BYTES, "opaque message");
  if (remote.offset !== opaque.length) throw new Error("opaque message has trailing bytes");
  const id = decodeIdAt(remote.value, 0, "message id");
  const versionAt = id.offset + 8;
  if (remote.value[versionAt] !== 0) throw new Error("only version-0 content can be wrapped");
  const content = remote.value.slice(versionAt + 1);
  if (content.length === 0) throw new Error("message has no content");
  return content;
}

export function encodeOpaqueGroupInfoMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  groupId,
  name,
  admin,
  members,
  version,
  createdAt,
}) {
  if (typeof name !== "string" || name.length === 0 || [...name].length > GROUP_LIMITS.name) {
    throw new Error(`group name needs 1 to ${GROUP_LIMITS.name} characters`);
  }
  if (!Array.isArray(members) || members.length === 0 || members.length > GROUP_LIMITS.members) {
    throw new Error(`a group needs 1 to ${GROUP_LIMITS.members} members`);
  }
  if (!Number.isInteger(version) || version < 0 || version > 0xffff_ffff) throw new Error("group version must be a u32");
  const encodedMembers = members.map((m) => {
    if (typeof m?.username !== "string" || [...m.username].length > GROUP_LIMITS.username) {
      throw new Error(`a member username needs at most ${GROUP_LIMITS.username} characters`);
    }
    return concatBytes(
      accountIdBytes(m.account, "member account"),
      scaleEncodeString(m.username),
      scaleEncodeUInt64(assertU64(m.joinedAt, "member joinedAt")),
    );
  });
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(GROUP_INFO_CONTENT_KIND),
      groupIdString(groupId),
      scaleEncodeString(name),
      accountIdBytes(admin, "group admin"),
      scaleEncodeArray(encodedMembers),
      scaleEncodeUInt32(version),
      scaleEncodeUInt64(assertU64(createdAt, "group createdAt")),
    ),
  });
}

export function encodeOpaqueGroupMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  groupId,
  infoVersion,
  seq,
  content, // an opaque message from any encoder here (a non-group kind)
}) {
  if (!Number.isInteger(infoVersion) || infoVersion < 0 || infoVersion > 0xffff_ffff) throw new Error("group infoVersion must be a u32");
  if (!(content instanceof Uint8Array)) throw new Error("group message content must be an opaque message");
  const inner = opaqueMessageContent(content);
  if (GROUP_KINDS.includes(inner[0])) throw new Error("a group message cannot wrap a group kind");
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(GROUP_MESSAGE_CONTENT_KIND),
      groupIdString(groupId),
      scaleEncodeUInt32(infoVersion),
      scaleEncodeUInt64(assertU64(seq, "group seq")),
      inner,
    ),
  });
}

export function encodeOpaqueGroupLeaveMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  groupId,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(GROUP_LEAVE_CONTENT_KIND), groupIdString(groupId)),
  });
}

// Spec 0011 private groups v2, pairwise control (desktop docs/spec/0011-groups-v2.md):
//   groupControl(GroupControl) -> 249
// GroupControl = enum {
//   welcome { groupId: String, epoch: u32, epochKey: [u8; 32], stateVersion: u32, stateHash: [u8; 32] } = 0
//   joinRequest { groupId: String, inviteId: [u8; 16], proof: [u8; 32], note: String (<= 140 chars) } = 1
//   joinDecision { groupId: String, inviteId: [u8; 16], status: u8 (0 pending, 1 rejected) } = 2
//   history { groupId: String, items: Vec<{ from: [u8; 32], message: opaque message }>, last: bool } = 3
//   keyRequest { groupId: String, haveEpoch: u32 } = 4
//   historyRequest { groupId: String, since: enum { messageId(String) = 0, timestamp(u64) = 1 }, limit: u8 } = 5
// }
// historyRequest is pca's proposal for the reviewer's "history on request"
// (0011 names the request but its layout has no variant for it yet).
// Group kinds (246-249) never ride inside a group carrier; that rule lives
// in lib/groups-v2.mjs, which decodes the carrier.
export const GROUP_CONTROL_CONTENT_KIND = 249;
export const GROUP_CONTROL = Object.freeze({ welcome: 0, joinRequest: 1, joinDecision: 2, history: 3, keyRequest: 4, historyRequest: 5 });
export const GROUP_CONTROL_LIMITS = Object.freeze({ noteBytes: 560, historyItems: 100, historyLimit: 100 });
const fixedLength = (value, length, name) => {
  const bytes = typeof value === "string" ? hexToBytes(normalizeHex(value)) : value;
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error(`${name} must be ${length} bytes`);
  return bytes;
};
const encodeGroupControlBody = (control) => {
  const [variant] = Object.keys(control ?? {});
  const c = control?.[variant];
  const tag = GROUP_CONTROL[variant];
  if (tag == null || c == null) throw new Error("groupControl needs one known variant");
  const groupId = groupIdString(c.groupId);
  let body;
  if (variant === "welcome") {
    body = concatBytes(groupId, scaleEncodeUInt32(c.epoch), fixedLength(c.epochKey, 32, "epochKey"),
      scaleEncodeUInt32(c.stateVersion), fixedLength(c.stateHash, 32, "stateHash"));
  } else if (variant === "joinRequest") {
    const note = textEncoder.encode(c.note ?? "");
    if (note.length > GROUP_CONTROL_LIMITS.noteBytes) throw new Error("join note is too long");
    body = concatBytes(groupId, fixedLength(c.inviteId, 16, "inviteId"), fixedLength(c.proof, 32, "proof"), scaleEncodeBytes(note));
  } else if (variant === "joinDecision") {
    if (c.status !== 0 && c.status !== 1) throw new Error("join decision status must be 0 or 1");
    body = concatBytes(groupId, fixedLength(c.inviteId, 16, "inviteId"), Uint8Array.of(c.status));
  } else if (variant === "history") {
    if (!Array.isArray(c.items) || c.items.length > GROUP_CONTROL_LIMITS.historyItems) throw new Error("history carries at most 100 items");
    body = concatBytes(groupId, scaleEncodeArray(c.items.map((item) => {
      if (!(item.message instanceof Uint8Array)) throw new Error("a history item needs an opaque message");
      return concatBytes(accountIdBytes(item.from, "history item from"), item.message);
    })), Uint8Array.of(c.last ? 1 : 0));
  } else if (variant === "keyRequest") {
    body = concatBytes(groupId, scaleEncodeUInt32(c.haveEpoch));
  } else {
    const since = c.since?.messageId != null
      ? concatBytes(Uint8Array.of(0), scaleEncodeString(c.since.messageId))
      : concatBytes(Uint8Array.of(1), scaleEncodeUInt64(assertU64(c.since?.timestamp ?? 0, "history since")));
    const limit = c.limit ?? GROUP_CONTROL_LIMITS.historyLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > GROUP_CONTROL_LIMITS.historyLimit) throw new Error("history limit must be 1..=100");
    body = concatBytes(groupId, since, Uint8Array.of(limit));
  }
  return concatBytes(Uint8Array.of(GROUP_CONTROL_CONTENT_KIND, tag), body);
};
export function encodeOpaqueGroupControlMessage({ messageId = makeAppUuid(), timestamp = chatTimestampNow(), control }) {
  return encodeOpaqueRemoteMessage({ messageId, timestamp, content: encodeGroupControlBody(control) });
}
function decodeGroupControlAt(bytes, offset) {
  const tag = bytes[offset];
  const groupId = decodeIdAt(bytes, offset + 1, "group id");
  let at = groupId.offset;
  let value;
  if (tag === GROUP_CONTROL.welcome) {
    const epoch = scaleDecodeUInt32At(bytes, at);
    const epochKey = fixedBytesAt(bytes, epoch.offset, 32, "epochKey");
    const stateVersion = scaleDecodeUInt32At(bytes, epochKey.offset);
    const stateHash = fixedBytesAt(bytes, stateVersion.offset, 32, "stateHash");
    value = { welcome: { groupId: groupId.value, epoch: epoch.value, epochKey: epochKey.value, stateVersion: stateVersion.value, stateHash: stateHash.value } };
    at = stateHash.offset;
  } else if (tag === GROUP_CONTROL.joinRequest) {
    const inviteId = fixedBytesAt(bytes, at, 16, "inviteId");
    const proof = fixedBytesAt(bytes, inviteId.offset, 32, "proof");
    const note = scaleDecodeStringAt(bytes, proof.offset, GROUP_CONTROL_LIMITS.noteBytes, "join note");
    value = { joinRequest: { groupId: groupId.value, inviteId: inviteId.value, proof: proof.value, note: note.value } };
    at = note.offset;
  } else if (tag === GROUP_CONTROL.joinDecision) {
    const inviteId = fixedBytesAt(bytes, at, 16, "inviteId");
    const status = bytes[inviteId.offset];
    if (status !== 0 && status !== 1) throw new Error(`unknown join decision status ${status}`);
    value = { joinDecision: { groupId: groupId.value, inviteId: inviteId.value, status } };
    at = inviteId.offset + 1;
  } else if (tag === GROUP_CONTROL.history) {
    const items = scaleDecodeArrayAt(bytes, at, (b, o) => {
      const from = fixedBytesAt(b, o, 32, "history item from");
      const message = scaleDecodeBytesAt(b, from.offset, MAX_OPAQUE_MESSAGE_BYTES, "history item message");
      return { value: { from: from.value, fromHex: normalizeHex(bytesToHex(from.value)), message: b.slice(from.offset, message.offset) }, offset: message.offset };
    }, GROUP_CONTROL_LIMITS.historyItems, "history items");
    const last = bytes[items.offset];
    if (last !== 0 && last !== 1) throw new Error("history last must be a bool");
    value = { history: { groupId: groupId.value, items: items.value, last: last === 1 } };
    at = items.offset + 1;
  } else if (tag === GROUP_CONTROL.keyRequest) {
    const haveEpoch = scaleDecodeUInt32At(bytes, at);
    value = { keyRequest: { groupId: groupId.value, haveEpoch: haveEpoch.value } };
    at = haveEpoch.offset;
  } else if (tag === GROUP_CONTROL.historyRequest) {
    const sinceTag = bytes[at];
    let since;
    if (sinceTag === 0) { const id = decodeIdAt(bytes, at + 1, "history since id"); since = { messageId: id.value }; at = id.offset; }
    else if (sinceTag === 1) { const ts = scaleDecodeUInt64At(bytes, at + 1); since = { timestamp: Number(ts.value) }; at = ts.offset; }
    else throw new Error(`unknown history since ${sinceTag}`);
    const limit = bytes[at];
    if (!(limit >= 1 && limit <= GROUP_CONTROL_LIMITS.historyLimit)) throw new Error("history limit must be 1..=100");
    value = { historyRequest: { groupId: groupId.value, since, limit } };
    at += 1;
  } else {
    throw new Error(`unknown groupControl variant ${tag}`);
  }
  if (at > bytes.length) throw new Error("groupControl exceeds buffer");
  return { value, offset: at };
}

// Spec 0012 attachments on Bulletin (polkadot-chat-desktop
// docs/spec/0012-attachments.md; bytes in docs/spec/vectors-0012.md).
// Provisional kind:
//   attachment(AttachmentContent) -> 250
// AttachmentContent = { items: Vec<Attachment> (1..=4), caption: Option<String> }
// Attachment = { mime: String, name: Option<String>, size: u64, media: Media,
//   blurhash: Option<String>, thumbnail: Option<Vec<u8>>, key: [u8; 32],
//   nonce: [u8; 12], chunkSize: u32, chunks: Vec<[u8; 32]> (1..=14),
//   store: Store, expiresAt: u64 }
// Media = enum { file = 0, image { width, height } = 1,
//   video { width, height, durationMs } = 2, voice { durationMs, waveform: Vec<u8> } = 3 }
// Store = enum { bulletin { genesis: [u8; 32], mirror: Option<String> } = 0 }
// In JS: media = { kind: "file" | "image" | "video" | "voice", ...fields },
// store = { kind: "bulletin", genesis, mirror }. The key is key material:
// callers must never log it.
export const ATTACHMENT_CONTENT_KIND = 250;
export const ATTACHMENT_LIMITS = Object.freeze({
  items: 4, captionBytes: 1024, mimeBytes: 64, nameBytes: 128, blurhashBytes: 64,
  thumbnailBytes: 2048, chunks: 14, chunkSize: 2_000_000, waveform: 64,
  size: 25 * 1024 * 1024, contentBytes: 3584,
});
export const ATTACHMENT_MEDIA = Object.freeze({ file: 0, image: 1, video: 2, voice: 3 });
const boundedString = (value, maxBytes, name) => {
  const bytes = textEncoder.encode(String(value));
  if (bytes.length > maxBytes) throw new Error(`${name} is longer than ${maxBytes} bytes`);
  return scaleEncodeBytes(bytes);
};
const optionalString = (value, maxBytes, name) => scaleEncodeOption(value == null ? null : boundedString(value, maxBytes, name));
const encodeAttachmentMedia = (media) => {
  const tag = ATTACHMENT_MEDIA[media?.kind];
  if (tag == null) throw new Error("attachment media must be file, image, video or voice");
  if (media.kind === "file") return Uint8Array.of(tag);
  if (media.kind === "image") return concatBytes(Uint8Array.of(tag), scaleEncodeUInt32(media.width), scaleEncodeUInt32(media.height));
  if (media.kind === "video") return concatBytes(Uint8Array.of(tag), scaleEncodeUInt32(media.width), scaleEncodeUInt32(media.height), scaleEncodeUInt32(media.durationMs));
  const waveform = Uint8Array.from(media.waveform ?? []);
  if (waveform.length > ATTACHMENT_LIMITS.waveform) throw new Error(`a waveform has at most ${ATTACHMENT_LIMITS.waveform} samples`);
  return concatBytes(Uint8Array.of(tag), scaleEncodeUInt32(media.durationMs), scaleEncodeBytes(waveform));
};
const encodeAttachmentItem = (a) => {
  const size = assertU64(a.size, "attachment size");
  if (size < 1n) throw new Error("attachment size must be at least 1");
  if (!Number.isInteger(a.chunkSize) || a.chunkSize < 1 || a.chunkSize > ATTACHMENT_LIMITS.chunkSize) throw new Error("attachment chunkSize must be 1..=2000000");
  if (!Array.isArray(a.chunks) || a.chunks.length < 1 || a.chunks.length > ATTACHMENT_LIMITS.chunks) throw new Error("an attachment has 1 to 14 chunks");
  if (a.thumbnail != null && (!(a.thumbnail instanceof Uint8Array) || a.thumbnail.length > ATTACHMENT_LIMITS.thumbnailBytes)) {
    throw new Error(`an attachment thumbnail is at most ${ATTACHMENT_LIMITS.thumbnailBytes} bytes`);
  }
  if (a.store?.kind !== "bulletin") throw new Error("attachment store must be bulletin");
  return concatBytes(
    boundedString(a.mime, ATTACHMENT_LIMITS.mimeBytes, "attachment mime"),
    optionalString(a.name, ATTACHMENT_LIMITS.nameBytes, "attachment name"),
    scaleEncodeUInt64(size),
    encodeAttachmentMedia(a.media),
    optionalString(a.blurhash, ATTACHMENT_LIMITS.blurhashBytes, "attachment blurhash"),
    scaleEncodeOption(a.thumbnail == null ? null : scaleEncodeBytes(a.thumbnail)),
    fixedLength(a.key, 32, "attachment key"),
    fixedLength(a.nonce, 12, "attachment nonce"),
    scaleEncodeUInt32(a.chunkSize),
    scaleEncodeArray(a.chunks.map((c) => fixedLength(c, 32, "attachment chunk hash"))),
    Uint8Array.of(0),
    fixedLength(a.store.genesis, 32, "attachment store genesis"),
    optionalString(a.store.mirror, MAX_URL_BYTES, "attachment mirror"),
    scaleEncodeUInt64(assertU64(a.expiresAt, "attachment expiresAt")),
  );
};
// The encoded AttachmentContent (no kind byte): what the 3,584-byte budget counts.
export function encodeAttachmentContent({ items, caption = null }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > ATTACHMENT_LIMITS.items) throw new Error("an attachment message has 1 to 4 items");
  return concatBytes(
    scaleEncodeArray(items.map(encodeAttachmentItem)),
    optionalString(caption, ATTACHMENT_LIMITS.captionBytes, "attachment caption"),
  );
}
export function encodeOpaqueAttachmentMessage({ messageId = makeAppUuid(), timestamp = chatTimestampNow(), items, caption = null }) {
  const content = encodeAttachmentContent({ items, caption });
  if (content.length > ATTACHMENT_LIMITS.contentBytes) throw new Error(`attachment content is ${content.length} bytes; the limit is ${ATTACHMENT_LIMITS.contentBytes}`);
  return encodeOpaqueRemoteMessage({ messageId, timestamp, content: concatBytes(Uint8Array.of(ATTACHMENT_CONTENT_KIND), content) });
}
function decodeAttachmentMediaAt(bytes, offset) {
  const tag = bytes[offset];
  const at = offset + 1;
  if (tag === ATTACHMENT_MEDIA.file) return { value: { kind: "file" }, offset: at };
  if (tag === ATTACHMENT_MEDIA.image) {
    const width = scaleDecodeUInt32At(bytes, at);
    const height = scaleDecodeUInt32At(bytes, width.offset);
    return { value: { kind: "image", width: width.value, height: height.value }, offset: height.offset };
  }
  if (tag === ATTACHMENT_MEDIA.video) {
    const width = scaleDecodeUInt32At(bytes, at);
    const height = scaleDecodeUInt32At(bytes, width.offset);
    const durationMs = scaleDecodeUInt32At(bytes, height.offset);
    return { value: { kind: "video", width: width.value, height: height.value, durationMs: durationMs.value }, offset: durationMs.offset };
  }
  if (tag === ATTACHMENT_MEDIA.voice) {
    const durationMs = scaleDecodeUInt32At(bytes, at);
    const waveform = scaleDecodeBytesAt(bytes, durationMs.offset, ATTACHMENT_LIMITS.waveform, "attachment waveform");
    return { value: { kind: "voice", durationMs: durationMs.value, waveform: Array.from(waveform.value) }, offset: waveform.offset };
  }
  throw new Error(`unknown attachment media ${tag}`);
}
function decodeAttachmentItemAt(bytes, offset, budget) {
  const mime = scaleDecodeStringAt(bytes, offset, ATTACHMENT_LIMITS.mimeBytes, "attachment mime");
  const name = scaleDecodeOptionAt(bytes, mime.offset, (b, o) => scaleDecodeStringAt(b, o, ATTACHMENT_LIMITS.nameBytes, "attachment name"));
  const size = scaleDecodeUInt64At(bytes, name.offset);
  if (size.value < 1n || size.value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("attachment size out of range");
  const media = decodeAttachmentMediaAt(bytes, size.offset);
  const blurhash = scaleDecodeOptionAt(bytes, media.offset, (b, o) => scaleDecodeStringAt(b, o, ATTACHMENT_LIMITS.blurhashBytes, "attachment blurhash"));
  const thumbnail = scaleDecodeOptionAt(bytes, blurhash.offset, (b, o) => scaleDecodeBytesAt(b, o, ATTACHMENT_LIMITS.thumbnailBytes, "attachment thumbnail"));
  const key = fixedBytesAt(bytes, thumbnail.offset, 32, "attachment key");
  const nonce = fixedBytesAt(bytes, key.offset, 12, "attachment nonce");
  const chunkSize = scaleDecodeUInt32At(bytes, nonce.offset);
  if (chunkSize.value < 1 || chunkSize.value > ATTACHMENT_LIMITS.chunkSize) throw new Error("attachment chunkSize out of range");
  const chunks = scaleDecodeArrayAt(bytes, chunkSize.offset, (b, o) => fixedBytesAt(b, o, 32, "attachment chunk hash"), ATTACHMENT_LIMITS.chunks, "attachment chunks", budget);
  if (chunks.value.length < 1) throw new Error("an attachment has at least one chunk");
  const storeTag = bytes[chunks.offset];
  if (storeTag !== 0) throw new Error(`unknown attachment store ${storeTag}`);
  const genesis = fixedBytesAt(bytes, chunks.offset + 1, 32, "attachment store genesis");
  const mirror = scaleDecodeOptionAt(bytes, genesis.offset, (b, o) => scaleDecodeStringAt(b, o, MAX_URL_BYTES, "attachment mirror"));
  const expiresAt = scaleDecodeUInt64At(bytes, mirror.offset);
  return {
    value: {
      mime: mime.value, name: name.value, size: Number(size.value), media: media.value,
      blurhash: blurhash.value, thumbnail: thumbnail.value, key: key.value, nonce: nonce.value,
      chunkSize: chunkSize.value, chunks: chunks.value,
      store: { kind: "bulletin", genesis: genesis.value, mirror: mirror.value },
      expiresAt: Number(expiresAt.value),
    },
    offset: expiresAt.offset,
  };
}

// Spec 0014 (polkadot-chat-desktop docs/spec/0014-bulletin-file-variant.md,
// bytes in vectors-0014.md): the 0012 Bulletin file as RichText FileVariant 1.
//   BulletinFile = { meta: FileMeta, name: Option<String>, preview: Option<Vec<u8>>,
//     voice: Option<VoiceMeta { durationMs: u32, waveform: Vec<u8> }>, key: [u8; 32],
//     nonce: [u8; 12], chunkSize: u32, chunks: Vec<[u8; 32]>, store: Store, expiresAt: u64 }
// In JS both directions use the 0012 item shape (mime, name, size, media,
// blurhash, thumbnail, key, ...) plus kind: "bulletinFile", so a variant-1
// file and its kind-250 twin reach the same receive path. The mapping is
// 0014's table: the blurhash rides FileMeta.thumbnail as UTF-8, the 0012
// thumbnail is `preview`, a voice note is `general` + `voice`, and a video's
// duration is whole seconds (the base VideoFileMeta has no width or height).
export const FILE_VARIANTS = Object.freeze({ p2pMixnet: 0, bulletin: 1 });
const encodeBulletinFile = (a) => {
  const size = Number(assertU64(a.size, "attachment size"));
  if (size < 1 || size > 0xffff_ffff) throw new Error("a bulletin file size must fit a u32");
  const media = a.media ?? { kind: "file" };
  const general = concatBytes(boundedString(a.mime, ATTACHMENT_LIMITS.mimeBytes, "attachment mime"), scaleEncodeUInt32(size));
  const blurhash = optionalString(a.blurhash, ATTACHMENT_LIMITS.blurhashBytes, "attachment blurhash");
  let meta;
  if (media.kind === "file" || media.kind === "voice") meta = concatBytes(Uint8Array.of(0), general);
  else if (media.kind === "image") meta = concatBytes(Uint8Array.of(1), general, scaleEncodeUInt32(media.width), scaleEncodeUInt32(media.height), blurhash);
  else if (media.kind === "video") meta = concatBytes(Uint8Array.of(2), general, scaleEncodeUInt32(Math.ceil(media.durationMs / 1000)), blurhash);
  else throw new Error("attachment media must be file, image, video or voice");
  let voice = Uint8Array.of(0);
  if (media.kind === "voice") {
    const waveform = Uint8Array.from(media.waveform ?? []);
    if (waveform.length > ATTACHMENT_LIMITS.waveform) throw new Error(`a waveform has at most ${ATTACHMENT_LIMITS.waveform} samples`);
    voice = scaleEncodeOption(concatBytes(scaleEncodeUInt32(media.durationMs), scaleEncodeBytes(waveform)));
  }
  // The rest is the 0012 item from `key` on: the same checks, the same bytes.
  const item = encodeAttachmentItem(a);
  const tail = item.subarray(item.length - bulletinTailLength(a));
  return concatBytes(
    meta,
    optionalString(a.name, ATTACHMENT_LIMITS.nameBytes, "attachment name"),
    scaleEncodeOption(a.thumbnail == null ? null : scaleEncodeBytes(a.thumbnail)),
    voice,
    tail,
  );
};
// Bytes of key, nonce, chunkSize, chunks, store and expiresAt in an encoded 0012 item.
const bulletinTailLength = (a) => 32 + 12 + 4 + scaleEncodeArray(a.chunks.map(() => new Uint8Array(32))).length
  + 1 + 32 + optionalString(a.store.mirror, MAX_URL_BYTES, "attachment mirror").length + 8;
function decodeBulletinFileAt(bytes, offset, budget) {
  const metaTag = bytes[offset];
  if (metaTag !== 0 && metaTag !== 1 && metaTag !== 2) throw new Error(`Unsupported FileMeta tag ${metaTag} at ${offset}`);
  const mime = scaleDecodeStringAt(bytes, offset + 1, ATTACHMENT_LIMITS.mimeBytes, "attachment mime");
  const size = scaleDecodeUInt32At(bytes, mime.offset);
  if (size.value < 1) throw new Error("attachment size out of range");
  let at = size.offset;
  let media = { kind: "file" };
  let blurhash = null;
  const readBlurhash = () => {
    const thumb = scaleDecodeOptionAt(bytes, at, (b, o) => scaleDecodeStringAt(b, o, ATTACHMENT_LIMITS.blurhashBytes, "attachment blurhash"));
    blurhash = thumb.value;
    at = thumb.offset;
  };
  if (metaTag === 1) {
    const width = scaleDecodeUInt32At(bytes, at);
    const height = scaleDecodeUInt32At(bytes, width.offset);
    at = height.offset;
    readBlurhash();
    media = { kind: "image", width: width.value, height: height.value };
  } else if (metaTag === 2) {
    const duration = scaleDecodeUInt32At(bytes, at);
    at = duration.offset;
    readBlurhash();
    media = { kind: "video", width: 0, height: 0, durationMs: duration.value * 1000 };
  }
  const name = scaleDecodeOptionAt(bytes, at, (b, o) => scaleDecodeStringAt(b, o, ATTACHMENT_LIMITS.nameBytes, "attachment name"));
  const preview = scaleDecodeOptionAt(bytes, name.offset, (b, o) => scaleDecodeBytesAt(b, o, ATTACHMENT_LIMITS.thumbnailBytes, "attachment preview"));
  const voice = scaleDecodeOptionAt(bytes, preview.offset, (b, o) => {
    const durationMs = scaleDecodeUInt32At(b, o);
    const waveform = scaleDecodeBytesAt(b, durationMs.offset, ATTACHMENT_LIMITS.waveform, "attachment waveform");
    return { value: { durationMs: durationMs.value, waveform: Array.from(waveform.value) }, offset: waveform.offset };
  });
  if (voice.value != null) {
    if (metaTag !== 0) throw new Error("a voice note has general FileMeta");
    media = { kind: "voice", ...voice.value };
  }
  const key = fixedBytesAt(bytes, voice.offset, 32, "attachment key");
  const nonce = fixedBytesAt(bytes, key.offset, 12, "attachment nonce");
  const chunkSize = scaleDecodeUInt32At(bytes, nonce.offset);
  if (chunkSize.value < 1 || chunkSize.value > ATTACHMENT_LIMITS.chunkSize) throw new Error("attachment chunkSize out of range");
  const chunks = scaleDecodeArrayAt(bytes, chunkSize.offset, (b, o) => fixedBytesAt(b, o, 32, "attachment chunk hash"), ATTACHMENT_LIMITS.chunks, "attachment chunks", budget);
  if (chunks.value.length < 1) throw new Error("an attachment has at least one chunk");
  const storeTag = bytes[chunks.offset];
  if (storeTag !== 0) throw new Error(`unknown attachment store ${storeTag}`);
  const genesis = fixedBytesAt(bytes, chunks.offset + 1, 32, "attachment store genesis");
  const mirror = scaleDecodeOptionAt(bytes, genesis.offset, (b, o) => scaleDecodeStringAt(b, o, MAX_URL_BYTES, "attachment mirror"));
  const expiresAt = scaleDecodeUInt64At(bytes, mirror.offset);
  return {
    value: {
      kind: "bulletinFile",
      mime: mime.value, name: name.value, size: size.value, media,
      blurhash, thumbnail: preview.value, key: key.value, nonce: nonce.value,
      chunkSize: chunkSize.value, chunks: chunks.value,
      store: { kind: "bulletin", genesis: genesis.value, mirror: mirror.value },
      expiresAt: Number(expiresAt.value),
    },
    offset: expiresAt.offset,
  };
}

// Spec 0013 capabilities (polkadot-chat-desktop docs/spec/0013-capabilities.md).
// Provisional kind:
//   capabilities(Capabilities) -> 252
// Capabilities = { version: u8 (1), kinds: [u8; 32] (bit k = byte k/8, bit
//   k%8, LSB first), fileVariants: Vec<u8>, hopDialects: Vec<HopDialect>,
//   features: u32 }
// HopDialect = enum { legacy = 0 (ChaCha20-Poly1305 + the V1 pool-entry
//   envelope, the phone apps), aesGcm = 1 (AES-256-GCM, the base-spec text) }
// Forward rule: a decoder reads the fields it knows and ignores bytes after
// `features`. In JS kinds, fileVariants and hopDialects are sorted number arrays.
export const CAPABILITIES_CONTENT_KIND = 252;
export const CAPABILITIES_VERSION = 1;
export const HOP_DIALECTS = Object.freeze({ legacy: 0, aesGcm: 1 });
export const CAPABILITY_FEATURES = Object.freeze({ groupsV2: 1 << 0, txIntents: 1 << 1 });
const CAPABILITY_LIST_MAX = 64;
const byteList = (values, name) => {
  const list = [...new Set(values ?? [])].sort((a, b) => a - b);
  if (list.length > CAPABILITY_LIST_MAX || list.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) throw new Error(`capabilities ${name} must be up to ${CAPABILITY_LIST_MAX} values 0..=255`);
  return scaleEncodeBytes(Uint8Array.from(list));
};
export function encodeCapabilitiesContent({ version = CAPABILITIES_VERSION, kinds, fileVariants = [], hopDialects = [], features = 0 }) {
  if (!Number.isInteger(version) || version < 1 || version > 255) throw new Error("capabilities version must be 1..=255");
  const bitmap = new Uint8Array(32);
  for (const k of kinds ?? []) {
    if (!Number.isInteger(k) || k < 0 || k > 255) throw new Error("a capabilities kind must be 0..=255");
    bitmap[k >> 3] |= 1 << (k & 7);
  }
  if (!Number.isInteger(features) || features < 0 || features > 0xffff_ffff) throw new Error("capabilities features must be a u32");
  return concatBytes(Uint8Array.of(version), bitmap, byteList(fileVariants, "fileVariants"), byteList(hopDialects, "hopDialects"), scaleEncodeUInt32(features));
}
export function encodeOpaqueCapabilitiesMessage({ messageId = makeAppUuid(), timestamp = chatTimestampNow(), ...capabilities }) {
  return encodeOpaqueRemoteMessage({ messageId, timestamp, content: concatBytes(Uint8Array.of(CAPABILITIES_CONTENT_KIND), encodeCapabilitiesContent(capabilities)) });
}
function decodeCapabilitiesAt(bytes, offset) {
  const version = fixedBytesAt(bytes, offset, 1, "capabilities version");
  if (version.value[0] < 1) throw new Error("capabilities version 0 is not defined");
  const bitmap = fixedBytesAt(bytes, version.offset, 32, "capabilities kinds");
  const kinds = [];
  for (let k = 0; k < 256; k += 1) if (bitmap.value[k >> 3] & (1 << (k & 7))) kinds.push(k);
  const fileVariants = scaleDecodeBytesAt(bytes, bitmap.offset, CAPABILITY_LIST_MAX, "capabilities fileVariants");
  const hopDialects = scaleDecodeBytesAt(bytes, fileVariants.offset, CAPABILITY_LIST_MAX, "capabilities hopDialects");
  const features = scaleDecodeUInt32At(bytes, hopDialects.offset);
  return {
    value: { version: version.value[0], kinds, fileVariants: Array.from(fileVariants.value), hopDialects: Array.from(hopDialects.value), features: features.value },
    offset: features.offset,
  };
}

export function encodeOpaqueDataChannelClosedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  offerId,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(11), scaleEncodeString(offerId)),
  });
}

export function encodeOpaqueChatAcceptedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  acceptedRequestId,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(Uint8Array.of(14), scaleEncodeString(acceptedRequestId)),
  });
}

export function encodeOpaqueDeviceAddedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  statementAccountId,
  encryptionPublicKey,
}) {
  requireX25519Key(encryptionPublicKey, "device X25519 public key");
  if (!(statementAccountId instanceof Uint8Array) || statementAccountId.length !== 32) {
    throw new Error("device statement account must be 32 bytes");
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(17),
      scaleEncodeBytes(statementAccountId),
      scaleEncodeBytes(encryptionPublicKey),
    ),
  });
}

export function encodeOpaqueDeviceChatAcceptedMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  acceptedRequestId,
  statementAccountId,
  encryptionPublicKey,
}) {
  requireX25519Key(encryptionPublicKey, "device X25519 public key");
  if (!(statementAccountId instanceof Uint8Array) || statementAccountId.length !== 32) {
    throw new Error("device statement account must be 32 bytes");
  }
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(20),
      scaleEncodeString(acceptedRequestId),
      statementAccountId,
      encryptionPublicKey,
    ),
  });
}

export function encodeOpaqueCoinageSendMessage({
  messageId = makeAppUuid(),
  timestamp = chatTimestampNow(),
  totalValue,
  coinKeys,
}) {
  return encodeOpaqueRemoteMessage({
    messageId,
    timestamp,
    content: concatBytes(
      Uint8Array.of(16),
      scaleEncodeCompactBigInt(BigInt(totalValue)),
      scaleEncodeArray(coinKeys.map((coinKey) => scaleEncodeBytes(coinKey))),
    ),
  });
}

function encodeOpaqueRemoteMessage({ messageId, timestamp, content }) {
  const remoteMessage = concatBytes(
    scaleEncodeString(messageId),
    scaleEncodeUInt64(BigInt(timestamp)),
    Uint8Array.of(0),
    content,
  );
  return scaleEncodeBytes(remoteMessage);
}

function scaleEncodeUInt128(value) {
  const encoded = new Uint8Array(16);
  let remaining = BigInt(value);
  for (let index = 0; index < 16; index += 1) {
    encoded[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return encoded;
}

function encodeMessageExchangeRequestPayload(requestId, opaqueMessages) {
  return concatBytes(
    scaleEncodeString(requestId),
    scaleEncodeArray(opaqueMessages),
  );
}

function encodeMessageExchangeResponsePayload(requestId, responseCode = 0) {
  return concatBytes(
    scaleEncodeString(requestId),
    Uint8Array.of(responseCode),
  );
}

export function encodeStatementDataRequest(requestId, opaqueMessages) {
  return concatBytes(
    Uint8Array.of(0),
    encodeMessageExchangeRequestPayload(requestId, opaqueMessages),
  );
}

export function encodeStatementDataResponse(requestId, responseCode = 0) {
  return concatBytes(
    Uint8Array.of(1),
    encodeMessageExchangeResponsePayload(requestId, responseCode),
  );
}

export function encodeStatementDataMultiRequest(requestId, opaqueMessages, session) {
  return concatBytes(
    Uint8Array.of(2),
    encodeMultiDeviceEnvelope(encodeMessageExchangeRequestPayload(requestId, opaqueMessages), session),
  );
}

export function encodeStatementDataMultiResponse(requestId, responseCode, session) {
  return concatBytes(
    Uint8Array.of(3),
    encodeMultiDeviceEnvelope(encodeMessageExchangeResponsePayload(requestId, responseCode), session),
  );
}

function encodeMultiDeviceEnvelope(innerPayload, session) {
  if (!Array.isArray(session?.peerDevices) || session.peerDevices.length === 0) {
    throw new Error("Cannot encode multi-device envelope without peer devices");
  }

  const oneshotKey = crypto.randomBytes(32);
  const encryptedPayload = chacha20Poly1305EncryptRawKey(oneshotKey, innerPayload);
  const devicesInfo = session.peerDevices.map((device) => {
    const keySharedSecret = device.sharedSecret ?? x25519SharedSecret(session.ownDeviceX25519PrivateKey, device.encryptionPublicKey);
    return concatBytes(
      device.statementAccountId,
      scaleEncodeBytes(chacha20Poly1305Encrypt(keySharedSecret, oneshotKey)),
    );
  });

  return concatBytes(
    scaleEncodeBytes(encryptedPayload),
    scaleEncodeArray(devicesInfo),
  );
}

export function encodeEncryptedStatementPayload(statementDataBytes, sharedSecret) {
  return scaleEncodeBytes(chacha20Poly1305Encrypt(sharedSecret, statementDataBytes));
}

export function encodeSessionRequestPayload(session, requestId, opaqueMessages, options = {}) {
  const useMultiDevice = !options.forceIdentity && (session.peerDevices?.length ?? 0) > 0;
  const statementData = useMultiDevice
    ? encodeStatementDataMultiRequest(requestId, opaqueMessages, session)
    : encodeStatementDataRequest(requestId, opaqueMessages);
  const sharedSecret = useMultiDevice
    ? session.sharedSecret
    : (session.identitySharedSecret ?? session.sharedSecret);
  return encodeEncryptedStatementPayload(statementData, sharedSecret);
}

export function encodeSessionResponsePayload(session, requestId, responseCode = 0, options = {}) {
  const useMultiDevice = !options.forceIdentity && (session.peerDevices?.length ?? 0) > 0;
  const statementData = useMultiDevice
    ? encodeStatementDataMultiResponse(requestId, responseCode, session)
    : encodeStatementDataResponse(requestId, responseCode);
  const sharedSecret = useMultiDevice
    ? session.sharedSecret
    : (session.identitySharedSecret ?? session.sharedSecret);
  return encodeEncryptedStatementPayload(statementData, sharedSecret);
}

export function decodeSessionStatementPayload(data, session, senderAccountId = null) {
  try {
    return decodeEncryptedStatementPayload(data, session.sharedSecret, session, senderAccountId);
  } catch {
    return decodeStatementData(chacha20Poly1305Decrypt(session.sharedSecret, data), session, senderAccountId);
  }
}

export function decodeEncryptedStatementPayload(payload, sharedSecret, session = null, senderAccountId = null) {
  const encrypted = scaleDecodeBytesAt(payload, 0, MAX_SCALE_BYTES, "encrypted session statement");
  const decrypted = chacha20Poly1305Decrypt(sharedSecret, encrypted.value);
  return decodeStatementData(decrypted, session, senderAccountId);
}

export function decodeStatementData(bytes, session = null, senderAccountId = null, budget = newScaleVectorBudget()) {
  const kind = bytes[0];
  if (kind === 0) {
    const request = decodeMessageExchangeRequestAt(bytes, 1, budget);
    return { kind: "request", ...request.value, offset: request.offset };
  }
  if (kind === 1) {
    const response = decodeMessageExchangeResponseAt(bytes, 1);
    return { kind: "response", ...response.value, offset: response.offset };
  }
  if (kind === 2) {
    const multiRequest = decodeMultiDeviceEnvelopeAt(bytes, 1, budget);
    if (session == null) {
      return { kind: "multirequest", ...multiRequest.value, offset: multiRequest.offset };
    }
    const requestBytes = decodeMultiDeviceInnerPayload(multiRequest.value, session, senderAccountId);
    const request = decodeMessageExchangeRequestAt(requestBytes, 0, budget);
    return { kind: "request", multiDevice: true, ...request.value, offset: multiRequest.offset };
  }
  if (kind === 3) {
    const multiResponse = decodeMultiDeviceEnvelopeAt(bytes, 1, budget);
    if (session == null) {
      return { kind: "multiresponse", ...multiResponse.value, offset: multiResponse.offset };
    }
    const responseBytes = decodeMultiDeviceInnerPayload(multiResponse.value, session, senderAccountId);
    const response = decodeMessageExchangeResponseAt(responseBytes, 0);
    return { kind: "response", multiDevice: true, ...response.value, offset: multiResponse.offset };
  }
  throw new Error(`Unsupported statement data kind: ${kind}`);
}

function decodeMultiDeviceEnvelopeAt(bytes, offset, budget) {
  const encryptedPayload = scaleDecodeBytesAt(bytes, offset, MAX_SCALE_BYTES, "multi-device ciphertext");
  const devicesInfo = scaleDecodeArrayAt(
    bytes,
    encryptedPayload.offset,
    decodeRequestDeviceInfoAt,
    MAX_MULTI_DEVICE_ENTRIES,
    "multi-device entries",
    budget,
  );
  return {
    value: {
      encryptedPayload: encryptedPayload.value,
      devicesInfo: devicesInfo.value,
    },
    offset: devicesInfo.offset,
  };
}

function decodeRequestDeviceInfoAt(bytes, offset) {
  const statementAccountId = fixedBytesAt(bytes, offset, 32, "device statement account");
  const encryptedKey = scaleDecodeBytesAt(bytes, statementAccountId.offset, MAX_ENCRYPTED_KEY_BYTES, "device encrypted key");
  return {
    value: {
      statementAccountId: statementAccountId.value,
      statementAccountIdHex: normalizeHex(bytesToHex(statementAccountId.value)),
      encryptedKey: encryptedKey.value,
    },
    offset: encryptedKey.offset,
  };
}

function decodeMultiDeviceInnerPayload(envelope, session, senderAccountId = null) {
  const ownAccountIdHex = normalizeHex(bytesToHex(session.ownAccountId));
  const senderAccountIdHex = senderAccountId == null ? null : normalizeHex(bytesToHex(senderAccountId));

  if (senderAccountIdHex === ownAccountIdHex) {
    for (const device of session.peerDevices ?? []) {
      const peerEntry = envelope.devicesInfo.find((entry) => (
        entry.statementAccountIdHex === device.statementAccountIdHex
      ));
      if (peerEntry != null) {
        const oneshotKey = chacha20Poly1305Decrypt(device.sharedSecret, peerEntry.encryptedKey);
        return chacha20Poly1305DecryptRawKey(oneshotKey, envelope.encryptedPayload);
      }
    }
    throw new Error("Own multi-device payload has no known peer device entry");
  }

  const ownDeviceEntry = envelope.devicesInfo.find((entry) => entry.statementAccountIdHex === ownAccountIdHex);
  if (ownDeviceEntry == null) {
    throw new Error("Peer multi-device payload has no entry for own statement account");
  }

  const keySharedSecret = session.multiDeviceKeySharedSecret ?? session.sharedSecret;
  const oneshotKey = chacha20Poly1305Decrypt(keySharedSecret, ownDeviceEntry.encryptedKey);
  return chacha20Poly1305DecryptRawKey(oneshotKey, envelope.encryptedPayload);
}

function decodeMessageExchangeRequestAt(bytes, offset, budget) {
  const requestId = decodeIdAt(bytes, offset, "session request id");
  offset = requestId.offset;
  const messages = scaleDecodeArrayAt(
    bytes,
    offset,
    (data, itemOffset) => decodeOpaqueMessageAt(data, itemOffset, budget),
    MAX_MESSAGES_PER_REQUEST,
    "message batch",
    budget,
  );
  return {
    value: {
      requestId: requestId.value,
      messages: messages.value,
    },
    offset: messages.offset,
  };
}

function decodeMessageExchangeResponseAt(bytes, offset) {
  const requestId = decodeIdAt(bytes, offset, "session response id");
  if (requestId.offset >= bytes.length) throw new Error("session response code exceeds buffer");
  return {
    value: {
      requestId: requestId.value,
      responseCode: bytes[requestId.offset],
    },
    offset: requestId.offset + 1,
  };
}

// Exported for the codec unit tests (round-trip a single opaque message
// without building a whole encrypted session statement).
export function decodeOpaqueMessageAt(bytes, offset, budget = newScaleVectorBudget()) {
  const opaque = scaleDecodeBytesAt(bytes, offset, MAX_OPAQUE_MESSAGE_BYTES, "opaque message");
  // Each opaque message is length-prefixed, so one undecodable message (e.g. a
  // rich-text image attachment) must not abort the rest of the batch — the app
  // resends its whole unacked backlog as a single request.
  let decoded;
  try {
    decoded = decodeRemoteMessage(opaque.value, budget);
  } catch (error) {
    decoded = { kind: "undecodable", error: error instanceof Error ? error.message : String(error) };
  }
  return { value: decoded, offset: opaque.offset };
}

// One Button of spec 0006. An unknown action tag has no known length, so
// the whole message is undecodable (the rest of the batch still decodes).
function decodeButtonAt(bytes, offset) {
  const label = scaleDecodeStringAt(bytes, offset, BUTTON_LABEL_MAX_BYTES, "button label");
  const tag = bytes[label.offset];
  const at = label.offset + 1;
  let value;
  if (tag === 0) value = scaleDecodeStringAt(bytes, at, MAX_TEXT_BYTES, "button command");
  else if (tag === 1) value = scaleDecodeBytesAt(bytes, at, BUTTON_PAYLOAD_MAX_BYTES, "button callback");
  else if (tag === 2) value = scaleDecodeStringAt(bytes, at, MAX_URL_BYTES, "button url");
  else if (tag === 3) value = scaleDecodeBytesAt(bytes, at, MAX_SCALE_BYTES, "button tx");
  else throw new Error(`unknown button action ${tag}`);
  return { value: { label: label.value, action: { [BUTTON_ACTIONS[tag]]: value.value } }, offset: value.offset };
}

function decodeRemoteMessage(bytes, budget) {
  let offset = 0;
  const messageId = decodeIdAt(bytes, offset, "message id");
  offset = messageId.offset;
  const timestamp = scaleDecodeUInt64At(bytes, offset);
  offset = timestamp.offset;
  const version = bytes[offset];
  if (version !== 0) {
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "unsupported",
      rawContent: bytes.slice(offset),
    };
  }
  offset += 1;

  const contentKind = bytes[offset];
  offset += 1;
  if (contentKind === 0) {
    const text = scaleDecodeStringAt(bytes, offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "text",
      text: text.value,
      offset: text.offset,
    };
  }
  if (contentKind === 14) {
    const accepted = decodeIdAt(bytes, offset, "accepted request id");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "chatAccepted",
      acceptedRequestId: accepted.value,
      offset: accepted.offset,
    };
  }
  if (contentKind === 17) {
    const statementAccountId = scaleDecodeBytesAt(bytes, offset, 32, "device statement account");
    if (statementAccountId.value.length !== 32) throw new Error("device statement account must be 32 bytes");
    const encryptionPublicKey = scaleDecodeBytesAt(bytes, statementAccountId.offset, 32, "device encryption key");
    if (encryptionPublicKey.value.length !== 32) throw new Error("device encryption key must be 32 bytes");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "deviceAdded",
      statementAccountId: statementAccountId.value,
      statementAccountIdHex: normalizeHex(bytesToHex(statementAccountId.value)),
      encryptionPublicKey: encryptionPublicKey.value,
      encryptionPublicKeyHex: normalizeHex(bytesToHex(encryptionPublicKey.value)),
      offset: encryptionPublicKey.offset,
    };
  }
  if (contentKind === 18) {
    // DeviceRemovedContent (mds.md "Removing old device"): one statementAccountId.
    const statementAccountId = scaleDecodeBytesAt(bytes, offset, 32, "removed device statement account");
    if (statementAccountId.value.length !== 32) throw new Error("removed device statement account must be 32 bytes");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "deviceRemoved",
      statementAccountId: statementAccountId.value,
      statementAccountIdHex: normalizeHex(bytesToHex(statementAccountId.value)),
      offset: statementAccountId.offset,
    };
  }
  if (contentKind === 20) {
    const accepted = decodeIdAt(bytes, offset, "accepted request id");
    offset = accepted.offset;
    const statementAccountId = fixedBytesAt(bytes, offset, 32, "device statement account");
    offset = statementAccountId.offset;
    const encryptionPublicKey = fixedBytesAt(bytes, offset, 32, "device encryption key");
    offset = encryptionPublicKey.offset;
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "deviceChatAccepted",
      acceptedRequestId: accepted.value,
      statementAccountId: statementAccountId.value,
      statementAccountIdHex: normalizeHex(bytesToHex(statementAccountId.value)),
      encryptionPublicKey: encryptionPublicKey.value,
      encryptionPublicKeyHex: normalizeHex(bytesToHex(encryptionPublicKey.value)),
      offset,
    };
  }
  if (contentKind === 15) {
    const richText = decodeRichTextAt(bytes, offset, budget);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "richText",
      text: richText.value.text ?? "",
      richText: richText.value,
      offset: richText.offset,
    };
  }
  if (contentKind === 16) {
    const totalValue = scaleDecodeCompactBigIntAt(bytes, offset);
    const coinKeys = scaleDecodeArrayAt(
      bytes,
      totalValue.offset,
      scaleDecodeBytesAt,
      MAX_COIN_KEYS_PER_MESSAGE,
      "coin keys",
      budget,
    );
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "coinageSend",
      totalValue: totalValue.value,
      totalValueString: totalValue.value.toString(),
      coinKeys: coinKeys.value,
      offset: coinKeys.offset,
    };
  }
  if (contentKind === 3) {
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "contactAdded",
      offset,
    };
  }
  if (contentKind === 4 || contentKind === 5) {
    const targetMessageId = decodeIdAt(bytes, offset, "reaction target id");
    const emoji = scaleDecodeStringAt(bytes, targetMessageId.offset, 64, "reaction emoji");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "reaction",
      removed: contentKind === 5,
      targetMessageId: targetMessageId.value,
      emoji: emoji.value,
      offset: emoji.offset,
    };
  }
  if (contentKind === 7) {
    const replyToMessageId = decodeIdAt(bytes, offset, "reply target id");
    const richText = decodeRichTextAt(bytes, replyToMessageId.offset, budget);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "reply",
      replyToMessageId: replyToMessageId.value,
      text: richText.value.text ?? "",
      richText: richText.value,
      offset: richText.offset,
    };
  }
  if (contentKind === 8) {
    // WebRTC call offer. The sdp blob is decoded only for framing — surface its
    // length, not its content. The offer's envelope messageId doubles as the
    // offerId a dataChannelClosed decline must reference.
    const sdp = scaleDecodeBytesAt(bytes, offset, MAX_SDP_BYTES, "call offer SDP");
    if (sdp.offset >= bytes.length) throw new Error("call offer purpose exceeds buffer");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "dataChannelOffer",
      purpose: bytes[sdp.offset],
      sdpLength: sdp.value.length,
      offset: sdp.offset + 1,
    };
  }
  if (contentKind === 11) {
    const offerId = decodeIdAt(bytes, offset, "call offer id");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "dataChannelClosed",
      offerId: offerId.value,
      offset: offerId.offset,
    };
  }
  if (contentKind === 12) {
    const targetMessageId = decodeIdAt(bytes, offset, "edit target id");
    const richText = decodeRichTextAt(bytes, targetMessageId.offset, budget);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "edited",
      targetMessageId: targetMessageId.value,
      text: richText.value.text ?? "",
      richText: richText.value,
      offset: richText.offset,
    };
  }
  if (contentKind === DELETED_CONTENT_KIND) {
    const targetMessageId = decodeIdAt(bytes, offset, "deletion target id");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "deleted",
      targetMessageId: targetMessageId.value,
      offset: targetMessageId.offset,
    };
  }
  if (contentKind === BOT_INFO_CONTENT_KIND) {
    const B = BOT_INFO_MAX_BYTES;
    const infoKind = fixedBytesAt(bytes, offset, 1, "bot info kind");
    const name = scaleDecodeStringAt(bytes, infoKind.offset, B.name, "bot info name");
    const description = scaleDecodeStringAt(bytes, name.offset, B.description, "bot info description");
    const greeting = scaleDecodeStringAt(bytes, description.offset, B.greeting, "bot info greeting");
    const commands = scaleDecodeArrayAt(bytes, greeting.offset, (b, at) => {
      const commandName = scaleDecodeStringAt(b, at, B.commandName, "bot info command name");
      const commandDescription = scaleDecodeStringAt(b, commandName.offset, B.commandDescription, "bot info command description");
      return { value: { name: commandName.value, description: commandDescription.value }, offset: commandDescription.offset };
    }, BOT_INFO_LIMITS.commands, "bot info commands", budget);
    const version = fixedBytesAt(bytes, commands.offset, 2, "bot info version");
    // v2: a v1 document ends here (balance = None).
    const balance = version.offset === bytes.length
      ? { value: null, offset: version.offset }
      : scaleDecodeOptionAt(bytes, version.offset, decodeBalanceHintAt);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "botInfo",
      botKind: infoKind.value[0],
      name: name.value,
      description: description.value,
      greeting: greeting.value,
      commands: commands.value,
      version: version.value[0] | (version.value[1] << 8),
      balance: balance.value,
      offset: balance.offset,
    };
  }
  if (contentKind === TYPING_CONTENT_KIND) {
    const until = scaleDecodeUInt64At(bytes, offset);
    const typingKind = fixedBytesAt(bytes, until.offset, 1, "typing kind");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "typing",
      until: Number(until.value),
      typingKind: typingKind.value[0],
      offset: typingKind.offset,
    };
  }
  if (contentKind === SEEN_RECEIPT_CONTENT_KIND) {
    const seenId = decodeIdAt(bytes, offset, "seen receipt message id");
    const seenAt = scaleDecodeUInt64At(bytes, seenId.offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "seenReceipt",
      seenMessageId: seenId.value,
      seenTimestamp: Number(seenAt.value),
      offset: seenAt.offset,
    };
  }
  if (contentKind === SEEN_CONTENT_KIND) {
    const upTo = decodeIdAt(bytes, offset, "seen upTo id");
    const at = scaleDecodeUInt64At(bytes, upTo.offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "seen",
      upTo: upTo.value,
      at: Number(at.value),
      offset: at.offset,
    };
  }
  if (contentKind === TRANSACTION_REFERENCE_CONTENT_KIND) {
    const chainId = scaleDecodeStringAt(bytes, offset, TX_SHORT_STRING_MAX_BYTES, "transaction reference chainId");
    const hash = scaleDecodeBytesAt(bytes, chainId.offset, TX_HASH_MAX_BYTES, "transaction reference hash");
    const status = fixedBytesAt(bytes, hash.offset, 1, "transaction reference status");
    if (status.value[0] > TX_STATUS.failed) throw new Error(`unknown transaction reference status ${status.value[0]}`);
    const block = scaleDecodeOptionAt(bytes, status.offset, scaleDecodeUInt32At);
    const note = scaleDecodeStringAt(bytes, block.offset, TX_NOTE_MAX_CHARS * 4, "transaction reference note");
    const intentMessageId = scaleDecodeOptionAt(bytes, note.offset, (b, at) => decodeIdAt(b, at, "transaction reference intent id"));
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "transactionReference",
      chainId: chainId.value,
      hash: hash.value,
      status: status.value[0],
      block: block.value,
      note: note.value,
      intentMessageId: intentMessageId.value,
      offset: intentMessageId.offset,
    };
  }
  if (contentKind === BUTTONS_CONTENT_KIND) {
    const text = scaleDecodeStringAt(bytes, offset);
    const rows = scaleDecodeArrayAt(
      bytes,
      text.offset,
      (b, rowOffset) => scaleDecodeArrayAt(b, rowOffset, decodeButtonAt, BUTTONS_MAX_PER_ROW, "button row", budget),
      BUTTONS_MAX_ROWS,
      "button rows",
      budget,
    );
    const oneShot = bytes[rows.offset];
    if (oneShot !== 0 && oneShot !== 1) throw new Error(`invalid buttons oneShot byte ${oneShot}`);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "buttons",
      text: text.value,
      rows: rows.value,
      oneShot: oneShot === 1,
      offset: rows.offset + 1,
    };
  }
  if (contentKind === BUTTON_PRESS_CONTENT_KIND) {
    const targetMessageId = decodeIdAt(bytes, offset, "button press target id");
    const position = fixedBytesAt(bytes, targetMessageId.offset, 2, "button press position");
    const payload = scaleDecodeBytesAt(bytes, position.offset, BUTTON_PAYLOAD_MAX_BYTES, "button press payload");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "buttonPress",
      targetMessageId: targetMessageId.value,
      row: position.value[0],
      index: position.value[1],
      payload: payload.value,
      offset: payload.offset,
    };
  }
  if (contentKind === GROUP_INFO_CONTENT_KIND) {
    const groupId = decodeIdAt(bytes, offset, "group id");
    const name = scaleDecodeStringAt(bytes, groupId.offset, GROUP_LIMITS.name * 4, "group name");
    const admin = fixedBytesAt(bytes, name.offset, 32, "group admin");
    const members = scaleDecodeArrayAt(bytes, admin.offset, (b, at) => {
      const account = fixedBytesAt(b, at, 32, "member account");
      const memberName = scaleDecodeStringAt(b, account.offset, GROUP_USERNAME_MAX_BYTES, "member username");
      const joinedAt = scaleDecodeUInt64At(b, memberName.offset);
      return {
        value: { account: account.value, accountHex: normalizeHex(bytesToHex(account.value)), username: memberName.value, joinedAt: Number(joinedAt.value) },
        offset: joinedAt.offset,
      };
    }, GROUP_LIMITS.members, "group members", budget);
    const version = scaleDecodeUInt32At(bytes, members.offset);
    const createdAt = scaleDecodeUInt64At(bytes, version.offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "groupInfo",
      groupId: groupId.value,
      name: name.value,
      admin: admin.value,
      adminHex: normalizeHex(bytesToHex(admin.value)),
      members: members.value,
      version: version.value,
      createdAt: Number(createdAt.value),
      offset: createdAt.offset,
    };
  }
  if (contentKind === GROUP_MESSAGE_CONTENT_KIND) {
    const groupId = decodeIdAt(bytes, offset, "group id");
    const infoVersion = scaleDecodeUInt32At(bytes, groupId.offset);
    const seq = scaleDecodeUInt64At(bytes, infoVersion.offset);
    if (seq.offset >= bytes.length) throw new Error("group message has no content");
    if (GROUP_KINDS.includes(bytes[seq.offset])) throw new Error("a group message cannot wrap a group kind");
    // The wrapped content decodes as a message of its own under this
    // envelope's id and timestamp (header = messageId, timestamp, version).
    const header = bytes.slice(0, offset - 1);
    const { messageId: _id, timestamp: _ts, offset: innerEnd, ...content } = decodeRemoteMessage(concatBytes(header, bytes.slice(seq.offset)), budget);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "groupMessage",
      groupId: groupId.value,
      infoVersion: infoVersion.value,
      seq: Number(seq.value),
      content,
      offset: innerEnd == null ? bytes.length : innerEnd - header.length + seq.offset,
    };
  }
  if (contentKind === GROUP_LEAVE_CONTENT_KIND) {
    const groupId = decodeIdAt(bytes, offset, "group id");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "groupLeave",
      groupId: groupId.value,
      offset: groupId.offset,
    };
  }
  if (contentKind === GROUP_CONTROL_CONTENT_KIND) {
    const control = decodeGroupControlAt(bytes, offset);
    if (control.offset !== bytes.length) throw new Error("groupControl has trailing bytes");
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "groupControl",
      control: control.value,
      offset: control.offset,
    };
  }
  if (contentKind === ATTACHMENT_CONTENT_KIND) {
    const items = scaleDecodeArrayAt(bytes, offset, (b, o) => decodeAttachmentItemAt(b, o, budget), ATTACHMENT_LIMITS.items, "attachment items", budget);
    if (items.value.length < 1) throw new Error("an attachment message has at least one item");
    const caption = scaleDecodeOptionAt(bytes, items.offset, (b, o) => scaleDecodeStringAt(b, o, ATTACHMENT_LIMITS.captionBytes, "attachment caption"));
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "attachment",
      items: items.value,
      caption: caption.value,
      offset: caption.offset,
    };
  }
  if (contentKind === CAPABILITIES_CONTENT_KIND) {
    const caps = decodeCapabilitiesAt(bytes, offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "capabilities",
      capabilities: caps.value,
      offset: caps.offset,
    };
  }
  if (contentKind === 13) {
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "leftChat",
      offset,
    };
  }
  if (contentKind === COMPACTED_MESSAGES_CONTENT_KIND) {
    const ref = decodeCompactionCommitAt(bytes, offset);
    return {
      messageId: messageId.value,
      timestamp: Number(timestamp.value),
      kind: "compactedMessages",
      ...ref.value,
      offset: ref.offset,
    };
  }
  return {
    messageId: messageId.value,
    timestamp: Number(timestamp.value),
    kind: "unsupported",
    contentKind,
    rawContent: bytes.slice(offset),
  };
}

export function encodeAppStatement({ walletPair, channel, topics, expiry, scaleEncodedPayload }) {
  const unsignedFields = [
    encodeStatementField(2, scaleEncodeUInt64(BigInt(expiry))),
    encodeStatementField(3, channel),
    ...topics.slice(0, 4).map((topic, index) => encodeStatementField(4 + index, topic)),
    encodeStatementField(8, scaleEncodedPayload),
  ].sort(compareStatementFields);

  const proofData = concatBytes(...unsignedFields);
  const signature = walletPair.sign(proofData);
  const proofField = encodeStatementField(
    0,
    concatBytes(Uint8Array.of(0), signature, walletPair.publicKey),
  );

  return scaleEncodeArray([proofField, ...unsignedFields].sort(compareStatementFields));
}

function encodeStatementField(index, encodedValue) {
  return concatBytes(Uint8Array.of(index), encodedValue);
}

function compareStatementFields(left, right) {
  return left[0] - right[0];
}

export async function submitAppStatement(requestRpc, options) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const expiry = options.expiryFactory(attempt);
    const encoded = encodeAppStatement({
      ...options,
      expiry,
    });
    const encodedHex = bytesToHex(encoded);
    try {
      const result = await requestRpc("statement_submit", [encodedHex]);
      ensureStatementSubmitSuccess(result);
      return { result, encodedBytes: encoded.length, priority: expiry.toString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error?.minExpiry != null && typeof options.noteRejectedPriority === "function") {
        options.noteRejectedPriority(error.minExpiry);
      }
      const reason = error?.statementSubmitReason ?? "";
      const retryablePriorityRejection =
        reason === "noAllowance" ||
        reason === "channelPriorityTooLow" ||
        reason === "accountFull" ||
        message.includes("noAllowance") ||
        message.includes("channelPriorityTooLow") ||
        message.includes("accountFull");
      if (retryablePriorityRejection && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 1_500 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Unreachable submit retry state");
}

function parseSubmitExpiry(value) {
  if (value == null) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? BigInt(value) : null;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return BigInt(value);
  }
  return null;
}

function statementSubmitError(message, details = {}) {
  const error = new Error(message);
  Object.assign(error, details);
  return error;
}

function ensureStatementSubmitSuccess(result) {
  if (result == null || typeof result !== "object") {
    return;
  }

  if (result.status === "new" || result.status === "known") {
    return;
  }

  if (result.status === "rejected") {
    throw statementSubmitError(`statement_submit rejected: ${result.reason ?? "unknown"}`, {
      statementSubmitStatus: result.status,
      statementSubmitReason: result.reason ?? "unknown",
      submittedExpiry: parseSubmitExpiry(result.submitted_expiry),
      minExpiry: parseSubmitExpiry(result.min_expiry),
    });
  }

  if (result.status === "invalid") {
    throw statementSubmitError(`statement_submit invalid: ${result.reason ?? "unknown"}`, {
      statementSubmitStatus: result.status,
      statementSubmitReason: result.reason ?? "unknown",
      submittedSize: result.submitted_size ?? null,
      maxSize: result.max_size ?? null,
    });
  }

  if (result.status === "knownExpired") {
    throw statementSubmitError("statement_submit knownExpired", {
      statementSubmitStatus: result.status,
    });
  }

  if (result.status === "internalError") {
    throw statementSubmitError(`statement_submit internalError: ${result.error ?? "unknown"}`, {
      statementSubmitStatus: result.status,
      statementSubmitDetail: result.error ?? null,
    });
  }
}
