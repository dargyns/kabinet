#!/usr/bin/env node
/**
 * Сборщик лидов для GitHub Actions.
 * Забирает новые сообщения бота (getUpdates), фильтрует и обновляет data/leads.json.
 * Никаких зависимостей: Node 18+.
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const DATA = path.join(ROOT, "data");
const LEADS_FILE = path.join(DATA, "leads.json");
const STATE_FILE = path.join(DATA, "state.json");
const CONFIG_FILE = path.join(DATA, "config.json");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

if (!TOKEN) throw new Error("Нет TELEGRAM_BOT_TOKEN в секретах GitHub");
if (!CHAT_ID) throw new Error("Нет TELEGRAM_CHAT_ID в секретах GitHub");

const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
const leadsData = JSON.parse(fs.readFileSync(LEADS_FILE, "utf8"));
const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));

const TRIGGERS = config.triggers || [];
const EXCLUSIONS = config.exclusions || [];
const FRESHNESS = Number(config.freshnessHours) || 36;
const REPLY = config.reply || "";

function normalize(value) {
  return String(value || "")
    .replace(/[\u200b-\u200f\u202a-\u202e]/g, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchTrigger(text) {
  const message = normalize(text);
  if (TRIGGERS.some((phrase) => message.includes(normalize(phrase)))) {
    return { score: 94, reason: "спрашивает, что подарить" };
  }
  if (/тайн[\p{L}]* сант[\p{L}]*/u.test(message)) {
    return { score: 93, reason: "участвует в тайном санте и выбирает подарок" };
  }
  return null;
}

function exclusionStem(word) {
  const value = normalize(word);
  if (value.startsWith("скид")) return "скид";
  if (value.startsWith("подпиш")) return "подпиш";
  return value;
}

function hasExclusion(text) {
  const message = normalize(text);
  return EXCLUSIONS.some((word) => message.includes(exclusionStem(word)));
}

function isFresh(timestamp) {
  if (!timestamp) return false;
  return Date.now() - timestamp * 1000 <= FRESHNESS * 3600_000;
}

function messageLink(chat, messageId) {
  if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
  if (String(chat.id).startsWith("-100")) {
    return `https://t.me/c/${String(chat.id).slice(4)}/${messageId}`;
  }
  return "";
}

async function api(method, payload = {}) {
  const response = await fetch(
    `https://api.telegram.org/bot${TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const body = await response.json();
  if (!body.ok) {
    throw new Error(`${method}: ${body.description || response.status}`);
  }
  return body.result;
}

async function sendCard(lead) {
  const who = lead.authorUsername
    ? `@${lead.authorUsername}`
    : lead.authorName || "участник чата";
  const lines = [
    "🔥 НОВЫЙ ЛИД",
    "",
    `Группа: ${lead.chatTitle || "Telegram"}`,
    `Пользователь: ${who}`,
    `Категория: ${lead.category}`,
    `Оценка: ${lead.score}/100`,
    `Причина: ${lead.reason}`,
    "",
    `«${lead.message}»`,
    "",
    "Готовый ответ:",
    REPLY,
  ];
  const buttons = [];
  if (lead.authorUsername) {
    buttons.push([
      { text: "💬 Написать", url: `https://t.me/${lead.authorUsername}` },
    ]);
  }
  if (lead.messageUrl) {
    buttons.push([{ text: "🔗 Сообщение", url: lead.messageUrl }]);
  }
  await api("sendMessage", {
    chat_id: CHAT_ID,
    text: lines.join("\n"),
    disable_web_page_preview: true,
    ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

function save() {
  leadsData.updatedAt = new Date().toISOString();
  leadsData.leads = leadsData.leads.slice(0, 500);
  state.seen = (state.seen || []).slice(-2000);
  fs.writeFileSync(LEADS_FILE, JSON.stringify(leadsData, null, 2) + "\n");
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

async function main() {
  // Для getUpdates вебхук должен быть снят. Это отключает доставку в Chatium.
  await api("deleteWebhook", { drop_pending_updates: false });

  const updates = await api("getUpdates", {
    offset: Number(state.offset) || 0,
    timeout: 0,
    allowed_updates: ["message"],
  });

  const seen = new Set(state.seen || []);
  let added = 0;

  for (const update of updates) {
    state.offset = Math.max(Number(state.offset) || 0, update.update_id + 1);
    const message = update.message;
    if (!message || !message.chat) continue;
    if (!["group", "supergroup"].includes(message.chat.type)) continue;
    if (!message.from || message.from.is_bot) continue;
    if (message.forward_origin || message.sender_chat) continue;

    const text = message.text || message.caption || "";
    if (!text || text.length < 12) continue;
    if (!isFresh(message.date)) continue;
    if (hasExclusion(text)) continue;

    const matched = matchTrigger(text);
    if (!matched) continue;

    const id = `${message.chat.id}_${message.message_id}`;
    if (seen.has(id)) continue;
    if ((leadsData.leads || []).some((lead) => lead.id === id)) continue;

    const lead = {
      id,
      score: matched.score,
      category: "Подарки",
      reason: matched.reason,
      message: text.slice(0, 1200),
      authorName: [message.from.first_name, message.from.last_name]
        .filter(Boolean)
        .join(" "),
      authorUsername: message.from.username || "",
      chatTitle: message.chat.title || "",
      chatUsername: message.chat.username || "",
      messageUrl: messageLink(message.chat, message.message_id),
      createdAt: new Date(message.date * 1000).toISOString(),
      status: "new",
    };

    leadsData.leads.unshift(lead);
    seen.add(id);
    added += 1;

    try {
      await sendCard(lead);
    } catch (error) {
      console.error("Не удалось отправить карточку:", error.message);
    }
  }

  state.seen = [...seen].slice(-2000);
  if (added > 0 || updates.length > 0) save();

  console.log(
    `Обновлений: ${updates.length}. Новых лидов: ${added}. Всего: ${leadsData.leads.length}.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
