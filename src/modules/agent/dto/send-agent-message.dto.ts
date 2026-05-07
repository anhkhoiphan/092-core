import { IsString, IsOptional, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SendAgentRoomMessageDto {
  @ApiProperty({ description: 'Sender user ID (agent/bot user ID)' })
  @IsUUID()
  senderId: string;

  @ApiProperty({ description: 'Message content' })
  @IsString()
  @MaxLength(4000)
  content: string;

  @ApiPropertyOptional({ description: 'ID of message being replied to' })
  @IsOptional()
  @IsUUID()
  replyToId?: string;
}

export class SendAgentDMMessageDto {
  @ApiProperty({ description: 'Sender user ID (agent/bot user ID)' })
  @IsUUID()
  senderId: string;

  @ApiProperty({ description: 'Message content' })
  @IsString()
  @MaxLength(4000)
  content: string;
}
