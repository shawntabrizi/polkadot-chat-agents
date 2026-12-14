// Named network profiles keep People, identity, Bulletin, and HOP endpoints
// together. A People endpoint alone cannot identify the matching off-chain
// services or attachment network.

const PEOPLE_ENDPOINTS = Object.freeze([
  "wss://people-paseo.rotko.net",
  "wss://rpc.interweb-it.com/people-paseo",
  "wss://people-paseo.gatotech.network",
]);

const BULLETIN_HOP_ENDPOINTS = Object.freeze([
  "wss://bullet.sik.rocks",
  "wss://bulletin-paseo.tservices.es:8443",
  "wss://bullet.tunastaking.eu",
]);

export const PRODUCTS_DEVNET = Object.freeze({
  id: "devnet",
  name: "Polkadot Products Devnet",
  peopleEndpoints: PEOPLE_ENDPOINTS,
  identityBackendUrl: "https://polkadot-app.api.polkadotcommunity.foundation",
  identityRegistrationAuth: "client-proof",
  bulletin: Object.freeze({
    name: "Bulletin Products Devnet",
    rpcEndpoint: BULLETIN_HOP_ENDPOINTS[0],
    hopEndpoints: BULLETIN_HOP_ENDPOINTS,
  }),
});

export const PASEO = Object.freeze({
  id: "paseo",
  name: "Paseo Next v2",
  peopleEndpoints: Object.freeze([
    "wss://paseo-people-next-system-rpc.polkadot.io",
  ]),
  // The identity service the Polkadot app (Trinity) uses on Paseo Next.
  // identity.dotspark.app reports the same attester account (0xb6b08cb3…5403)
  // but is a retired test deployment: its claims never reach the chain.
  identityBackendUrl: "https://identity.parity-prod.parity.io",
  identityRegistrationAuth: "client-proof",
  // Asset Hub, where DotnsGateway.AccountNames lives: the only place the
  // Polkadot app looks a peer up (name + chat key). A bot the chain attested
  // but DotNS does not list cannot be found, scanned or accepted.
  assetHubEndpoints: Object.freeze([
    "wss://paseo-asset-hub-next-rpc.polkadot.io",
  ]),
  bulletin: Object.freeze({
    name: "Bulletin Paseo Next v2",
    rpcEndpoint: "wss://paseo-bulletin-next-rpc.polkadot.io",
    hopEndpoints: Object.freeze([
      "wss://paseo-hop-next-0.polkadot.io",
      "wss://paseo-hop-next-1.polkadot.io",
    ]),
  }),
});

// Polkadot mainnet: the network the released Polkadot app (Google Play
// io.pcf.polkadotapp, 2026-12-09) runs on. The app's own build carries no
// endpoints (Firebase Remote Config); these come from PCF's published
// production stack, Polkadot-Community-Foundation/trinity-stack-polkadot
// model.json, checked live 2026-12-14 (every HOP node serves hop_*).
// The identity service runs its attestation layer in hard mode: a bot's key
// proof alone is refused (403 INTEGRITY_FAILED), so a bot registers with an
// enrollment voucher from the service's operator (PCA_IDENTITY_VOUCHER).
export const POLKADOT = Object.freeze({
  id: "polkadot",
  name: "Polkadot",
  peopleEndpoints: Object.freeze([
    "wss://polkadot-people-rpc.polkadot.io",
    "wss://people-polkadot-rpc.n.dwellir.com",
  ]),
  identityBackendUrl: "https://polkadot-app.api.pcf.network",
  identityRegistrationAuth: "voucher",
  assetHubEndpoints: Object.freeze([
    "wss://polkadot-asset-hub-rpc.polkadot.io",
    "wss://asset-hub-polkadot-rpc.n.dwellir.com",
  ]),
  bulletin: Object.freeze({
    name: "Bulletin Polkadot",
    rpcEndpoint: "wss://bulletin-rpc.polkadot.io",
    hopEndpoints: Object.freeze([
      "wss://bulletin.dpstk.de",
      "wss://bulletin.faradaynodes.com",
      "wss://bulletin-rpc.obis.dev",
      "wss://rpc.interweb-it.com/bulletin-polkadot-col",
      "wss://bulletin.tservices.es:30549",
      "wss://bulletin.rubynodes.io",
      "wss://bulletin.amperfix.de",
    ]),
  }),
});

// The local sandbox (sandbox/): a store node and a directory that plays the
// People chain and the identity backend, on this machine only. It has no
// fixed endpoints — `pca create --network sandbox` reads them from the running
// daemon — and its store node and HOP node speak plain ws:// on loopback, the
// one place a bot may connect without TLS. The daemon's HOP node plays the
// Bulletin network: `pca create` saves its URL as the bot's upload node and
// registers the bot's upload signer for the sandbox's Bulletin allowance.
export const SANDBOX = Object.freeze({
  id: "sandbox",
  name: "Local sandbox",
  peopleEndpoints: Object.freeze([]),
  identityBackendUrl: null,
  identityRegistrationAuth: "sandbox",
  bulletin: null,
  insecureEndpoints: true,
});

export const DEFAULT_NETWORK_PROFILE = PRODUCTS_DEVNET.id;
export const NETWORK_PROFILES = Object.freeze([PRODUCTS_DEVNET, PASEO, POLKADOT, SANDBOX]);
export const NETWORK_PROFILE_IDS = Object.freeze(NETWORK_PROFILES.map((profile) => profile.id));

export function configuredNetworkProfile(id) {
  return NETWORK_PROFILES.find((profile) => profile.id === id) ?? null;
}

export function peopleEndpointsFor(endpoint, profileId = null) {
  const primary = String(endpoint ?? "").trim();
  const profile = configuredNetworkProfile(profileId);
  const endpoints = profile ? [primary, ...profile.peopleEndpoints] : [primary];
  return [...new Set(endpoints.filter(Boolean))];
}
