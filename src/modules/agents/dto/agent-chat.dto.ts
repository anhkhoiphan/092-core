import { IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class AgentChatDto {
  @ApiProperty({
    description: 'Message content to send to the agent',
    example: 'Giải thích đạo hàm cho tôi',
  })
  @IsString()
  @MaxLength(4000)
  content: string;
}
