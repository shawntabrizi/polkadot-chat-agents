// chat-spec RFC-0006 (seen receipt, kind 22) and RFC-0007 (request cancel,
// request content version 2): codec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getPublicKey, secretFromSeed, sign } from "@scure/sr25519";
import {
  decodeEncryptedChatRequestPayload,
  decodeOpaqueMessageAt,
  encodeNativeChatRequestCancel,
  encodeNativeChatRequestV2,
  encodeOpaqueSeenReceiptMessage,
  generateX25519Keypair,
  verifyChatRequestCancelProof,
  verifyChatRequestIdentityProof,
} from "../vendor/app-chat-codec.mjs";

const hex = (b) => Buffer.from(b).toString("hex");
const wallet = (n) => {
  const secret = secretFromSeed(new Uint8Array(32).fill(n));
  return { publicKey: getPublicKey(secret), sign: (m) => sign(secret, m) };
};

test("seen receipt: the content bytes equal the Android conformance vector", () => {
  const opaque = encodeOpaqueSeenReceiptMessage({
    messageId: "m1", timestamp: 5, seenMessageId: "0f8fad5b-d9cb-469f-a165-70867728950e", seenTimestamp: 1_752_900_000,
  });
  // SeenScaleConformanceTest.kt (polkadot-android-community)
  const vector = "16" + "90" + "30663866616435622d643963622d343639662d613136352d373038363737323839353065" + "a0217b6800000000";
  assert.ok(hex(opaque).endsWith(vector));
  const m = decodeOpaqueMessageAt(opaque, 0).value;
  assert.equal(m.kind, "seenReceipt");
  assert.equal(m.seenMessageId, "0f8fad5b-d9cb-469f-a165-70867728950e");
  assert.equal(m.seenTimestamp, 1_752_900_000);
});

const parties = () => {
  const phone = wallet(1);
  const phoneChat = generateX25519Keypair(); // the phone's identity chat key
  const bot = wallet(2);
  const botChat = generateX25519Keypair();
  return { phone, phoneChat, bot, botChat };
};

test("a cancel decodes as version `cancel` and its K(A,B) proof verifies", () => {
  const { phone, phoneChat, bot, botChat } = parties();
  const c = encodeNativeChatRequestCancel({ walletPair: phone, botAccountId: bot.publicKey, botIdentifierKey: botChat.publicKey, ownX25519PrivateKey: phoneChat.privateKey, messageId: "req-1", timestamp: 2000 });
  const d = decodeEncryptedChatRequestPayload(c.payload, botChat.privateKey, bot.publicKey);
  assert.equal(d.requestContentVersion, "cancel");
  assert.equal(d.messageId, "req-1");
  assert.equal(d.timestamp, 2000);
  assert.equal(d.peerAccountIdHex.replace(/^0x/, ""), hex(phone.publicKey));
  assert.equal(verifyChatRequestCancelProof(d, botChat.privateKey, phoneChat.publicKey), true);
});

test("a cancel proof fails under another chat key, for another request id, and as a request proof", () => {
  const { phone, phoneChat, bot, botChat } = parties();
  const c = encodeNativeChatRequestCancel({ walletPair: phone, botAccountId: bot.publicKey, botIdentifierKey: botChat.publicKey, ownX25519PrivateKey: phoneChat.privateKey, messageId: "req-1" });
  const d = decodeEncryptedChatRequestPayload(c.payload, botChat.privateKey, bot.publicKey);
  assert.equal(verifyChatRequestCancelProof(d, botChat.privateKey, generateX25519Keypair().publicKey), false);
  assert.equal(verifyChatRequestCancelProof({ ...d, messageId: "req-2" }, botChat.privateKey, phoneChat.publicKey), false);
  assert.equal(verifyChatRequestIdentityProof(d, botChat.privateKey, phoneChat.publicKey), false);
  // A request is never a cancel.
  const r = encodeNativeChatRequestV2({ walletPair: phone, botAccountId: bot.publicKey, botIdentifierKey: botChat.publicKey, ownX25519PrivateKey: phoneChat.privateKey, ownDeviceX25519PublicKey: generateX25519Keypair().publicKey, text: "hi", messageId: "req-1" });
  const rd = decodeEncryptedChatRequestPayload(r.payload, botChat.privateKey, bot.publicKey);
  assert.equal(rd.requestContentVersion, "v2");
  assert.equal(verifyChatRequestCancelProof(rd, botChat.privateKey, phoneChat.publicKey), false);
});
