import { Module } from '@nestjs/common';
import { CacheService } from './cache.service';
import { BackplaneService } from './backplane.service';

@Module({
  providers: [CacheService, BackplaneService],
  exports: [CacheService, BackplaneService],
})
export class CacheModule {}
