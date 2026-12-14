// Chain descriptors, shipped pre-generated. Published packages must not run
// `papi generate` on the consumer's machine (its codegen toolchain breaks under
// consumer hoisting), so `prepare` generates at dev-install/pack time and this
// module re-exports the committed-to-tarball dist by relative path — no
// file:-protocol dependency involved.
import {
  paseoPeopleNext,
  bulletinPaseoNextV2,
  productsDevnetPeople,
  productsDevnetBulletin,
  polkadotPeople,
  polkadotBulletin,
} from "../vendor/descriptors/index.js";

export { paseoPeopleNext, bulletinPaseoNextV2, productsDevnetPeople, productsDevnetBulletin, polkadotPeople, polkadotBulletin };

/** The People descriptor for a network profile id; Products Devnet's for a custom endpoint. */
export function peopleDescriptorFor(profileId) {
  return profileId === "paseo" ? paseoPeopleNext : profileId === "polkadot" ? polkadotPeople : productsDevnetPeople;
}
