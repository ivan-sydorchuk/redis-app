import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { CacheService, CACHE_CHANNEL } from './cache.service';

@Injectable()
export class BackplaneService implements OnApplicationBootstrap {
  constructor(private readonly cache: CacheService) {}

  // OnApplicationBootstrap fires after all OnModuleInit hooks, guaranteeing
  // that CacheService and its Redis clients are fully ready before we subscribe.
  onApplicationBootstrap() {
    const sub = this.cache.subscriberClient;

    sub.subscribe(CACHE_CHANNEL, (err, count) => {
      if (err) {
        console.error('[Backplane] subscribe error:', err);
        return;
      }
      console.log(
        `[Backplane] subscribed to ${count} channel(s) pid=${process.pid}`,
      );
    });

    sub.on('message', (channel: string, key: string) => {
      if (channel !== CACHE_CHANNEL) return;
      // The writing instance also receives its own message and evicts the key
      // it just wrote. This is intentional — it forces a lazy reload from L2
      // on the next GET, keeping all instances consistent without special-casing
      // the publisher. The trade-off: one extra L2 round-trip per write on the
      // writing instance. See README for the optional instance-ID tag optimisation.
      this.cache.l1Delete(key);
    });
  }
}
