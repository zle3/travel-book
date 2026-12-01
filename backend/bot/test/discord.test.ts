import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DiscordChat, attachGateway, diagnosePlanner, toIncoming } from "../src/discord.ts";

function fakeMessage(over: Record<string, unknown> = {}) {
  const reacted: string[] = [];
  const m: any = {
    id: "5", channelId: "100", content: "hello", system: false, createdTimestamp: 1, author: { id: "42", bot: false },
    embeds: [{ title: "T", description: "D", url: "https://e.com", provider: { name: "e" }, fields: [{ name: "a", value: "b" }], image: { url: "https://i/1.png" }, thumbnail: null }],
    attachments: new Map([["1", { url: "https://cdn/a.png", contentType: "image/png" }], ["2", { url: "https://cdn/b.pdf", contentType: "application/pdf" }]]),
    thread: null, react: async (e: string) => { reacted.push(e); },
    ...over,
  };
  return { m, reacted };
}

test("toIncoming: text, embeds, image attachments only", () => {
  const { m } = fakeMessage();
  const i = toIncoming(m);
  assert.deepEqual(i.images, ["https://cdn/a.png", "https://i/1.png"]);
  assert.equal(i.embeds[0]!.provider, "e");
  assert.equal(i.authorBot, false);
  assert.equal(i.parentChannelId, null);
});

test("toIncoming: a message inside a thread carries the thread's parent channel", () => {
  const thread = fakeMessage({ channelId: "555", channel: { isThread: () => true, parentId: "100" } }).m;
  assert.equal(toIncoming(thread).parentChannelId, "100");
  const plain = fakeMessage({ channel: { isThread: () => false, parentId: null } }).m;
  assert.equal(toIncoming(plain).parentChannelId, null);
});

test("the adapter's only output is reactions: no thread, reply, send or edit methods exist", () => {
  const chat = new DiscordChat({ user: { id: "bot" }, channels: { fetch: async () => null } } as any) as unknown as Record<string, unknown>;
  for (const gone of ["startThread", "send", "edit"]) assert.equal(chat[gone], undefined, gone);
  for (const kept of ["react", "unreact"]) assert.equal(typeof chat[kept], "function", kept);
});

test("reacting goes through the message's react, nothing else", async () => {
  const { m, reacted } = fakeMessage();
  const channel = { isTextBased: () => true, messages: { fetch: async () => m } };
  const chat = new DiscordChat({ user: { id: "bot" }, channels: { fetch: async () => channel } } as any);
  await chat.react("100", "5", "❓");
  assert.deepEqual(reacted, ["❓"]);
});

test("tappedEmojis ignores the bot's own reactions", async () => {
  const mk = (users: any[], name: string) => ({ emoji: { name }, users: { fetch: async () => ({ some: (f: any) => users.some(f) }) } });
  const msg: any = { reactions: { cache: new Map([["a", mk([{ id: "bot", bot: true }], "✅")], ["b", mk([{ id: "42", bot: false }], "🔒")]]) } };
  const chat = new DiscordChat({ channels: { fetch: async () => ({ isTextBased: () => true, messages: { fetch: async () => msg } }) } } as any);
  assert.deepEqual(await chat.tappedEmojis("100", "5", null), ["🔒"]);
  assert.deepEqual(await chat.tappedEmojis("100", "5", "7"), []);
});

function fakeClient(channel: unknown, fetchError?: Error) {
  return {
    user: { id: "bot" },
    channels: { fetch: async () => { if (fetchError) throw fetchError; return channel; } },
  } as any;
}
const textChannel = (perms: Record<string, boolean> | null) => ({
  isTextBased: () => true, type: 0, name: "planner",
  permissionsFor: () => (perms === null ? null : { has: (f: bigint) => perms[String(f)] === true }),
});
const flagsOf = (names: Record<string, bigint>, yes: string[]) => Object.fromEntries(Object.entries(names).map(([k, v]) => [String(v), yes.includes(k)]));
const { PermissionFlagsBits } = await import("discord.js");
const yes = flagsOf({ ViewChannel: PermissionFlagsBits.ViewChannel, ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory, AddReactions: PermissionFlagsBits.AddReactions }, ["ViewChannel", "ReadMessageHistory"]);

test("startup diagnostics: channel ok with name, type and permission names; owner id only as a digit count", async () => {
  const logs: string[] = [];
  await diagnosePlanner(fakeClient(textChannel(yes)), "100", "42", (m) => logs.push(m));
  assert.deepEqual(logs, [
    "owner id set (2 digits)",
    "planner channel ok: #planner (type GuildText)",
    "planner channel permissions: ViewChannel yes, ReadMessageHistory yes, AddReactions no",
  ]);
  assert.ok(logs.every((l) => !l.includes("42") && !l.includes("100")), "no ids in the diagnostics");
});

test("startup diagnostics: a channel the bot cannot fetch is logged as NOT visible with the error message", async () => {
  const logs: string[] = [];
  await diagnosePlanner(fakeClient(null, new Error("Missing Access")), "100", "42", (m) => logs.push(m));
  assert.equal(logs.at(-1), "planner channel NOT visible: Missing Access");
});

test("startup diagnostics: a non-numeric owner id is flagged, and an unknown permission state is said", async () => {
  const logs: string[] = [];
  await diagnosePlanner(fakeClient(textChannel(null)), "100", "abc", (m) => logs.push(m));
  assert.equal(logs[0], "owner id set but not all digits: check DISCORD_OWNER_ID");
  assert.match(logs[2]!, /^planner channel permissions: unknown/);
});

test("gateway wiring: posts and taps reach the planner; the bot's own taps are flagged as bot", async () => {
  const client: any = new EventEmitter(); client.user = { id: "bot" };
  const seen: any[] = [];
  const planner: any = { onMessage: async (m: any) => { seen.push(["msg", m.id]); }, onReaction: async (...a: any[]) => { seen.push(["react", ...a]); } };
  attachGateway(client, new DiscordChat(client), planner, () => {});
  const { m } = fakeMessage();
  client.emit("messageCreate", m);
  client.emit("messageReactionAdd", { emoji: { name: "🔒" }, message: { id: "5" } }, { id: "42" });
  client.emit("messageReactionRemove", { emoji: { name: "🔒" }, message: { id: "5" } }, { id: "42" });
  client.emit("messageReactionAdd", { emoji: { name: "✅" }, message: { id: "5" } }, { id: "bot" });
  client.emit("messageReactionAdd", { emoji: { name: null }, message: { id: "5" } }, { id: "42" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, [["msg", "5"], ["react", "5", "🔒", "42", false, true], ["react", "5", "🔒", "42", false, false], ["react", "5", "✅", "bot", true, true]]);
});
