import { PartialType } from '@nestjs/swagger';
import { CreateAgentDto } from './create-agent.dto';
import { IsOptional, IsString, IsIn } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateAgentDto extends PartialType(CreateAgentDto) {
  @ApiPropertyOptional({
    description: 'Agent status',
    enum: ['active', 'paused', 'archived'],
    example: 'active',
  })
  @IsOptional()
  @IsString()
  @IsIn(['active', 'paused', 'archived'])
  status?: string;
}
