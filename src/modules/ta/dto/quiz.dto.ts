import { IsString, IsOptional, IsNumber, IsArray, IsUUID, IsEnum, IsBoolean, ValidateNested, IsInt, Matches, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

export class QuizQuestionDto {
  @IsNumber()
  order: number;

  @IsString()
  topic: string;

  @IsEnum(['easy', 'medium', 'hard'])
  difficulty: 'easy' | 'medium' | 'hard';

  @IsString()
  question_text: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuizOptionDto)
  options: QuizOptionDto[];

  @IsString()
  correct_answer: string;

  @IsOptional()
  @IsString()
  explanation?: string;
}

export class QuizOptionDto {
  @IsString()
  id: string;

  @IsString()
  text: string;
}

export class GenerateQuizDto {
  @IsUUID()
  space_id: string;

  @IsOptional()
  @IsUUID()
  recap_id?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9\sàáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđĐÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ]{1,100}$/, {
    message: 'Topic phải chỉ chứa chữ cái, số, và khoảng trắng (tối đa 100 ký tự)'
  })
  topic?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  k_question?: number;
}

export class UpdateQuizDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsEnum(['draft', 'published', 'archived'])
  status?: string;

  @IsOptional()
  @IsNumber()
  passing_score?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QuizQuestionDto)
  questions?: QuizQuestionDto[];

  @IsOptional()
  @IsString()
  due_at?: string;
}

export class SendQuizDto {
  @IsUUID()
  space_id: string;

  @IsOptional()
  @IsString()
  chat_channel_id?: string;
}

export class SubmitAttemptDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttemptAnswerDto)
  answers: AttemptAnswerDto[];
}

export class AttemptAnswerDto {
  @IsUUID()
  question_id: string;

  @IsString()
  selected_option: string;

  @IsNumber()
  time_spent_seconds: number;
}
