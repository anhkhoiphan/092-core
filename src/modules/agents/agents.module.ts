import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { AgentFastApiService } from './agent-fastapi.service';
import { SupabaseModule } from '../../database/supabase.module';

@Module({
  imports: [SupabaseModule, HttpModule],
  controllers: [AgentsController],
  providers: [AgentsService, AgentFastApiService],
  exports: [AgentsService, AgentFastApiService],
})
export class AgentsModule {}
