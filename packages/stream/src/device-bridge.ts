import type { Redis } from "ioredis";
import type { DeviceCall } from "@megabrain/contracts";

/**
 * Local tools bridge (design decision 6; `device-tools-bridge` spec).
 * A `device` queue activity records the call (`callId` → workflow and activity IDs) and publishes `device.call`
 * to the device channel; the gateway holding the device's open connection forwards it to the client. Any gateway
 * instance can receive the result: it pops the record atomically and completes the activity — a duplicate result
 * no longer finds the record.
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

  /** Registers a call and delivers it to gateways. Record TTL matches the call deadline. */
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

  /** Unanswered device calls, used to resend to the target device after reconnection. */
  async pendingFor(deviceId: string): Promise<DeviceCall[]> {
    await this.redis.zremrangebyscore(this.pendingKey(deviceId), "-inf", Date.now());
    const ids = await this.redis.zrange(this.pendingKey(deviceId), 0, -1);
    if (ids.length === 0) return [];
    const raws = await this.redis.mget(ids.map((id) => this.callKey(id)));
    return raws.flatMap((r) => (r ? [(JSON.parse(r) as PendingDeviceCall).call] : []));
  }

  /**
   * Claims a call to complete with a result — exactly once (`GETDEL`). Returns `undefined`
   * if the result is duplicate, late, or from a non-target device (leaving the record untouched).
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
