import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

export const CACHE_CHANNEL = 'cache:invalidate';

@Injectable()
export class CacheService implements OnModuleInit, OnModuleDestroy {
  private readonly l1 = new Map<string, string>();
  private readonly commandClient: Redis;
  // Exposed so BackplaneService can call .subscribe() on it.
  // A connection in subscribe mode cannot run GET/SET/PUBLISH — two clients are mandatory.
  readonly subscriberClient: Redis;

  constructor(private readonly config: ConfigService) {
    const host = this.config.get<string>('REDIS_HOST', 'localhost');
    const port = this.config.get<number>('REDIS_PORT', 6379);
    this.commandClient = new Redis({ host, port });
    this.subscriberClient = new Redis({ host, port });
  }

  onModuleInit() {
    this.commandClient.on('error', (err) =>
      console.error('[Cache] command client error:', err),
    );
    this.subscriberClient.on('error', (err) =>
      console.error('[Cache] subscriber client error:', err),
    );
  }

  async onModuleDestroy() {
    await this.commandClient.quit();
    await this.subscriberClient.quit();
  }

  // ── L1 (in-process Map) ──────────────────────────────────────────────────

  l1Get(key: string): string | undefined {
    return this.l1.get(key);
  }

  l1Set(key: string, value: string): void {
    this.l1.set(key, value);
  }

  l1Delete(key: string): void {
    this.l1.delete(key);
    console.log(`[L1] evicted key=${key} pid=${process.pid}`);
  }

  // ── L2 (Redis — shared source of truth) ──────────────────────────────────

  async l2Get(key: string): Promise<string | null> {
    return this.commandClient.get(key);
  }

  async l2Set(key: string, value: string): Promise<void> {
    // No EX/PX — no TTL anywhere. Keys live forever by design.
    await this.commandClient.set(key, value);
  }

  // ── Backplane publish ─────────────────────────────────────────────────────

  async publish(key: string): Promise<void> {
    await this.commandClient.publish(CACHE_CHANNEL, key);
    console.log(`[Backplane] published key=${key} pid=${process.pid}`);
  }
}
