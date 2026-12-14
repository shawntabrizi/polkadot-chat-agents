// Finding 5, option B: a full account refuses group statements; admins hear it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGroupFullNotice, isAccountFullError } from "../lib/group-full-notice.mjs";

const SELF = `0x${"aa".repeat(32)}`;
const OWNER = `0x${"01".repeat(32)}`;
const ADMIN = `0x${"02".repeat(32)}`;
const MEMBER = `0x${"03".repeat(32)}`;
const group = {
  groupId: "g1",
  state: { name: "Team", members: [
    { account: OWNER, role: 2 }, { account: ADMIN, role: 1 }, { account: MEMBER, role: 0 }, { account: SELF, role: 1 },
  ] },
};
const full = Object.assign(new Error("statement allowance is full of higher-priority statements"), { statementBudget: "full" });

test("isAccountFullError: the budget's refusal and the node's accountFull; nothing else", () => {
  assert.equal(isAccountFullError(full), true);
  assert.equal(isAccountFullError(Object.assign(new Error("statement_submit rejected: accountFull"), { statementSubmitReason: "accountFull" })), true);
  assert.equal(isAccountFullError(new Error("socket closed")), false);
  assert.equal(isAccountFullError(null), false);
});

test("the owner and admins (not plain members, not the bot) get one DM, with the group name", async () => {
  const sent = [];
  const notice = createGroupFullNotice({ selfHex: SELF, notify: async (to, text) => { sent.push([to, text]); } });
  assert.deepEqual(await notice.onFailure(group, full), [OWNER, ADMIN]);
  assert.equal(sent.length, 2);
  assert.match(sent[0][1], /"Team"/);
});

test("at most once per group per window; other failures say nothing", async () => {
  let t = 0;
  const sent = [];
  const logs = [];
  const notice = createGroupFullNotice({ selfHex: SELF, now: () => t, everyMs: 1000, notify: async (to) => { sent.push(to); }, log: (e) => logs.push(e) });
  await notice.onFailure(group, full);
  await notice.onFailure(group, full);
  assert.equal(sent.length, 2, "the second failure in the window is quiet");
  t = 1001;
  await notice.onFailure(group, full);
  assert.equal(sent.length, 4);
  assert.deepEqual(await notice.onFailure(group, new Error("socket closed")), []);
  assert.equal(logs.filter((e) => e === "BOT_GROUP2_ACCOUNT_FULL").length, 3);
});

test("a failed DM is logged, not thrown", async () => {
  const logs = [];
  const notice = createGroupFullNotice({ selfHex: SELF, notify: async () => { throw new Error("no session"); }, log: (e) => logs.push(e) });
  await notice.onFailure(group, full);
  assert.equal(logs.filter((e) => e === "BOT_GROUP2_ACCOUNT_FULL_NOTICE_FAILED").length, 2);
});
