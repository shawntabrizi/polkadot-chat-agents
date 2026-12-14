// A group send the statement store can never take (finding 5, option B).
//
// Group statements use the base spec's Expiry (now + 14 days, spec 0011);
// 1:1 statements use u32.max and never expire. A statement replaces another
// only with a strictly higher priority, so a 1:1 statement never leaves the
// account, and once 1:1 chats fill `max_count` (about seven peers on a
// Polkadot mainnet lite person: 15 statements) the node refuses every group
// statement with `accountFull`. Nothing the bot can submit makes room.
//
// The spec stays as it is (owner decision, 2026-12-14). Instead the group's
// admins hear about it by DM — at most once per group per `everyMs` — and the
// operator sees BOT_GROUP2_ACCOUNT_FULL.
import { ROLES } from "./group-codec.mjs";

export const DEFAULT_GROUP_FULL_TEXT =
  "⚠️ I can't post in the group \"{group}\": my statement allowance on this network is full of direct chats, and group messages rank below them. Direct messages still work.";

/** The budget's early refusal, or the node's. */
export const isAccountFullError = (error) =>
  error?.statementBudget === "full"
  || /accountFull|full of higher-priority/.test(`${error?.statementSubmitReason ?? ""} ${error?.message ?? ""}`);

export const createGroupFullNotice = ({
  selfHex,
  notify,                 // (peerHex, text) -> Promise
  text = DEFAULT_GROUP_FULL_TEXT,
  everyMs = 6 * 3_600_000,
  now = () => Date.now(),
  log = () => {},
} = {}) => {
  const lastAt = new Map(); // groupId -> ms
  return {
    /** Call with a failed group send. Returns the admins told (empty when rate-limited or not "full"). */
    async onFailure(group, error) {
      if (!group || !isAccountFullError(error)) return [];
      const groupId = group.groupId;
      const first = !lastAt.has(groupId);
      log("BOT_GROUP2_ACCOUNT_FULL", { group: groupId, first });
      if (!first && now() - lastAt.get(groupId) < everyMs) return [];
      lastAt.set(groupId, now());
      const self = String(selfHex).toLowerCase();
      const admins = (group.state?.members ?? [])
        .filter((m) => m.role >= ROLES.admin && String(m.account).toLowerCase() !== self)
        .map((m) => m.account);
      const name = group.state?.name ?? groupId;
      const body = text.replaceAll("{group}", String(name));
      for (const admin of admins) {
        await notify(admin, body).catch((e) => log("BOT_GROUP2_ACCOUNT_FULL_NOTICE_FAILED", { group: groupId, to: admin, error: String(e?.message ?? e) }));
      }
      return admins;
    },
  };
};
