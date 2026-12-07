import { ApplicationFailure } from "@temporalio/activity";
import type { Redis } from "ioredis";
import type { CortexClient } from "@megabrain/auth";
import type { PresenceRegistry, RedisStreamPort } from "@megabrain/stream";

/** Уведомление владельцу (спека `notifications`). */
export interface NotifyInput {
  readonly tenant: string;
  readonly userId: string;
  /** Идентификатор уведомления: повтор доставки с ним не даёт второго сообщения. */
  readonly notificationId: string;
  readonly title: string;
  readonly body: string;
  /** Канал, указанный при создании наблюдения или задачи. */
  readonly channel?: "email" | "whatsapp";
  readonly link?: string;
  /** Пробное уведомление из мастера: во внешний канал даже при открытом клиенте. */
  readonly forceExternal?: boolean;
}

/** Внешний канал доставки. */
export interface ExternalChannel {
  readonly name: "email" | "whatsapp";
  send(to: string, n: NotifyInput): Promise<void>;
}

/** Канал отклонил сообщение окончательно (неверный номер и т. п.) — смысла повторять нет. */
export class ChannelRejectedError extends Error {}

export interface NotifyDeps {
  readonly stream: RedisStreamPort;
  readonly presence: PresenceRegistry;
  readonly cortex: CortexClient;
  readonly redis: Redis;
  readonly email: ExternalChannel;
  /** WhatsApp есть, только если он настроен в установке (спека «Канал WhatsApp»). */
  readonly whatsapp?: ExternalChannel;
  /** Письма через подключённый ящик Gmail или Outlook; без него — только SMTP. */
  readonly mailbox?: import("./channels.js").MailboxSender;
  /** Код подтверждения номера в WhatsApp; без него код не отправляется. */
  readonly phoneCode?: import("./channels.js").PhoneCodeSender;
  /** Сколько символов текста допускается во внешнем канале (без полного содержимого документов). */
  readonly maxExternalChars?: number;
}

/** Каналы, доступные в установке: для отказа при создании наблюдения с неподдерживаемым каналом. */
export function availableChannels(deps: Pick<NotifyDeps, "whatsapp">): ("email" | "whatsapp")[] {
  return deps.whatsapp ? ["email", "whatsapp"] : ["email"];
}

/**
 * Activity очереди `notify` (design, решение 12): в подключённые клиенты — сообщением `notification` в потоке
 * диалога; если клиентов нет — по внешнему каналу: указанный → настройка пользователя → e-mail; без e-mail и WhatsApp — только в клиенте. Контакты — из
 * cortex, не из аргументов модели. Повтор того же уведомления сообщение не дублирует.
 */
export function createNotifyActivities(deps: NotifyDeps) {
  const notifyOwner = createNotifyOwner(deps);
  return {
    notifyOwner,
    /** Код подтверждения номера (событие cortex `user.phone_verification_requested`). */
    async sendPhoneCode(tenant: string, userId: string, verificationId: string): Promise<{ sent: boolean }> {
      void tenant;
      if (!deps.phoneCode) return { sent: false };
      const v = await deps.cortex.getPhoneVerification(userId, verificationId);
      const sent = await once(deps, `mb:phone-code:${verificationId}`, () => (deps.phoneCode as import("./channels.js").PhoneCodeSender).send(v.phone, v.code, verificationId));
      return { sent };
    },
    /** Пробное уведомление из мастера настройки (событие cortex `user.test_notification_requested`). */
    sendTest(tenant: string, userId: string, eventId: string) {
      return notifyOwner({
        tenant,
        userId,
        notificationId: `test:${eventId}`,
        title: "Пробное уведомление megabrain",
        body: "Всё настроено: так будут приходить сообщения о готовых задачах и сработавших наблюдениях.",
        forceExternal: true,
      });
    },
  };
}

// Отметка ставится после успешной отправки: сбой до неё приводит к повтору, а не к потере.
async function once(deps: Pick<NotifyDeps, "redis">, key: string, fn: () => Promise<void>): Promise<boolean> {
  if ((await deps.redis.exists(key)) === 1) return false;
  await fn();
  await deps.redis.set(key, "1", "EX", 30 * 86_400);
  return true;
}

function createNotifyOwner(deps: NotifyDeps) {
  const max = deps.maxExternalChars ?? 500;
  return async function notifyOwner(n: NotifyInput): Promise<{ delivered: "client" | "email" | "whatsapp" | "duplicate"; via?: "google" | "microsoft"; fallback?: string }> {
      const harness = `harness/${n.tenant}/${n.userId}`;
      await once(deps, `mb:notify:${n.notificationId}:client`, async () => {
        await deps.stream.publish(harness, {
          type: "notification",
          notificationId: n.notificationId,
          title: n.title.slice(0, 500),
          body: n.body.length > 4000 ? `${n.body.slice(0, 3999)}…` : n.body,
          ...(n.link ? { link: n.link } : {}),
        });
      });
      const connected = (await deps.presence.list(n.tenant, n.userId)).length > 0;
      if (connected && !n.forceExternal) return { delivered: "client" };

      const contacts = await deps.cortex.getContacts(n.userId);
      let channel: "email" | "whatsapp" = n.channel ?? contacts.preferredChannel ?? "email";
      let fallback: string | undefined;
      if (channel === "whatsapp" && (!deps.whatsapp || !contacts.phone)) {
        fallback = !deps.whatsapp ? "whatsapp_not_configured" : "no_phone";
        channel = "email";
      }
      const box = deps.mailbox ? (contacts.mailbox ?? null) : null;
      const emailTo = contacts.email ?? (box?.state === "connected" ? box.address : null);
      // Нет ни e-mail, ни WhatsApp — уведомление остаётся в клиенте: оно уже в потоке диалога и придёт при подключении.
      if (channel === "email" && !emailTo) return { delivered: "client", fallback: "no_external_contact" };
      // Во внешний канал — только название, статус и краткое подтверждение (спека «Без содержимого документов и секретов»).
      const safe: NotifyInput = { ...n, body: n.body.length > max ? `${n.body.slice(0, max - 1)}…` : n.body };
      let via: "google" | "microsoft" | undefined;
      /** Письмо: через подключённый ящик, а если он недоступен — по SMTP на адрес из профиля. */
      const sendEmail = async () => {
        if (box) {
          const tok = box.state === "connected" ? await deps.cortex.getMailboxToken(n.userId) : ({ state: "reauth_required" } as const);
          if (tok.state === "connected") {
            try {
              await deps.mailbox?.send(tok, safe);
              via = tok.provider;
              return;
            } catch (e) {
              if (!(e instanceof ChannelRejectedError) || !contacts.email) throw e;
              fallback = "mailbox_rejected";
            }
          } else fallback = "mailbox_reauth_required";
          if (!contacts.email) throw new ChannelRejectedError("mailbox unavailable and no profile e-mail");
        }
        await deps.email.send(contacts.email as string, safe);
      };
      const send = async (ch: "email" | "whatsapp") => {
        const sent = await once(deps, `mb:notify:${n.notificationId}:${ch}`, () =>
          ch === "whatsapp" ? (deps.whatsapp as ExternalChannel).send(contacts.phone as string, safe) : sendEmail(),
        );
        return sent ? ch : ("duplicate" as const);
      };
      const result = (delivered: Awaited<ReturnType<typeof send>>) => ({ delivered, ...(via ? { via } : {}), ...(fallback ? { fallback } : {}) });
      try {
        return result(await send(channel));
      } catch (e) {
        if (e instanceof ChannelRejectedError && channel === "whatsapp") {
          if (!emailTo) return { delivered: "client", fallback: "whatsapp_rejected_no_email" };
          // WhatsApp не доставит на этот номер — один раз уходим на e-mail, отказ фиксируется.
          const d = await send("email");
          return { ...result(d), fallback: "whatsapp_rejected" };
        }
        if (e instanceof ChannelRejectedError) throw ApplicationFailure.create({ type: "NotificationRejected", message: e.message, nonRetryable: true });
        throw e; // временный сбой — повтор по политике очереди notify
      }
  };
}
