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
