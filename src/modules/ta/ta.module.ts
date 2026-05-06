import { Module } from '@nestjs/common';
import { TaService } from './ta.service';
import { TaController } from './ta.controller';
import { SupabaseService } from '../../database/supabase.service';

@Module({
  controllers: [TaController],
  providers: [TaService, SupabaseService],
  exports: [TaService],
})
export class TaModule {}
