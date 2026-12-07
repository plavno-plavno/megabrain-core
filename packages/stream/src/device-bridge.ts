import type { Redis } from "ioredis";
import type { DeviceCall } from "@megabrain/contracts";

/**
 * Мост локальных инструментов (design, решение 6; спека `device-tools-bridge`).
 * Activity очереди `device` записывает вызов (`callId` → ID workflow и activity) и публикует `device.call`
 * в канал устройства; шлюз, у которого открыто соединение устройства, отправляет его клиенту. Результат
 * принимает любой экземпляр шлюза: забирает запись атомарно и завершает activity — повторный результат записи
 * уже не находит.
 */
export interface PendingDeviceCall {
  readonly callId: string;
  readonly workflowId: string;
  readonly activityId: string;
  readonly tenant: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly call: DeviceCall;
}

export class DeviceBridge {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = "mb:device:",
  ) {}

  channel(deviceId: string): string {
    return `${this.prefix}calls:${deviceId}`;
  }

  private callKey(callId: string): string {
    return `${this.prefix}call:${callId}`;
  }

  private pendingKey(deviceId: string): string {
    return `${this.prefix}pending:${deviceId}`;
  }

  /** Регистрирует вызов и доставляет его шлюзам. Срок записи — до дедлайна вызова. */
  async dispatch(p: PendingDeviceCall): Promise<void> {
    const ttlMs = Math.max(1_000, Date.parse(p.call.deadline) - Date.now());
    await this.redis
      .multi()
      .set(this.callKey(p.callId), JSON.stringify(p), "PX", ttlMs)
      .zadd(this.pendingKey(p.deviceId), Date.parse(p.call.deadline), p.callId)
      .pexpire(this.pendingKey(p.deviceId), ttlMs)
      .publish(this.channel(p.deviceId), JSON.stringify(p.call))
      .exec();
  }

  /** Неотвеченные вызовы устройства — для повторной отправки адресату после переподключения. */
  async pendingFor(deviceId: string): Promise<DeviceCall[]> {
    await this.redis.zremrangebyscore(this.pendingKey(deviceId), "-inf", Date.now());
    const ids = await this.redis.zrange(this.pendingKey(deviceId), 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(ids.map((id) => this.callKey(id)));
    return raws.flatMap((r) => (r ? [(JSON.parse(r) as PendingDeviceCall).call] : []));
  }

  /**
   * Забирает вызов для завершения результатом — ровно один раз (`GETDEL`). Возвращает `undefined`,
   * если результат повторный, поздний или пришёл не от адресата (запись тогда не трогается).
   */
  async take(callId: string, from: { tenant: string; userId: string; deviceId: string }): Promise<PendingDeviceCall | undefined> {
    const raw = await this.redis.get(this.callKey(callId));
    if (!raw) return undefined;
    const p = JSON.parse(raw) as PendingDeviceCall;
    if (p.tenant !== from.tenant || p.userId !== from.userId || p.deviceId !== from.deviceId) return undefined;
    const taken = await this.redis.getdel(this.callKey(callId));
    if (!taken) return undefined;
    await this.redis.zrem(this.pendingKey(p.deviceId), callId);
    return p;
  }
}
