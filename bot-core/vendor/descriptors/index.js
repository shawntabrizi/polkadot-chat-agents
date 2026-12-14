import { _Enum } from 'polkadot-api';

const table = new Uint8Array(128);
for (let i = 0; i < 64; i++) table[i < 26 ? i + 65 : i < 52 ? i + 71 : i < 62 ? i - 4 : i * 4 - 205] = i;
const toBinary = (base64) => {
  const n = base64.length, bytes = new Uint8Array((n - Number(base64[n - 1] === "=") - Number(base64[n - 2] === "=")) * 3 / 4 | 0);
  for (let i2 = 0, j = 0; i2 < n; ) {
    const c0 = table[base64.charCodeAt(i2++)], c1 = table[base64.charCodeAt(i2++)];
    const c2 = table[base64.charCodeAt(i2++)], c3 = table[base64.charCodeAt(i2++)];
    bytes[j++] = c0 << 2 | c1 >> 4;
    bytes[j++] = c1 << 4 | c2 >> 2;
    bytes[j++] = c2 << 6 | c3;
  }
  return bytes;
};

const descriptorValues$5 = import('./descriptors-BWJJWkii.js').then((module) => module["PaseoPeopleNext"]);
const metadataTypes$5 = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset$5 = {};
const extensions$5 = {};
const getMetadata$6 = () => import('./paseoPeopleNext_metadata-BGNZi6lr.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis$5 = "0x4a2b5b737de1da59e209b0000a876ec2fa20035dc34fd292a848da32d255ad48";
const _allDescriptors$5 = { descriptors: descriptorValues$5, metadataTypes: metadataTypes$5, asset: asset$5, extensions: extensions$5, getMetadata: getMetadata$6, genesis: genesis$5 };

const descriptorValues$4 = import('./descriptors-BWJJWkii.js').then((module) => module["BulletinPaseoNextV2"]);
const metadataTypes$4 = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset$4 = {};
const extensions$4 = {};
const getMetadata$5 = () => import('./bulletinPaseoNextV2_metadata-BXuTEONY.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis$4 = "0x8cfe6717dc4becfda2e13c488a1e2061ff2dfee96e7d031157f72d36716c0a22";
const _allDescriptors$4 = { descriptors: descriptorValues$4, metadataTypes: metadataTypes$4, asset: asset$4, extensions: extensions$4, getMetadata: getMetadata$5, genesis: genesis$4 };

const descriptorValues$3 = import('./descriptors-BWJJWkii.js').then((module) => module["ProductsDevnetPeople"]);
const metadataTypes$3 = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset$3 = {};
const extensions$3 = {};
const getMetadata$4 = () => import('./productsDevnetPeople_metadata-Bj4PrcP7.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis$3 = "0xe6c30d6e148f250b887105237bcaa5cb9f16dd203bf7b5b9d4f1da7387cb86ec";
const _allDescriptors$3 = { descriptors: descriptorValues$3, metadataTypes: metadataTypes$3, asset: asset$3, extensions: extensions$3, getMetadata: getMetadata$4, genesis: genesis$3 };

const descriptorValues$2 = import('./descriptors-BWJJWkii.js').then((module) => module["ProductsDevnetBulletin"]);
const metadataTypes$2 = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset$2 = {};
const extensions$2 = {};
const getMetadata$3 = () => import('./productsDevnetBulletin_metadata-DhVbC0FQ.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis$2 = "0xe101f0fa4627d29a257645e02be86d80378fea1a2bf8fa6a918d150ebc760a59";
const _allDescriptors$2 = { descriptors: descriptorValues$2, metadataTypes: metadataTypes$2, asset: asset$2, extensions: extensions$2, getMetadata: getMetadata$3, genesis: genesis$2 };

const descriptorValues$1 = import('./descriptors-BWJJWkii.js').then((module) => module["PolkadotPeople"]);
const metadataTypes$1 = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset$1 = {};
const extensions$1 = {};
const getMetadata$2 = () => import('./polkadotPeople_metadata-BPX1unNs.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis$1 = "0x67fa177a097bfa18f77ea95ab56e9bcdfeb0e5b8a40e46298bb93e16b6fc5008";
const _allDescriptors$1 = { descriptors: descriptorValues$1, metadataTypes: metadataTypes$1, asset: asset$1, extensions: extensions$1, getMetadata: getMetadata$2, genesis: genesis$1 };

const descriptorValues = import('./descriptors-BWJJWkii.js').then((module) => module["PolkadotBulletin"]);
const metadataTypes = import('./metadataTypes-BL-AV2iC.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const asset = {};
const extensions = {};
const getMetadata$1 = () => import('./polkadotBulletin_metadata-B3ggWH8z.js').then(
  (module) => toBinary("default" in module ? module.default : module)
);
const genesis = "0x2761c95259d59e55ae3daf756c1413b46e45a5a2987299f8ef8e5d8e4776cbc4";
const _allDescriptors = { descriptors: descriptorValues, metadataTypes, asset, extensions, getMetadata: getMetadata$1, genesis };

const DigestItem = _Enum;
const Phase = _Enum;
const DispatchClass = _Enum;
const TokenError = _Enum;
const ArithmeticError = _Enum;
const TransactionalError = _Enum;
const BalanceStatus = _Enum;
const TransactionPaymentEvent = _Enum;
const XcmV5Junctions = _Enum;
const XcmV5Junction = _Enum;
const XcmV5NetworkId = _Enum;
const XcmV3JunctionBodyId = _Enum;
const XcmV2JunctionBodyPart = _Enum;
const XcmV5Instruction = _Enum;
const XcmV3MultiassetFungibility = _Enum;
const XcmV3MultiassetAssetInstance = _Enum;
const XcmV3MaybeErrorCode = _Enum;
const XcmV2OriginKind = _Enum;
const XcmV5AssetFilter = _Enum;
const XcmV5WildAsset = _Enum;
const XcmV2MultiassetWildFungibility = _Enum;
const XcmV3WeightLimit = _Enum;
const XcmVersionedAssets = _Enum;
const XcmV3MultiassetAssetId = _Enum;
const XcmV3Junctions = _Enum;
const XcmV3Junction = _Enum;
const XcmV3JunctionNetworkId = _Enum;
const XcmVersionedLocation = _Enum;
const UpgradeGoAhead = _Enum;
const UpgradeRestriction = _Enum;
const BalancesTypesReasons = _Enum;
const TransactionPaymentReleases = _Enum;
const XcmV3Response = _Enum;
const XcmV3TraitsError = _Enum;
const XcmV4Response = _Enum;
const XcmPalletVersionMigrationStage = _Enum;
const XcmVersionedAssetId = _Enum;
const MultiAddress = _Enum;
const BalancesAdjustmentDirection = _Enum;
const XcmVersionedXcm = _Enum;
const XcmV3Instruction = _Enum;
const XcmV3MultiassetMultiAssetFilter = _Enum;
const XcmV3MultiassetWildMultiAsset = _Enum;
const XcmV4Instruction = _Enum;
const XcmV4AssetAssetFilter = _Enum;
const XcmV4AssetWildAsset = _Enum;
const TransactionValidityUnknownTransaction = _Enum;
const TransactionValidityTransactionSource = _Enum;
const XcmVersionedAsset = _Enum;
const IdentityJudgement = _Enum;
const IdentityData = _Enum;

const metadatas = {
  ["0x12c3c05947a1043efc4002dc82f25fed18cc0c78aff9b153db62b432a7602f1d"]: _allDescriptors$5,
  ["0x5f6f2d48325e874a80f178e2c78c654b7bb916e881aa2a4160ebd1c6b27eef6c"]: _allDescriptors$4,
  ["0xfa5e746b7259049246ff38de55591690115df6e38522464c497027cdf562f41f"]: _allDescriptors$3,
  ["0xcfc45b6f601f6e2971053639331432857feea30c7668279df079b33eed7e01dc"]: _allDescriptors$2,
  ["0x6cdccc98a5b2d94a626dbd07b2279c42d859c7642fe2ee65dcdde3051e5c496d"]: _allDescriptors$1,
  ["0x48b3cedcec8b4ff7a582d26678e06a32fff0e5eb651dc5d80f30f7a3a10f6e19"]: _allDescriptors
};
const getMetadata = async (codeHash) => {
  try {
    return await metadatas[codeHash].getMetadata();
  } catch {
  }
  return null;
};

export { ArithmeticError, BalanceStatus, BalancesAdjustmentDirection, BalancesTypesReasons, DigestItem, DispatchClass, IdentityData, IdentityJudgement, MultiAddress, Phase, TokenError, TransactionPaymentEvent, TransactionPaymentReleases, TransactionValidityTransactionSource, TransactionValidityUnknownTransaction, TransactionalError, UpgradeGoAhead, UpgradeRestriction, XcmPalletVersionMigrationStage, XcmV2JunctionBodyPart, XcmV2MultiassetWildFungibility, XcmV2OriginKind, XcmV3Instruction, XcmV3Junction, XcmV3JunctionBodyId, XcmV3JunctionNetworkId, XcmV3Junctions, XcmV3MaybeErrorCode, XcmV3MultiassetAssetId, XcmV3MultiassetAssetInstance, XcmV3MultiassetFungibility, XcmV3MultiassetMultiAssetFilter, XcmV3MultiassetWildMultiAsset, XcmV3Response, XcmV3TraitsError, XcmV3WeightLimit, XcmV4AssetAssetFilter, XcmV4AssetWildAsset, XcmV4Instruction, XcmV4Response, XcmV5AssetFilter, XcmV5Instruction, XcmV5Junction, XcmV5Junctions, XcmV5NetworkId, XcmV5WildAsset, XcmVersionedAsset, XcmVersionedAssetId, XcmVersionedAssets, XcmVersionedLocation, XcmVersionedXcm, _allDescriptors$4 as bulletinPaseoNextV2, getMetadata, _allDescriptors$5 as paseoPeopleNext, _allDescriptors as polkadotBulletin, _allDescriptors$1 as polkadotPeople, _allDescriptors$2 as productsDevnetBulletin, _allDescriptors$3 as productsDevnetPeople };
