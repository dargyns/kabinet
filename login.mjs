import readline from "node:readline/promises";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

const apiId = Number(process.env.TG_API_ID || 0);
const apiHash = process.env.TG_API_HASH || "";

if (!apiId || !apiHash) {
  console.error("Сначала задайте TG_API_ID и TG_API_HASH (my.telegram.org).");
  process.exit(1);
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});
const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
  connectionRetries: 5,
});

try {
  await client.start({
    phoneNumber: async () => await rl.question("Телефон: "),
    password: async () => await rl.question("Пароль 2FA (если есть): "),
    phoneCode: async () => await rl.question("Код из Telegram: "),
    onError: (error) => console.error(error),
  });
  console.log("\nСкопируйте строку ниже в GitHub Secret TG_SESSION:\n");
  console.log(client.session.save());
} finally {
  rl.close();
  await client.disconnect();
}
