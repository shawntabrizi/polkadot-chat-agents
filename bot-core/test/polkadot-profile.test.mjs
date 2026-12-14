// The Polkadot mainnet profile: the network the released Polkadot app runs on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMnemonic } from "@polkadot-labs/hdkd-helpers";
import { NETWORK_PROFILE_IDS, POLKADOT, configuredNetworkProfile } from "../lib/network-config.mjs";
import { peopleDescriptorFor, polkadotPeople, paseoPeopleNext, productsDevnetPeople } from "../lib/descriptors.mjs";
import { bulletinConfig } from "../lib/bulletin.mjs";
import { acquireIdentitySession } from "../lib/register.mjs";

test("the polkadot profile: mainnet People, Asset Hub, Bulletin and HOP, the PCF identity service, vouchers", () => {
  assert.ok(NETWORK_PROFILE_IDS.includes("polkadot"));
  const profile = configuredNetworkProfile("polkadot");
  assert.equal(profile, POLKADOT);
  assert.equal(profile.peopleEndpoints[0], "wss://polkadot-people-rpc.polkadot.io");
  assert.equal(profile.assetHubEndpoints[0], "wss://polkadot-asset-hub-rpc.polkadot.io");
  assert.equal(profile.identityBackendUrl, "https://polkadot-app.api.pcf.network");
  assert.equal(profile.identityRegistrationAuth, "voucher");
  assert.equal(profile.bulletin.rpcEndpoint, "wss://bulletin-rpc.polkadot.io");
  assert.equal(profile.bulletin.hopEndpoints.length, 7);
  for (const url of [...profile.peopleEndpoints, ...profile.assetHubEndpoints, ...profile.bulletin.hopEndpoints]) {
    assert.equal(new URL(url).protocol, "wss:", url);
  }
});

test("each profile reads People with its own descriptor; mainnet People is the Polkadot People genesis", () => {
  assert.equal(peopleDescriptorFor("polkadot"), polkadotPeople);
  assert.equal(peopleDescriptorFor("paseo"), paseoPeopleNext);
  assert.equal(peopleDescriptorFor("devnet"), productsDevnetPeople);
  assert.equal(peopleDescriptorFor(null), productsDevnetPeople, "a custom endpoint keeps the devnet descriptor");
  assert.equal(polkadotPeople.genesis, "0x67fa177a097bfa18f77ea95ab56e9bcdfeb0e5b8a40e46298bb93e16b6fc5008");
});

test("the polkadot profile's Bulletin: mainnet RPC and the PCF IPFS gateway", () => {
  const config = bulletinConfig({}, POLKADOT);
  assert.equal(config.endpoint, "wss://bulletin-rpc.polkadot.io");
  assert.equal(config.gateway, "https://ipfs.api.pcf.network/ipfs/");
});

test("voucherOnly: no key-proof attempt, the voucher is redeemed at once, and its absence is a clear error", async () => {
  const mnemonic = generateMnemonic(128);
  const voucher = Buffer.alloc(32, 9).toString("base64");
  const headers = [];
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith("/auth/challenges")) return new Response(JSON.stringify({ challenge: Buffer.alloc(32, 1).toString("base64") }), { status: 200 });
    headers.push(new Headers(options.headers));
    return new Response(JSON.stringify({ token: "voucher.jwt", refreshToken: "r" }), { status: 200 });
  };
  const session = await acquireIdentitySession({ backendUrl: "https://identity.example.test", mnemonic, enrollmentVoucher: voucher, voucherOnly: true, fetchImpl });
  assert.equal(session.token, "voucher.jwt");
  assert.equal(headers.length, 1, "one token request, no key-proof attempt first");
  assert.equal(headers[0].get("auth-attestation-type"), "voucher");
  await assert.rejects(
    acquireIdentitySession({ backendUrl: "https://identity.example.test", mnemonic, voucherOnly: true, fetchImpl }),
    /PCA_IDENTITY_VOUCHER/,
  );
});
