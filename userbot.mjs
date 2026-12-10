#!/usr/bin/env node
/**
 * Опциональный юзербот: ищет публичные группы по запросам, вступает (если AUTO_JOIN=1),
 * читает последние сообщения и добавляет лиды в data/leads.json.
 * Запускается в GitHub Actions, если задан секрет TG_SESSION. Иначе просто выходит.
 * Это неофициальная автоматизация: Telegram может ограничить аккаунт.
 */

import fs from "node:fs";
import path from "node:path";
import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const SESSION = process.env.TG_SESSION;
if (!SESSION) {
  console.log("TG_SESSION не задан — юзербот пропущен, работает только бот.");
  process.exit(0);
}

const API_ID = Number(process.env.TG_API_ID || 0);
const API_HASH = process.env.TG_API_HASH || "";
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

if (!API_ID || !API_HASH) {
  throw new Error("Нужны TG_API_ID и TG_API_HASH");
}

const ROOT = path.resolve(process.cwd());
const DATA = path.join(ROOT, "data");
const LEADS_FILE = path.join(DATA, "leads.json");
const CONFIG_FILE = path.join(DATA, "config.json");

const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
const leadsData = JSON.parse(fs.readFileSync(LEADS_FILE, "utf8"));

const TRIGGERS = config.triggers || [];
const EXCLUSIONS = config.exclusions || [];
const FRESHNESS = Number(config.freshnessHours) || 36;
const REPLY = config.reply || "";

const queries = (
  process.env.SEARCH_QUERIES || (config.searchQueries || []).join(",")
)
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);
const chats = (process.env.CHATS || "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

const AUTO_JOIN = process.env.AUTO_JOIN === "1";
const MAX_JOINS = Number(process.env.MAX_JOINS || 5);

function normalize(value) {
  return String(value || "")
    .replace(/[\u200b-\u200f\u202a-\u202e]/g, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function exclusionStem(word) {
  const value = normalize(word);
  if (value.startsWith("скид")) return "скид";
  if (value.startsWith("подпиш")) return "подпиш";
  return value;
}

function analyze(text) {
  const message = normalize(text);
  if (EXCLUSIONS.some((word) => message.includes(exclusionStem(word))))
    return null;
  if (TRIGGERS.some((phrase) => message.includes(normalize(phrase)))) {
    return { score: 94, reason: "спрашивает, что подарить" };
  }
  if (/тайн[\p{L}]* сант[\p{L}]*/u.test(message)) {
    return { score: 93, reason: "участвует в тайном санте и выбирает подарок" };
  }
  return null;
}

function link(chat, messageId) {
  if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
  if (String(chat.id).startsWith("-100")) {
    return `https://t.me/c/${String(chat.id).slice(4)}/${messageId}`;
  }
  return "";
}

async function sendCard(lead) {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const who = lead.authorUsername
    ? `@${lead.authorUsername}`
    : lead.authorName || "участник чата";
  const text = [
    "🔥 НОВЫЙ ЛИД",
    "",
    `Группа: ${lead.chatTitle || "Telegram"}`,
    `Пользователь: ${who}`,
    `Оценка: ${lead.score}/100`,
    `Причина: ${lead.reason}`,
    "",
    `«${lead.message}»`,
    "",
    "Готовый ответ:",
    REPLY,
  ].join("\n");
  const buttons = [];
  if (lead.authorUsername) {
    buttons.push([
      { text: "💬 Написать", url: `https://t.me/${lead.authorUsername}` },
    ]);
  }
  if (lead.messageUrl) {
    buttons.push([{ text: "🔗 Сообщение", url: lead.messageUrl }]);
  }
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true,
      ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    }),
  }).catch((error) => console.error("sendMessage:", error.message));
}

const client = new TelegramClient(
  new StringSession(SESSION),
  API_ID,
  API_HASH,
  {
    connectionRetries: 3,
  },
);

await client.connect();
if (!(await client.checkAuthorization())) {
  throw new Error(
    "Сессия TG_SESSION недействительна. Создайте новую через cabinet/login.mjs",
  );
}

const entities = new Map();
let joins = 0;

for (const username of chats) {
  try {
    const entity = await client.getEntity(username);
    entities.set(String(entity.id), entity);
  } catch (error) {
    console.error(`Чат ${username}:`, error.message);
  }
}

for (const query of queries) {
  try {
    const result = await client.invoke(
      new Api.contacts.Search({ q: query, limit: 20 }),
    );
    for (const chat of result.chats) {
      if (!chat.megagroup && !chat.gigagroup) continue;
      if (!chat.username) continue;
      if (chat.left || chat.joinRequest) {
        if (!AUTO_JOIN || joins >= MAX_JOINS) continue;
        try {
          await client.invoke(new Api.channels.JoinChannel({ channel: chat }));
          joins += 1;
          console.log(`Вступил: @${chat.username} (${chat.title})`);
        } catch (error) {
          console.error(`Не вступил @${chat.username}:`, error.message);
          continue;
        }
      }
      entities.set(String(chat.id), chat);
    }
  } catch (error) {
    console.error(`Поиск «${query}»:`, error.message);
  }
}

console.log(`Чатов к проверке: ${entities.size}. Вступлений: ${joins}.`);

const existing = new Set((leadsData.leads || []).map((lead) => lead.id));
let added = 0;

for (const entity of entities.values()) {
  let messages = [];
  try {
    messages = await client.getMessages(entity, { limit: 50 });
  } catch (error) {
    console.error(`Сообщения ${entity.title || entity.id}:`, error.message);
    continue;
  }

  for (const message of messages) {
    if (!message.message) continue;
    const timestamp = Number(message.date) * 1000;
    if (
      !Number.isFinite(timestamp) ||
      Date.now() - timestamp > FRESHNESS * 3600_000
    )
      continue;

    const matched = analyze(message.message);
    if (!matched) continue;

    const chat = await message.getChat();
    const sender = await message.getSender();
    if (!chat || !sender || sender.bot || sender.className === "Channel")
      continue;

    const id = `ub_${chat.id}_${message.id}`;
    if (existing.has(id)) continue;

    const lead = {
      id,
      score: matched.score,
      category: "Подарки",
      reason: matched.reason,
      message: message.message.slice(0, 1200),
      authorName: [sender.firstName, sender.lastName].filter(Boolean).join(" "),
      authorUsername: sender.username || "",
      chatTitle: chat.title || "",
      chatUsername: chat.username || "",
      messageUrl: link(chat, message.id),
      createdAt: new Date(timestamp).toISOString(),
      status: "new",
    };

    leadsData.leads.unshift(lead);
    existing.add(id);
    added += 1;
    await sendCard(lead);
  }
}

if (added > 0) {
  leadsData.updatedAt = new Date().toISOString();
  leadsData.leads = leadsData.leads.slice(0, 500);
  fs.writeFileSync(LEADS_FILE, JSON.stringify(leadsData, null, 2) + "\n");
}

console.log(`Новых лидов от юзербота: ${added}.`);
await client.disconnect();
