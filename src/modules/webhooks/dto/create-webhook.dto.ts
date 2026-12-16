import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreateWebhookDto {
  @IsString()
  @MaxLength(2048)
  url!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(['file.ready', 'upload.failed'], { each: true })
  events!: Array<'file.ready' | 'upload.failed'>;
}
