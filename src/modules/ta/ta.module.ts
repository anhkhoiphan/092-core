import { Module } from '@nestjs/common';
import { TaService } from './ta.service';
import { TaController } from './ta.controller';
import { SupabaseService } from '../../database/supabase.service';
import { MessagesModule } from '../messages/messages.module';
import { RoomsModule } from '../rooms/rooms.module';
import { RedisModule } from '../../redis/redis.module';
import { DMsModule } from '../dms/dms.module';

@Module({
  imports: [MessagesModule, RoomsModule, RedisModule, DMsModule],
  controllers: [TaController],
  providers: [TaService, SupabaseService],
  exports: [TaService],
})
export class TaModule {}
