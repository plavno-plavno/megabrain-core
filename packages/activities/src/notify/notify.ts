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
  const max = deps.maxExternalChars ?? 500;
  const once = async (key: string, fn: () => Promise<void>): Promise<boolean> => {
    // Отметка ставится после успешной отправки: сбой до неё приводит к повтору, а не к потере.
    if ((await deps.redis.exists(key)) === 1) return false;
    await fn();
    await deps.redis.set(key, "1", "EX", 30 * 86_400);
    return true;
  };

  return {
    async notifyOwner(n: NotifyInput): Promise<{ delivered: "client" | "email" | "whatsapp" | "duplicate"; fallback?: string }> {
      const harness = `harness/${n.tenant}/${n.userId}`;
      await once(`mb:notify:${n.notificationId}:client`, async () => {
        await deps.stream.publish(harness, {
          type: "notification",
          notificationId: n.notificationId,
          title: n.title.slice(0, 500),
          body: n.body.length > 4000 ? `${n.body.slice(0, 3999)}…` : n.body,
          ...(n.link ? { link: n.link } : {}),
        });
      });
      const connected = (await deps.presence.list(n.tenant, n.userId)).length > 0;
      if (connected) return { delivered: "client" };

      const contacts = await deps.cortex.getContacts(n.userId);
      let channel: "email" | "whatsapp" = n.channel ?? contacts.preferredChannel ?? "email";
      let fallback: string | undefined;
      if (channel === "whatsapp" && (!deps.whatsapp || !contacts.phone)) {
        fallback = !deps.whatsapp ? "whatsapp_not_configured" : "no_phone";
        channel = "email";
      }
      // Нет ни e-mail, ни WhatsApp — уведомление остаётся в клиенте: оно уже в потоке диалога и придёт при подключении.
      if (channel === "email" && !contacts.email) return { delivered: "client", fallback: "no_external_contact" };
      // Во внешний канал — только название, статус и краткое подтверждение (спека «Без содержимого документов и секретов»).
      const safe: NotifyInput = { ...n, body: n.body.length > max ? `${n.body.slice(0, max - 1)}…` : n.body };
      const send = async (ch: "email" | "whatsapp") => {
        const adapter = ch === "whatsapp" ? (deps.whatsapp as ExternalChannel) : deps.email;
        const to = ch === "whatsapp" ? (contacts.phone as string) : (contacts.email as string);
        const sent = await once(`mb:notify:${n.notificationId}:${ch}`, () => adapter.send(to, safe));
        return sent ? ch : ("duplicate" as const);
      };
      try {
        return { delivered: await send(channel), ...(fallback ? { fallback } : {}) };
      } catch (e) {
        if (e instanceof ChannelRejectedError && channel === "whatsapp") {
          if (!contacts.email) return { delivered: "client", fallback: "whatsapp_rejected_no_email" };
          // WhatsApp не доставит на этот номер — один раз уходим на e-mail, отказ фиксируется.
          return { delivered: await send("email"), fallback: "whatsapp_rejected" };
        }
        if (e instanceof ChannelRejectedError) throw ApplicationFailure.create({ type: "NotificationRejected", message: e.message, nonRetryable: true });
        throw e; // временный сбой — повтор по политике очереди notify
      }
    },
  };
}
