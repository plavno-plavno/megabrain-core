import nodemailer from "nodemailer";
import { ChannelRejectedError, type ExternalChannel, type NotifyInput } from "./notify.js";

/** E-mail через SMTP клиента (адаптер этапа 1). Идентификатор уведомления — в Message-ID. */
export function emailChannel(opts: { host: string; port: number; secure?: boolean; from: string; auth?: { user: string; pass: string } }): ExternalChannel {
  const transport = nodemailer.createTransport({ host: opts.host, port: opts.port, secure: opts.secure ?? false, ...(opts.auth ? { auth: opts.auth } : {}) });
  return {
    name: "email",
    async send(to, n: NotifyInput) {
      try {
        await transport.sendMail({
          from: opts.from,
          to,
          subject: n.title,
          text: `${n.body}${n.link ? `\n\n${n.link}` : ""}`,
          messageId: `<${encodeURIComponent(n.notificationId)}@megabrain>`,
        });
      } catch (e) {
        const code = (e as { responseCode?: number }).responseCode;
        if (code && code >= 500 && code < 600) throw new ChannelRejectedError(`smtp rejected: ${code}`);
        throw e;
      }
    },
  };
}

/**
 * WhatsApp через WhatsApp Business Platform (Cloud API): сообщение по заранее утверждённому шаблону, потому что
 * уведомление инициирует платформа (спека «Канал WhatsApp»). Аккаунт один на установку, токен — из хранилища секретов.
 */
export function whatsappChannel(opts: {
  phoneNumberId: string;
  token: () => Promise<string>;
  template: { name: string; language: string };
  baseUrl?: string;
  fetch?: typeof fetch;
}): ExternalChannel {
  const base = opts.baseUrl ?? "https://graph.facebook.com/v23.0";
  return {
    name: "whatsapp",
    async send(to, n: NotifyInput) {
      const res = await (opts.fetch ?? fetch)(`${base}/${opts.phoneNumberId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${await opts.token()}`, "content-type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: to.replace(/^\+/, ""),
          type: "template",
          biz_opaque_callback_data: n.notificationId,
          template: {
            name: opts.template.name,
            language: { code: opts.template.language },
            components: [{ type: "body", parameters: [{ type: "text", text: n.title.slice(0, 60) }, { type: "text", text: n.body.slice(0, 300) }] }],
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new ChannelRejectedError(`whatsapp rejected: HTTP ${res.status}`);
      throw new Error(`whatsapp: HTTP ${res.status}`);
    },
  };
}

/** Письмо от имени подключённого ящика самому пользователю: Gmail API или Microsoft Graph (cortex `notification-channels`). */
export interface MailboxSender {
  send(box: { provider: "google" | "microsoft"; address: string; accessToken: string }, n: NotifyInput): Promise<void>;
}

/** RFC 2047 для заголовка с кириллицей. */
const mimeWord = (s: string) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

export function mailboxSender(opts: { gmailBaseUrl?: string; graphBaseUrl?: string; fetch?: typeof fetch } = {}): MailboxSender {
  const f = opts.fetch ?? fetch;
  const gmail = opts.gmailBaseUrl ?? "https://gmail.googleapis.com";
  const graph = opts.graphBaseUrl ?? "https://graph.microsoft.com";
  const fail = (res: Response, who: string) => {
    // 401/403 — доступ отозван или нет разрешения: повтор не поможет, письмо уходит по резервному каналу.
    if (res.status === 401 || res.status === 403 || res.status === 400) throw new ChannelRejectedError(`${who} rejected: HTTP ${res.status}`);
    throw new Error(`${who}: HTTP ${res.status}`);
  };
  return {
    async send(box, n) {
      const text = `${n.body}${n.link ? `\n\n${n.link}` : ""}`;
      if (box.provider === "google") {
        const raw = [
          `From: megabrain <${box.address}>`,
          `To: ${box.address}`,
          `Subject: ${mimeWord(n.title)}`,
          `Message-ID: <${encodeURIComponent(n.notificationId)}@megabrain>`,
          "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=UTF-8",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from(text, "utf8").toString("base64"),
        ].join("\r\n");
        const res = await f(`${gmail}/gmail/v1/users/me/messages/send`, {
          method: "POST",
          headers: { authorization: `Bearer ${box.accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ raw: Buffer.from(raw, "utf8").toString("base64url") }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) fail(res, "gmail");
        return;
      }
      const res = await f(`${graph}/v1.0/me/sendMail`, {
        method: "POST",
        headers: { authorization: `Bearer ${box.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            subject: n.title,
            body: { contentType: "Text", content: text },
            toRecipients: [{ emailAddress: { address: box.address } }],
            internetMessageHeaders: [{ name: "X-Megabrain-Notification", value: n.notificationId }],
          },
          saveToSentItems: false,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) fail(res, "graph");
    },
  };
}

/** Отправка кода подтверждения номера шаблоном WhatsApp категории «аутентификация» (код в тексте и в кнопке «Скопировать»). */
export interface PhoneCodeSender {
  send(phone: string, code: string, verificationId: string): Promise<void>;
}

export function whatsappCodeSender(opts: {
  phoneNumberId: string;
  token: () => Promise<string>;
  template: { name: string; language: string };
  baseUrl?: string;
  fetch?: typeof fetch;
}): PhoneCodeSender {
  const base = opts.baseUrl ?? "https://graph.facebook.com/v23.0";
  return {
    async send(phone, code, verificationId) {
      const res = await (opts.fetch ?? fetch)(`${base}/${opts.phoneNumberId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${await opts.token()}`, "content-type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: phone.replace(/^\+/, ""),
          type: "template",
          biz_opaque_callback_data: `verification:${verificationId}`,
          template: {
            name: opts.template.name,
            language: { code: opts.template.language },
            components: [
              { type: "body", parameters: [{ type: "text", text: code }] },
              { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
            ],
          },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new ChannelRejectedError(`whatsapp rejected: HTTP ${res.status}`);
      throw new Error(`whatsapp: HTTP ${res.status}`);
    },
  };
}
