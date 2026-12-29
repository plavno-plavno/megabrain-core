import { ApplicationFailure } from "@temporalio/activity";
import type { Redis } from "ioredis";
import type { CortexClient } from "@megabrain/auth";
import type { MailboxSender, PhoneCodeSender } from "./channels.js";
import type { PresenceRegistry, RedisStreamPort } from "@megabrain/stream";

/** Owner notification (`notifications` spec). */
export interface NotifyInput {
  readonly tenant: string;
  readonly userId: string;
  /** Notification ID: delivery retries with this ID do not send duplicate messages. */
  readonly notificationId: string;
  readonly inAppOnly?: boolean;
  readonly privateBody?: boolean;
  readonly title: string;
  readonly body: string;
  /** Channel specified when creating the watch or task. */
  readonly channel?: "email" | "whatsapp";
  readonly link?: string;
  /** Test notification from the wizard: sent to the external channel even when the client is open. */
  readonly forceExternal?: boolean;
}

/** External delivery channel. */
export interface ExternalChannel {
  readonly name: "email" | "whatsapp";
  send(to: string, n: NotifyInput): Promise<void>;
}

/** Channel permanently rejected the message (invalid number, etc.) — retrying is pointless. */
export class ChannelRejectedError extends Error {}

export interface NotifyDeps {
  readonly stream: RedisStreamPort;
  readonly presence: PresenceRegistry;
  readonly cortex: CortexClient;
  readonly redis: Redis;
  readonly email: ExternalChannel;
  /** WhatsApp is available only if configured in the installation (spec "WhatsApp Channel"). */
  readonly whatsapp?: ExternalChannel;
  /** Emails via a connected Gmail or Outlook mailbox; without it, SMTP only. */
  readonly mailbox?: MailboxSender;
  /** WhatsApp phone verification code; without it, the code is not sent. */
  readonly phoneCode?: PhoneCodeSender;
  /** Maximum number of text characters allowed in an external channel (without full document contents). */
  readonly maxExternalChars?: number;
}

/** Channels available in the installation: used to reject creating a watch with an unsupported channel. */
export function availableChannels(deps: Pick<NotifyDeps, "whatsapp">): ("email" | "whatsapp")[] {
  return deps.whatsapp ? ["email", "whatsapp"] : ["email"];
}

/**
 * Activities for the `notify` queue (design, decision 12): to connected clients via a `notification` message in the dialog
 * stream; if no clients are connected, via an external channel: specified -> user setting -> email; without email or WhatsApp, client-only. Contacts come from
 * cortex, not from model arguments. Retrying the same notification does not duplicate the message.
 */
export function createNotifyActivities(deps: NotifyDeps) {
  const notifyOwner = createNotifyOwner(deps);
  return {
    notifyOwner,
    /** Phone verification code (cortex event `user.phone_verification_requested`). */
    async sendPhoneCode(tenant: string, userId: string, verificationId: string): Promise<{ sent: boolean }> {
      void tenant;
      if (!deps.phoneCode) return { sent: false };
      const v = await deps.cortex.getPhoneVerification(userId, verificationId);
      const sent = await once(deps, `mb:phone-code:${verificationId}`, () => (deps.phoneCode as PhoneCodeSender).send(v.phone, v.code, verificationId));
      return { sent };
    },
    /** Test notification from the setup wizard (cortex event `user.test_notification_requested`). */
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

// Marked after successful delivery: a failure beforehand triggers a retry rather than data loss.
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
      if (n.inAppOnly) return { delivered: "client" };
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
      // Neither email nor WhatsApp is available — the notification stays in the client: it is already in the dialog stream and will arrive on connect.
      if (channel === "email" && !emailTo) return { delivered: "client", fallback: "no_external_contact" };
      // Send only the title, status, and brief confirmation to an external channel (spec "No document contents or secrets").
      const safe: NotifyInput = n.privateBody
        ? { ...n, title: "Результат поручения", body: "Откройте результат поручения в приложении." }
        : { ...n, body: n.body.length > max ? `${n.body.slice(0, max - 1)}…` : n.body };
      let via: "google" | "microsoft" | undefined;
      /** Email: via a connected mailbox, or if unavailable, via SMTP to the profile address. */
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
          // WhatsApp cannot deliver to this number — fall back to email once and record the failure.
          const d = await send("email");
          return { ...result(d), fallback: "whatsapp_rejected" };
        }
        if (e instanceof ChannelRejectedError) throw ApplicationFailure.create({ type: "NotificationRejected", message: e.message, nonRetryable: true });
        throw e; // transient failure — retry according to the notify queue policy
      }
  };
}
